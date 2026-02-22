const http = require("http");

let pendingCommand = null;
let aiResponseRes = null;
let aiTimeoutId = null;

const BRIDGE_PORT = 18818; // Port for Roblox plugin and AI

const server = http.createServer((req, res) => {
    // Allows Roblox Studio to poll for new commands
    if (req.method === 'GET' && req.url === '/poll') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (pendingCommand) {
            res.end(JSON.stringify({ hasCommand: true, command: pendingCommand }));
            pendingCommand = null; // Mark as sent to Roblox
        } else {
            res.end(JSON.stringify({ hasCommand: false }));
        }
        return;
    } 
    
    // Allows Roblox Studio to post the result of the command
    if (req.method === 'POST' && req.url === '/result') {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', () => {
            if (aiResponseRes) {
                clearTimeout(aiTimeoutId);
                aiResponseRes.writeHead(200, { 'Content-Type': 'application/json' });
                aiResponseRes.end(body);
                aiResponseRes = null;
                aiTimeoutId = null;
            }
            res.writeHead(200);
            res.end('OK');
        });
        return;
    }

    // AI POSTs a command here, and the request hangs until Roblox responds (or timeout)
    if (req.method === 'POST' && req.url === '/execute') {
        if (aiResponseRes) {
            res.writeHead(429);
            res.end('Error: Another command is currently executing.');
            return;
        }

        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', () => {
            try {
                const data = JSON.parse(body);
                pendingCommand = data.command;
                aiResponseRes = res;
                
                // Set a 15-second strict timeout for Studio to respond
                aiTimeoutId = setTimeout(() => {
                    if (aiResponseRes) {
                        aiResponseRes.writeHead(408, { 'Content-Type': 'application/json' });
                        aiResponseRes.end(JSON.stringify({ error: "Timeout: Roblox Studio did not execute the command in time. Make sure the plugin is running." }));
                        aiResponseRes = null;
                        pendingCommand = null;
                    }
                }, 15000);

            } catch (e) {
                res.writeHead(400);
                res.end('Invalid JSON body');
            }
        });
        return;
    }

    res.writeHead(404);
    res.end();
});

server.listen(BRIDGE_PORT, '127.0.0.1', () => {
    console.log(`[Bridge] Listening on port ${BRIDGE_PORT}...`);
    console.log(`[Bridge] Roblox polls GET /poll, posts POST /result`);
    console.log(`[Bridge] AI posts JSON {"command": "..."} to POST /execute`);
});
