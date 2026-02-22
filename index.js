const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { z } = require("zod");
const http = require("http");
const fs = require("fs");
const { execFile } = require("child_process");
const path = require("path");

// ─── Constants ───────────────────────────────────────────────────────────────
const PORT = parseInt(process.env.ROBLOX_MCP_PORT, 10) || 18820;
const DEFAULT_TIMEOUT = 15000;
const SCREENSHOT_TIMEOUT = 10000;
const PLUGIN_STALE_MS = 5000;
const SCREENSHOT_SCRIPT = path.join(__dirname, 'scripts', 'Capture-RobloxStudio.ps1');
const SCREENSHOTS_DIR = process.env.ROBLOX_MCP_SCREENSHOTS_DIR || path.join(process.cwd(), 'screenshots');

// ─── Bridge State (self-recovering) ──────────────────────────────────────────
let isBusy = false;
let pendingCommand = null;
let resolveCommand = null;
let rejectCommand = null;
let activeTimeout = null;

// ─── Health Tracking ─────────────────────────────────────────────────────────
let lastPluginPoll = 0;
let lastSuccessAt = 0;
let consecutiveTimeouts = 0;

// ─── Self-Recovery: Clear bridge state ───────────────────────────────────────
// Guarded against double-call (timeout fires + resolve fires in same tick)
function clearBridge() {
    if (!isBusy && !resolveCommand && !rejectCommand && !activeTimeout) return; // Already clean
    isBusy = false;
    pendingCommand = null;
    resolveCommand = null;
    rejectCommand = null;
    if (activeTimeout) clearTimeout(activeTimeout);
    activeTimeout = null;
}

// ─── Health diagnostic (no Luau round-trip) ──────────────────────────────────
function getHealth() {
    const now = Date.now();
    const pollAge = lastPluginPoll > 0 ? now - lastPluginPoll : -1;
    return {
        pluginConnected: pollAge >= 0 && pollAge < PLUGIN_STALE_MS,
        lastPollAgoMs: pollAge,
        consecutiveTimeouts,
        lastSuccessAt: lastSuccessAt > 0 ? new Date(lastSuccessAt).toISOString() : "never",
        bridgeBusy: isBusy
    };
}

// ─── Response helpers ────────────────────────────────────────────────────────
function toolOk(data) {
    const text = typeof data === "string" ? data : JSON.stringify(data, null, 2);
    return { content: [{ type: "text", text }] };
}

function toolErr(msg) {
    return { content: [{ type: "text", text: `ERROR: ${msg}` }], isError: true };
}

// ─── Core: Execute Luau via Plugin Bridge ────────────────────────────────────
// Self-recovering: timeout always clears state, never leaves bridge stuck.
function executeLuau(code, timeoutMs = DEFAULT_TIMEOUT) {
    return new Promise((resolve, reject) => {
        if (isBusy) {
            const h = getHealth();
            reject(new Error(
                `Bridge busy: command in-flight. Plugin connected: ${h.pluginConnected}, ` +
                `Last poll: ${h.lastPollAgoMs}ms ago, Timeouts: ${h.consecutiveTimeouts}. ` +
                `Self-recovery: wait for timeout or retry.`
            ));
            return;
        }

        isBusy = true;
        pendingCommand = code;

        activeTimeout = setTimeout(() => {
            consecutiveTimeouts++;
            clearBridge();
            reject(new Error(
                `Timeout (${timeoutMs}ms): Studio did not respond. ` +
                `Consecutive timeouts: ${consecutiveTimeouts}. ` +
                `Check: 1) Studio open 2) Plugin active 3) Not in Play mode ` +
                `4) HttpService enabled in Game Settings`
            ));
        }, timeoutMs);

        resolveCommand = (result) => {
            consecutiveTimeouts = 0;
            lastSuccessAt = Date.now();
            clearBridge();
            resolve(result);
        };

        rejectCommand = (err) => {
            clearBridge();
            reject(typeof err === "string" ? new Error(err) : err);
        };
    });
}

// ─── Luau Helpers (injected into tool scripts) ──────────────────────────────
const LUAU_RESOLVE_PATH = `
local function _resolve(p)
    local cur = game
    for part in string.gmatch(p, "[^.]+") do
        if part == "game" then continue end
        local child = cur:FindFirstChild(part)
        if not child then error("Not found: " .. p .. " (failed at '" .. part .. "')") end
        cur = child
    end
    return cur
end
`;

