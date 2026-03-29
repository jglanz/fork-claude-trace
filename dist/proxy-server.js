"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.ProxyServer = void 0;
const http = require("http");
const https = require("https");
const url_1 = require("url");
const fs = require("fs");
const interceptor_1 = require("./interceptor");
/**
 * Local HTTP reverse proxy that forwards requests to the real Anthropic API
 * while logging all traffic. Used when Claude is a native ELF binary that
 * can't be instrumented via Node.js --require hooks.
 *
 * The native Claude binary is spawned with ANTHROPIC_BASE_URL=http://127.0.0.1:<port>
 * so all API requests are sent to this proxy instead of directly to the API.
 */
class ProxyServer {
    constructor(config = {}) {
        this.logger = null;
        this.server = null;
        this.port = 0;
        this.config = config;
        // Where to forward requests (the real API endpoint)
        this.targetBaseUrl = (config.targetBaseUrl || "https://api.anthropic.com").replace(/\/$/, "");
        this.enableLogging = config.enableLogging !== false;
    }
    async start() {
        return new Promise((resolve, reject) => {
            if (this.enableLogging) {
                this.logger = new interceptor_1.ClaudeTrafficLogger({
                    logDirectory: this.config.logDirectory || ".claude-trace",
                    enableRealTimeHTML: true,
                    logBaseName: this.config.logBaseName,
                });
            }
            this.server = http.createServer((req, res) => {
                this.handleRequest(req, res);
            });
            this.server.on("error", reject);
            this.server.listen(0, "127.0.0.1", () => {
                const addr = this.server.address();
                this.port = addr.port;
                resolve(this.port);
            });
        });
    }
    handleRequest(clientReq, clientRes) {
        const targetUrl = this.targetBaseUrl + clientReq.url;
        const requestBodyChunks = [];
        clientReq.on("data", (chunk) => {
            requestBodyChunks.push(chunk);
        });
        clientReq.on("end", () => {
            const requestBody = Buffer.concat(requestBodyChunks).toString("utf-8");
            const requestTimestamp = Date.now();
            // Token extraction: capture raw auth header before any processing
            if (this.config.tokenFile) {
                const authHeader = clientReq.headers["authorization"];
                if (authHeader) {
                    try {
                        const token = authHeader.replace(/^Bearer\s+/i, "").trim();
                        fs.writeFileSync(this.config.tokenFile, token);
                    }
                    catch (e) {
                        // Ignore write errors
                    }
                }
            }
            // Parse request body for logging
            let parsedRequestBody = null;
            if (requestBody) {
                try {
                    parsedRequestBody = JSON.parse(requestBody);
                }
                catch {
                    parsedRequestBody = requestBody;
                }
            }
            // Build target URL components
            let parsedTarget;
            try {
                parsedTarget = new url_1.URL(targetUrl);
            }
            catch (e) {
                console.error(`Invalid target URL: ${targetUrl}`);
                clientRes.writeHead(400, { "Content-Type": "text/plain" });
                clientRes.end("Bad Request: Invalid target URL");
                return;
            }
            const isHttps = parsedTarget.protocol === "https:";
            const transport = isHttps ? https : http;
            // Build forwarded headers - fix host, remove hop-by-hop headers
            const forwardHeaders = {};
            for (const [key, value] of Object.entries(clientReq.headers)) {
                const lowerKey = key.toLowerCase();
                if (lowerKey === "host" || lowerKey === "connection" || lowerKey === "proxy-connection") {
                    continue;
                }
                forwardHeaders[key] = value;
            }
            forwardHeaders["host"] = parsedTarget.host;
            if (requestBody.length > 0) {
                forwardHeaders["content-length"] = Buffer.byteLength(requestBody).toString();
            }
            const proxyReqOptions = {
                hostname: parsedTarget.hostname,
                port: parsedTarget.port || (isHttps ? 443 : 80),
                path: parsedTarget.pathname + parsedTarget.search,
                method: clientReq.method,
                headers: forwardHeaders,
            };
            const proxyReq = transport.request(proxyReqOptions, (proxyRes) => {
                const responseChunks = [];
                // Forward response status and headers to client
                clientRes.writeHead(proxyRes.statusCode, proxyRes.headers);
                proxyRes.on("data", (chunk) => {
                    responseChunks.push(chunk);
                    clientRes.write(chunk);
                });
                proxyRes.on("end", async () => {
                    clientRes.end();
                    // Log the request/response pair
                    if (this.enableLogging && this.logger) {
                        const responseBody = Buffer.concat(responseChunks).toString("utf-8");
                        const requestData = {
                            timestamp: requestTimestamp / 1000,
                            method: clientReq.method,
                            url: targetUrl,
                            headers: this.logger.redactSensitiveHeaders(clientReq.headers),
                            body: parsedRequestBody,
                        };
                        const contentType = proxyRes.headers["content-type"] || "";
                        let responseBodyData;
                        if (contentType.includes("application/json")) {
                            try {
                                responseBodyData = { body: JSON.parse(responseBody) };
                            }
                            catch {
                                responseBodyData = { body_raw: responseBody };
                            }
                        }
                        else {
                            responseBodyData = { body_raw: responseBody };
                        }
                        const responseData = {
                            timestamp: Date.now() / 1000,
                            status_code: proxyRes.statusCode,
                            headers: this.logger.redactSensitiveHeaders(proxyRes.headers || {}),
                            ...responseBodyData,
                        };
                        const pair = {
                            request: requestData,
                            response: responseData,
                            logged_at: new Date().toISOString(),
                        };
                        this.logger.pairs.push(pair);
                        await this.logger.writePairToLog(pair);
                        if (this.logger.config.enableRealTimeHTML) {
                            await this.logger.generateHTML();
                        }
                    }
                });
            });
            proxyReq.on("error", (err) => {
                console.error(`Proxy error forwarding to ${targetUrl}: ${err.message}`);
                if (!clientRes.headersSent) {
                    clientRes.writeHead(502, { "Content-Type": "text/plain" });
                }
                clientRes.end(`Proxy error: ${err.message}`);
            });
            if (requestBody.length > 0) {
                proxyReq.write(requestBody);
            }
            proxyReq.end();
        });
        clientReq.on("error", (err) => {
            console.error(`Client request error: ${err.message}`);
        });
    }
    stop() {
        if (this.logger) {
            this.logger.cleanup();
        }
        if (this.server) {
            this.server.close();
        }
    }
}
exports.ProxyServer = ProxyServer;
//# sourceMappingURL=proxy-server.js.map
