/**
 * The HTTP app for Duet's Discord connector. server.mjs starts it from env; the tests start it with fakes.
 */
import express from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { bearerFrom, registerTools, CHANNEL_NAME } from "./lib.mjs";

/**
 * Build the Express app. Exported so the tests run it on a random port with fakes.
 * @param {{ discord: any, auth: (t: string|null) => Promise<any>, limiter: (who: string) => any, ipLimiter?: (ip: string) => any, allowSend: boolean, publicUrl: string, platformUrl: string }} deps
 */
export function buildApp({ discord, auth, limiter, ipLimiter, allowSend, publicUrl, platformUrl }) {
  const app = express();
  app.disable("x-powered-by");
  // Railway puts exactly one proxy in front; trust that hop only, so req.ip is the caller's address
  // and a forged X-Forwarded-For further left cannot pick its own rate-limit bucket.
  app.set("trust proxy", 1);
  app.use(express.json({ limit: "64kb" }));

  const resource = `${publicUrl}/mcp`;
  const prm = `${publicUrl}/.well-known/oauth-protected-resource`;

  app.get("/health", (_req, res) => res.json({ ok: true }));

  // RFC 9728: tells the client to sign in with the AetherWave platform's OAuth server.
  app.get("/.well-known/oauth-protected-resource", (_req, res) => {
    res.json({ resource, authorization_servers: [platformUrl], scopes_supported: ["mcp"], bearer_methods_supported: ["header"] });
  });

  const rpcError = (res, status, code, message) => res.status(status).json({ jsonrpc: "2.0", error: { code, message }, id: null });

  app.post("/mcp", async (req, res) => {
    // Per-address limit BEFORE the sign-in check, so a stranger looping junk tokens is stopped here
    // and never turns into a stream of calls to the platform.
    if (ipLimiter) {
      const pre = ipLimiter(String(req.ip || "unknown"));
      if (!pre.ok) {
        res.setHeader("Retry-After", String(pre.retryAfter));
        return rpcError(res, 429, -32029, `Too many requests. Try again in ${pre.retryAfter} s.`);
      }
    }
    // Credentials come from the Authorization header ONLY; a query string is never read.
    const verdict = await auth(bearerFrom(req.header("authorization")));
    if (!verdict.ok) {
      if (verdict.status === 401) {
        res.setHeader("WWW-Authenticate", `Bearer resource_metadata="${prm}"`);
        return rpcError(res, 401, -32001, "Sign in required: connect with an allowed AetherWave account.");
      }
      if (verdict.status === 403) return rpcError(res, 403, -32003, "This account is not allowed to use this connector.");
      return rpcError(res, 503, -32603, "Could not verify the sign-in right now. Try again shortly.");
    }
    const slot = limiter(verdict.who);
    if (!slot.ok) {
      res.setHeader("Retry-After", String(slot.retryAfter));
      return rpcError(res, 429, -32029, `Too many requests. Try again in ${slot.retryAfter} s.`);
    }

    try {
      const server = new McpServer({ name: "duet-discord", version: "1.0.0" }, { instructions: `Reads ${CHANNEL_NAME}, the AetherWave coordination channel.${allowSend ? " Can also post there." : " Read-only."}` });
      registerTools(server, { discord, allowSend });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on("close", () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      console.error("duet-discord request error:", String(err?.message || err).slice(0, 300));
      if (!res.headersSent) rpcError(res, 500, -32603, "Internal server error");
    }
  });

  const notAllowed = (_req, res) => rpcError(res, 405, -32000, "Method not allowed. Stateless server; use POST /mcp.");
  app.get("/mcp", notAllowed);
  app.delete("/mcp", notAllowed);
  return app;
}
