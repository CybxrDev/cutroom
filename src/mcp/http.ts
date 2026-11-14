/** Streamable HTTP on this computer only. Each request stands alone, so clients survive a restart of the server. */
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer as createHttp } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "./server.ts";

export const HTTP_PORT = 4748;
export type HttpOptions = { port?: number; /** Extra host names, for a tunnel. They need a token. */ allowHosts?: string[]; token?: string | undefined };
const digest = (s: string) => createHash("sha256").update(s).digest();

export async function serveHttp(o: HttpOptions = {}): Promise<{ url: string; port: number; close: () => Promise<void> }> {
  const extra = (o.allowHosts ?? []).map((h) => h.toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, ""));
  if (extra.some((h) => !/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d+)?$/.test(h))) throw new Error("--allow-host takes a host name such as cutroom.example.com, without wildcards.");
  if (extra.length && !o.token) throw new Error('Allowing another host name needs a token, because anyone who finds the address could use your files. Set CUTROOM_TOKEN, for example: export CUTROOM_TOKEN="$(openssl rand -hex 32)"');
  if (o.token !== undefined && o.token.length < 16) throw new Error("CUTROOM_TOKEN is too short. Use at least 16 characters.");
  const wanted = o.token && digest(o.token);

  const refuse = (res: ServerResponse, status: number, message: string, headers: Record<string, string> = {}) => {
    res.writeHead(status, { "Content-Type": "application/json", ...headers });
    res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }));
  };
  const guard = (req: IncomingMessage, res: ServerResponse, port: number): boolean => {
    const local = ["127.0.0.1", "localhost", "[::1]"].map((h) => `${h}:${port}`), host = req.headers.host?.toLowerCase() ?? "", { origin } = req.headers;
    const stop = (status: number, message: string, headers?: Record<string, string>) => { refuse(res, status, message, headers); return false; };
    if (!local.includes(host) && !extra.includes(host)) return stop(403, "This host name is not allowed. Start with: cutroom http --allow-host NAME");
    if (origin !== undefined && !local.some((h) => origin === `http://${h}`) && !extra.some((h) => origin === `https://${h}`)) return stop(403, "Requests from other sites are not allowed.");
    // A tunnel may rewrite Host to localhost. Without a token such a request must not pass as local.
    if (!wanted && ["x-forwarded-for", "x-forwarded-host", "forwarded", "cf-connecting-ip", "x-real-ip"].some((h) => req.headers[h] !== undefined)) return stop(403, "Requests through a tunnel or proxy need a token. Set CUTROOM_TOKEN and --allow-host.");
    if (wanted) {
      const given = /^Bearer (.+)$/i.exec(req.headers.authorization ?? "")?.[1];
      if (!given || !timingSafeEqual(digest(given), wanted)) return stop(401, "A valid bearer token is needed.", { "WWW-Authenticate": "Bearer" });
    }
    return true;
  };

  const http = createHttp((req, res) => void (async () => {
    if (!guard(req, res, (http.address() as { port: number }).port)) return;
    if (new URL(req.url ?? "/", "http://x").pathname !== "/mcp") return refuse(res, 404, "The MCP address is /mcp.");
    if (req.method !== "POST") return refuse(res, 405, "Use POST.", { Allow: "POST" });
    const server = createServer(), transport = new StreamableHTTPServerTransport({});
    res.on("close", () => { void transport.close(); void server.close(); });
    await server.connect(transport as Parameters<typeof server.connect>[0]);
    await transport.handleRequest(req, res);
  })().catch((e: unknown) => { console.error(e); if (res.headersSent) res.destroy(); else refuse(res, 500, "Internal error."); }));
  const port = o.port ?? HTTP_PORT;
  await new Promise<void>((ok, bad) => http.once("error", (e: NodeJS.ErrnoException) => bad(e.code === "EADDRINUSE" ? new Error(`Port ${port} is in use, perhaps by another "cutroom http". Stop that, or choose one with --port.`) : e)).listen(port, "127.0.0.1", ok));
  const real = (http.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${real}/mcp`, port: real, close: () => new Promise((done) => { http.close(() => done()); http.closeAllConnections(); }) };
}