const LUAU_SERIALIZE = `
local function _ser(val)
    local t = typeof(val)
    if t == "Vector3" then return {x=val.X,y=val.Y,z=val.Z}
    elseif t == "Color3" then return {r=math.floor(val.R*255),g=math.floor(val.G*255),b=math.floor(val.B*255),hex="#"..val:ToHex()}
    elseif t == "CFrame" then local p=val.Position; return {x=p.X,y=p.Y,z=p.Z}
    elseif t == "UDim2" then return {xS=val.X.Scale,xO=val.X.Offset,yS=val.Y.Scale,yO=val.Y.Offset}
    elseif t == "EnumItem" then return tostring(val)
    elseif t == "Instance" then return val:GetFullName()
    elseif t == "boolean" or t == "number" or t == "string" then return val
    else return tostring(val)
    end
end
`;

// ─── Escape Luau string literal ──────────────────────────────────────────────
// Escapes backslash, quotes, newlines, and square brackets (prevents ]] breakout)
function luaStr(s) {
    if (typeof s !== 'string') return String(s);
    return s
        .replace(/\\/g, '\\\\')
        .replace(/"/g, '\\"')
        .replace(/'/g, "\\'")
        .replace(/\n/g, '\\n')
        .replace(/\r/g, '\\r')
        .replace(/\]/g, '\\]');
}

// Wraps a Luau expression in level-1 long string [=[...]=] to prevent ]] breakout.
// ]] inside user values won't close the string. Only ]=] would, which is extremely unlikely.
function luaLongStr(s) {
    if (typeof s !== 'string') return String(s);
    // Escalate bracket level if needed
    if (s.includes(']=]')) {
        if (s.includes(']==]')) return '[===[' + s + ']===]';
        return '[==[' + s + ']==]';
    }
    return '[=[' + s + ']=]';
}

// ═══════════════════════════════════════════════════════════════════════════════
// MCP SERVER & TOOLS
// ═══════════════════════════════════════════════════════════════════════════════
const server = new McpServer({ name: "roblox-mcp", version: "2.0.0" });

// ─── 1. run_code (original, arbitrary Luau) ──────────────────────────────────
server.tool(
    "run_code",
    { command: z.string().describe("The Luau script code to execute in Roblox Studio") },
    async ({ command }) => {
        try { return toolOk(await executeLuau(command)); }
        catch (err) { return toolErr(err.message); }
    }
);

// ─── 2. take_screenshot ──────────────────────────────────────────────────────
server.tool(
    "take_screenshot",
    {
        outputPath: z.string().optional()
            .describe("Output path relative to project root. Default: screenshots/capture_<timestamp>.png")
    },
    async ({ outputPath }) => {
        const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const absPath = outputPath
            ? (path.isAbsolute(outputPath) ? outputPath : path.resolve(process.cwd(), outputPath))
            : path.join(SCREENSHOTS_DIR, `capture_${ts}.png`);

        // Ensure output directory exists
        const dir = path.dirname(absPath);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

        return new Promise((resolve) => {
            execFile('pwsh',
                ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SCREENSHOT_SCRIPT, '-OutputPath', absPath],
                { timeout: SCREENSHOT_TIMEOUT },
                (error, stdout, stderr) => {
                    if (error) {
                        resolve(toolErr(`Screenshot failed: ${error.message}${stderr ? '\nSTDERR: ' + stderr.trim() : ''}`));
                    } else {
                        resolve(toolOk(`Screenshot saved: ${absPath}`));
                    }
                }
            );
        });
    }
);

