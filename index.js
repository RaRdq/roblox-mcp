const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { z } = require("zod");
const http = require("http");

let pendingCommand = null;
let commandResolve = null;
let commandReject = null;

const server = new McpServer({
  name: "roblox-studio-ultra",
  version: "1.0.0"
});

server.tool(
  "mcp_roblox-studio_run_code",
  { command: z.string().describe("The Luau script code to execute in Roblox Studio") },
  async ({ command }) => {
    if (pendingCommand) {
        return { content: [{ type: "text", text: "Error: Another command is already running." }], isError: true };
    }
    
    pendingCommand = command;
    let timeoutId;
    
    try {
        const result = await new Promise((resolve, reject) => {
            commandResolve = resolve;
            commandReject = reject;
            timeoutId = setTimeout(() => {
                if (pendingCommand) {
                    reject(new Error("Timeout: Roblox Studio did not respond within 15 seconds. Ensure the plugin is active in Studio."));
                }
            }, 15000); // 15s Hard Timeout
        });
        return { content: [{ type: "text", text: result }] };
    } catch (err) {
        return { content: [{ type: "text", text: err.message }], isError: true };
    } finally {
        clearTimeout(timeoutId);
        pendingCommand = null;
        commandResolve = null;
        commandReject = null;
    }
  }
);

const httpServer = http.createServer((req, res) => {
    // CORS headers for robustness
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
    }

    if (req.method === 'GET' && req.url === '/poll') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (pendingCommand) {
            res.end(JSON.stringify({ hasCommand: true, command: pendingCommand }));
            pendingCommand = null; // Mark delivered
        } else {
            res.end(JSON.stringify({ hasCommand: false }));
        }
    } else if (req.method === 'POST' && req.url === '/result') {
        let body = '';
        req.on('data', chunk => { body += chunk.toString(); });
        req.on('end', () => {
            if (commandResolve) {
                try {
                    const data = JSON.parse(body);
                    commandResolve(data.result);
                } catch {
                    commandResolve(body);
                }
            }
            res.writeHead(200);
            res.end('{"status": "ok"}');
        });
    } else {
        res.writeHead(404);
        res.end();
    }
});

httpServer.listen(18818, '127.0.0.1', async () => {
    // Only connect MCP after the HTTP poll server is up
    const transport = new StdioServerTransport();
    await server.connect(transport);
});
