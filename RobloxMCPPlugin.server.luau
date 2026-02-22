local HttpService = game:GetService("HttpService")
local RunService = game:GetService("RunService")

-- Only run in Studio edit mode
if not RunService:IsStudio() then return end

local SERVER_URL = "http://127.0.0.1:18820"
local POLLING_INTERVAL = 0.5
local lastPoll = 0
local isPolling = false

-- ─── Toolbar ───
local toolbar = plugin:CreateToolbar("Red Roblox MCP")
local statusButton = toolbar:CreateButton("Status", "AI bridge active", "rbxassetid://1507949215")
statusButton.ClickableWhenViewportHidden = true
statusButton:SetActive(true)

print("[RobloxMCP] v2.0 — Structured protocol with auto-serialize")

-- ─── Serialize Roblox types to JSON-safe values ───
local function serialize(val)
	local t = typeof(val)
	if t == "Vector3" then
		return { _type = "Vector3", x = val.X, y = val.Y, z = val.Z }
	elseif t == "Vector2" then
		return { _type = "Vector2", x = val.X, y = val.Y }
	elseif t == "Color3" then
		return { _type = "Color3", r = math.floor(val.R * 255), g = math.floor(val.G * 255), b = math.floor(val.B * 255), hex = "#" .. val:ToHex() }
	elseif t == "CFrame" then
		local p = val.Position
		return { _type = "CFrame", x = p.X, y = p.Y, z = p.Z }
	elseif t == "UDim2" then
		return { _type = "UDim2", xScale = val.X.Scale, xOffset = val.X.Offset, yScale = val.Y.Scale, yOffset = val.Y.Offset }
	elseif t == "UDim" then
		return { _type = "UDim", scale = val.Scale, offset = val.Offset }
	elseif t == "BrickColor" then
		return tostring(val)
	elseif t == "EnumItem" then
		return tostring(val)
	elseif t == "Instance" then
		return val:GetFullName()
	elseif t == "boolean" or t == "number" or t == "string" then
		return val
	elseif t == "table" then
		-- Deep-serialize table values
		local out = {}
		for k, v in pairs(val) do
			out[k] = serialize(v)
		end
		return out
	else
		return tostring(val)
	end
end

-- Deep-serialize a table (arrays + dicts) with depth limit to prevent stack overflow
local MAX_SERIALIZE_DEPTH = 10
local function serializeTable(tbl, depth)
	depth = depth or 0
	if depth > MAX_SERIALIZE_DEPTH then return "[max depth exceeded]" end
	if type(tbl) ~= "table" then return serialize(tbl) end
	-- Check if array
	local isArray = true
	local maxI = 0
	for k, _ in pairs(tbl) do
		if type(k) == "number" and k == math.floor(k) and k > 0 then
			maxI = math.max(maxI, k)
		else
			isArray = false
			break
		end
	end
	if isArray and maxI == #tbl then
		local arr = {}
		for i, v in ipairs(tbl) do
			arr[i] = serializeTable(v, depth + 1)
		end
		return arr
	else
		local dict = {}
		for k, v in pairs(tbl) do
			dict[tostring(k)] = serializeTable(v, depth + 1)
		end
		return dict
	end
end

-- ─── Build response payload ───
local function buildResponse(success, result, errorMsg)
	local payload = { success = success }
	if success then
		if type(result) == "table" then
			payload.result = serializeTable(result)
		elseif result == nil then
			payload.result = "OK"
		else
			payload.result = serialize(result)
		end
	else
		payload.error = tostring(errorMsg or result)
		payload.result = nil
	end
	local ok, json = pcall(function()
		return HttpService:JSONEncode(payload)
	end)
	if ok then
		return json
	else
		-- Fallback: can't encode, send plain error
		return HttpService:JSONEncode({ success = false, error = "JSONEncode failed: " .. tostring(json) })
	end
end

-- ─── Main poll loop ───
RunService.Heartbeat:Connect(function(dt)
	lastPoll = lastPoll + dt
	if lastPoll < POLLING_INTERVAL then return end
	lastPoll = 0
	if isPolling then return end
	isPolling = true

	task.spawn(function()
		local s, response = pcall(function()
			return HttpService:RequestAsync({
				Url = SERVER_URL .. "/poll",
				Method = "GET",
			})
		end)

		isPolling = false

		if not s or not response or response.StatusCode ~= 200 then return end

		local ds, data = pcall(function()
			return HttpService:JSONDecode(response.Body)
		end)
		if not ds or not data or not data.hasCommand then return end

		local command = data.command
		print("[RobloxMCP] Executing command (" .. #command .. " chars)")

		-- Execute via loadstring
		local func, parseErr = loadstring(command)
		local responseBody

		if not func then
			responseBody = buildResponse(false, nil, "Syntax Error: " .. tostring(parseErr))
			warn("[RobloxMCP] Syntax Error: " .. tostring(parseErr))
		else
			local ok, ret = pcall(func)
			if not ok then
				responseBody = buildResponse(false, nil, "Runtime Error: " .. tostring(ret))
				warn("[RobloxMCP] Runtime Error: " .. tostring(ret))
			else
				responseBody = buildResponse(true, ret)
				-- Log result summary (truncate if long)
				local summary = tostring(ret)
				if #summary > 200 then summary = summary:sub(1, 200) .. "..." end
				print("[RobloxMCP] OK: " .. summary)
			end
		end

		-- Post result back
		pcall(function()
			HttpService:RequestAsync({
				Url = SERVER_URL .. "/result",
				Method = "POST",
				Headers = { ["Content-Type"] = "application/json" },
				Body = responseBody,
			})
		end)
	end)
end)