// ─── 3. get_descendants ──────────────────────────────────────────────────────
server.tool(
    "get_descendants",
    {
        root: z.string().default("workspace").describe("Instance path, e.g. 'workspace' or 'game.ReplicatedStorage'"),
        maxDepth: z.number().default(3).describe("Max depth (default 3, max 20)"),
        classFilter: z.string().optional().describe("Only include this ClassName")
    },
    async ({ root, maxDepth, classFilter }) => {
        maxDepth = Math.min(Math.max(1, maxDepth), 20); // Cap to prevent plugin hang
        const filterCheck = classFilter
            ? `if inst.ClassName ~= "${luaStr(classFilter)}" and depth > 0 then return end`
            : "";
        const luau = `${LUAU_RESOLVE_PATH}
local root = _resolve("${luaStr(root)}")
local results = {}
local MAX = 500
local function walk(inst, depth, p)
    if depth > ${maxDepth} or #results >= MAX then return end
    ${filterCheck}
    table.insert(results, {name=inst.Name, class=inst.ClassName, path=p, children=#inst:GetChildren()})
    for _, c in inst:GetChildren() do
        walk(c, depth+1, p.."."..c.Name)
    end
end
walk(root, 0, "${luaStr(root)}")
return {items=results, total=#results, truncated=#results>=MAX}
`;
        try { return toolOk(await executeLuau(luau)); }
        catch (err) { return toolErr(err.message); }
    }
);

// ─── 4. get_properties ──────────────────────────────────────────────────────
server.tool(
    "get_properties",
    {
        path: z.string().describe("Instance path, e.g. 'workspace.MyPart'"),
        properties: z.array(z.string()).optional()
            .describe("Property names to read. If omitted, reads common props for the ClassName.")
    },
    async ({ path: instPath, properties }) => {
        const propList = properties
            ? `{"${properties.map(luaStr).join('","')}"}`
            : "nil";
        const luau = `${LUAU_RESOLVE_PATH}
${LUAU_SERIALIZE}
local inst = _resolve("${luaStr(instPath)}")
local DEFAULT_PROPS = {
    "Name","ClassName","Parent","Archivable",
    "Size","Position","CFrame","Anchored","Material","BrickColor","Color","Transparency","CanCollide",
    "Visible","BackgroundColor3","BackgroundTransparency","ZIndex","LayoutOrder",
    "Text","TextColor3","TextSize","Font","TextScaled",
    "Image","ImageColor3","ImageTransparency","ScaleType"
}
local propNames = ${propList} or DEFAULT_PROPS
local result = {}
for _, name in ipairs(propNames) do
    local ok, val = pcall(function() return inst[name] end)
    if ok then result[name] = _ser(val) end
end
result._fullPath = inst:GetFullName()
result._className = inst.ClassName
return result
`;
        try { return toolOk(await executeLuau(luau)); }
        catch (err) { return toolErr(err.message); }
    }
);

// ─── 5. find_instances ──────────────────────────────────────────────────────
server.tool(
    "find_instances",
    {
        className: z.string().optional().describe("Filter by ClassName"),
        namePattern: z.string().optional().describe("Lua pattern to match Name"),
        root: z.string().default("workspace").describe("Root instance path"),
        limit: z.number().default(50).describe("Max results (max 200)")
    },
    async ({ className, namePattern, root, limit }) => {
        limit = Math.min(Math.max(1, limit), 200); // Cap to prevent huge payloads
        const classCheck = className ? `if inst.ClassName ~= "${luaStr(className)}" then continue end` : "";
        const nameCheck = namePattern ? `if not inst.Name:match("${luaStr(namePattern)}") then continue end` : "";
        const luau = `${LUAU_RESOLVE_PATH}
local root = _resolve("${luaStr(root)}")
local results = {}
for _, inst in root:GetDescendants() do
    ${classCheck}
    ${nameCheck}
    table.insert(results, {name=inst.Name, class=inst.ClassName, path=inst:GetFullName()})
    if #results >= ${limit} then break end
end
return results
`;
        try { return toolOk(await executeLuau(luau)); }
        catch (err) { return toolErr(err.message); }
    }
);

// ─── 6. set_property ─────────────────────────────────────────────────────────
server.tool(
    "set_property",
    {
        path: z.string().describe("Instance path"),
        property: z.string().describe("Property name"),
        value: z.string().describe("Value as Luau expression, e.g. 'Color3.fromRGB(255,0,0)' or '42' or 'true'")
    },
    async ({ path: instPath, property, value }) => {
        const luau = `${LUAU_RESOLVE_PATH}
${LUAU_SERIALIZE}
local inst = _resolve("${luaStr(instPath)}")
local valFn, parseErr = loadstring("return " .. ${luaLongStr(value)})
if not valFn then error("Invalid value expression: " .. tostring(parseErr)) end
local val = valFn()
inst["${luaStr(property)}"] = val
return {path="${luaStr(instPath)}", property="${luaStr(property)}", newValue=_ser(val)}
`;
        try { return toolOk(await executeLuau(luau)); }
        catch (err) { return toolErr(err.message); }
    }
);

