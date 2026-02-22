local HttpService = game:GetService("HttpService")
local RunService = game:GetService("RunService")

-- Only run in edit mode for MCP interactions
if not RunService:IsStudio() then return end

local SERVER_URL = "http://127.0.0.1:18818"
local POLLING_INTERVAL = 0.5 -- Fast polling for low latency
local lastPoll = 0
local isPolling = false

print("[RobloxMCP] Initialized Custom MCP Bridge for Roblox Studio Plugin")

RunService.Heartbeat:Connect(function(dt)
    lastPoll = lastPoll + dt
    if lastPoll < POLLING_INTERVAL then return end
    lastPoll = 0
    
    if isPolling then return end
    isPolling = true
    
    -- Fire and forget the HTTP request so it doesn't block the thread
    task.spawn(function()
        local s, response = pcall(function()
            return HttpService:RequestAsync({
                Url = SERVER_URL .. "/poll",
                Method = "GET"
            })
        end)
        
        isPolling = false
        
        if s and response and response.StatusCode == 200 then
            local ds, data = pcall(function() return HttpService:JSONDecode(response.Body) end)
            if ds and data and data.hasCommand then
                local command = data.command
                print("[RobloxMCP] Received Command:\n" .. command)
                
                -- Execute the command using loadstring
                local func, err = loadstring(command)
                local resultStr = ""
                
                if not func then
                    resultStr = "Syntax Error: " .. tostring(err)
                    warn("[RobloxMCP] " .. resultStr)
                else
                    -- Capture the result from the executed function
                    local sExecute, ret = pcall(func)
                    if not sExecute then
                        resultStr = "Runtime Error: " .. tostring(ret)
                        warn("[RobloxMCP] " .. resultStr)
                    else
                        if ret == nil then
                            resultStr = "Success (No return value)"
                        else
                            resultStr = tostring(ret)
                        end
                        print("[RobloxMCP] Execution Result:\n" .. resultStr)
                    end
                end
                
                -- Post the result back to the bridge
                pcall(function()
                    HttpService:RequestAsync({
                        Url = SERVER_URL .. "/result",
                        Method = "POST",
                        Headers = { ["Content-Type"] = "text/plain" },
                        Body = resultStr
                    })
                end)
            end
        end
    end)
end)