// ─── 7. create_instance ──────────────────────────────────────────────────────
server.tool(
    "create_instance",
    {
        className: z.string().describe("Roblox ClassName, e.g. 'Part', 'Frame', 'Model'"),
        parent: z.string().default("workspace").describe("Parent instance path"),
        name: z.string().optional().describe("Name for the new instance"),
        properties: z.record(z.string()).optional()
            .describe("Properties as Luau expressions: {Size:'Vector3.new(10,10,10)', Anchored:'true'}")
    },
    async ({ className, parent, name, properties }) => {
        let propLines = "";
        if (properties) {
            for (const [k, v] of Object.entries(properties)) {
                propLines += `inst["${luaStr(k)}"] = (loadstring("return " .. ${luaLongStr(v)}))()\n`;
            }
        }
        const luau = `${LUAU_RESOLVE_PATH}
local parentInst = _resolve("${luaStr(parent)}")
local inst = Instance.new("${luaStr(className)}")
${name ? `inst.Name = "${luaStr(name)}"` : ""}
${propLines}
inst.Parent = parentInst
return {path=inst:GetFullName(), class=inst.ClassName, name=inst.Name}
`;
        try { return toolOk(await executeLuau(luau)); }
        catch (err) { return toolErr(err.message); }
    }
);

// ─── 8. delete_instance ──────────────────────────────────────────────────────
server.tool(
    "delete_instance",
    {
        path: z.string().describe("Instance path to destroy"),
        confirm: z.boolean().describe("REQUIRED safety flag — must explicitly pass true to delete")
    },
    async ({ path: instPath, confirm }) => {
        if (!confirm) return toolErr("Set confirm=true to delete.");
        const luau = `${LUAU_RESOLVE_PATH}
local inst = _resolve("${luaStr(instPath)}")
local name = inst:GetFullName()
inst:Destroy()
return "Destroyed: " .. name
`;
        try { return toolOk(await executeLuau(luau)); }
        catch (err) { return toolErr(err.message); }
    }
);

// ─── 9. get_selection ────────────────────────────────────────────────────────
server.tool(
    "get_selection",
    {},
    async () => {
        const luau = `
local sel = game:GetService("Selection"):Get()
local results = {}
for _, inst in sel do
    table.insert(results, {name=inst.Name, class=inst.ClassName, path=inst:GetFullName()})
end
return {count=#results, items=results}
`;
        try { return toolOk(await executeLuau(luau)); }
        catch (err) { return toolErr(err.message); }
    }
);

// ─── 10. move_camera ─────────────────────────────────────────────────────────
server.tool(
    "move_camera",
    {
        position: z.object({ x: z.number(), y: z.number(), z: z.number() }).describe("Camera position"),
        lookAt: z.object({ x: z.number(), y: z.number(), z: z.number() }).describe("Point to look at")
    },
    async ({ position, lookAt }) => {
        // Validate numeric inputs to prevent NaN/Infinity injection into Luau
        const nums = [position.x, position.y, position.z, lookAt.x, lookAt.y, lookAt.z];
        if (nums.some(n => !Number.isFinite(n))) return toolErr("All position/lookAt values must be finite numbers");
        const luau = `
local cam = workspace.CurrentCamera
cam.CameraType = Enum.CameraType.Scriptable
cam.CFrame = CFrame.new(
    Vector3.new(${position.x}, ${position.y}, ${position.z}),
    Vector3.new(${lookAt.x}, ${lookAt.y}, ${lookAt.z})
)
return {position={x=${position.x},y=${position.y},z=${position.z}}, lookAt={x=${lookAt.x},y=${lookAt.y},z=${lookAt.z}}}
`;
        try { return toolOk(await executeLuau(luau)); }
        catch (err) { return toolErr(err.message); }
    }
);

// ─── 11. get_output_log ──────────────────────────────────────────────────────
server.tool(
    "get_output_log",
    {
        count: z.number().default(50).describe("Number of recent log entries (default 50)"),
        level: z.enum(["all", "error", "warn", "info"]).default("all").describe("Filter by level")
    },
    async ({ count, level }) => {
        const levelFilter = level === "all" ? "" :
            level === "error" ? `if entry.messageType ~= Enum.MessageType.MessageError then continue end` :
            level === "warn" ? `if entry.messageType ~= Enum.MessageType.MessageWarning then continue end` :
            `if entry.messageType ~= Enum.MessageType.MessageOutput then continue end`;
        const luau = `
local LogService = game:GetService("LogService")
local history = LogService:GetLogHistory()
local results = {}
local startIdx = math.max(1, #history - ${count} + 1)
for i = startIdx, #history do
    local entry = history[i]
    ${levelFilter}
    table.insert(results, {
        message = entry.message,
        level = tostring(entry.messageType),
        timestamp = entry.timestamp
    })
end
return {count=#results, entries=results}
`;
        try { return toolOk(await executeLuau(luau)); }
        catch (err) { return toolErr(err.message); }
    }
);

// ─── 12. get_health (no Luau, instant) ───────────────────────────────────────
server.tool(
    "get_health",
    {},
    async () => {
        return toolOk(getHealth());
    }
);

// ═══════════════════════════════════════════════════════════════════════════════
// HTTP SERVER (Plugin ↔ Bridge communication)
// ═══════════════════════════════════════════════════════════════════════════════
const httpServer = http.createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
    }

    // Plugin polls for pending commands
    if (req.method === 'GET' && req.url === '/poll') {
        lastPluginPoll = Date.now();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (pendingCommand) {
            const cmd = pendingCommand;
            pendingCommand = null; // Mark delivered (isBusy stays true until result)
            res.end(JSON.stringify({ hasCommand: true, command: cmd }));
        } else {
            res.end(JSON.stringify({ hasCommand: false }));
        }
        return;
    }

    // Plugin posts execution result
    if (req.method === 'POST' && req.url === '/result') {
        let body = '';
        let bodySize = 0;
        const MAX_BODY = 1024 * 1024; // 1MB safety cap
        req.on('data', chunk => {
            bodySize += chunk.length;
            if (bodySize > MAX_BODY) { req.destroy(); return; }
            body += chunk.toString();
        });
        req.on('error', () => { /* connection reset — ignore */ });
        req.on('end', () => {
            if (bodySize > MAX_BODY) {
                if (rejectCommand) rejectCommand(new Error('Result too large (>1MB)'));
                res.writeHead(413);
                res.end('{"error":"payload too large"}');
                return;
            }
            // Snapshot callbacks before any async work (guards against race with timeout)
            const resolve = resolveCommand;
            const reject = rejectCommand;
            if (resolve) {
                try {
                    const data = JSON.parse(body);
                    // New structured protocol: {success, result, error}
                    if (data.hasOwnProperty('success')) {
                        if (data.success) {
                            resolve(data.result);
                        } else {
                            reject(new Error(data.error || "Luau execution failed"));
                        }
                    } else {
                        // Legacy fallback
                        resolve(data.result || body);
                    }
                } catch {
                    // Raw text fallback (pre-v2 plugin)
                    resolve(body);
                }
            } else {
                // Result arrived after timeout — bridge already recovered
                console.error('[RobloxMCP] Late result ignored (already timed out)');
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end('{"status":"ok"}');
        });
        return;
    }

    res.writeHead(404);
    res.end();
});

httpServer.on('error', (e) => {
    if (e.code === 'EADDRINUSE') {
        console.error(`[RobloxMCP] WARNING: Port ${PORT} busy — plugin bridge unavailable. Tools will timeout until port is free.`);
    } else {
        console.error('[RobloxMCP] HTTP Server Error:', e);
    }
});

// Start HTTP bridge (for Roblox plugin communication)
httpServer.listen(PORT, '127.0.0.1', () => {
    console.error(`[RobloxMCP] HTTP bridge listening on port ${PORT}`);
});

// Connect MCP transport INDEPENDENTLY — tools always available even if port is busy
async function start() {
    const transport = new StdioServerTransport();
    await server.connect(transport);
}
start().catch(e => console.error('[RobloxMCP] Fatal MCP error:', e));
