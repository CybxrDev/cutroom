/** The MCP server: lists tools and prompts, checks arguments and turns failures into advice. */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ErrorCode, GetPromptRequestSchema, ListPromptsRequestSchema, ListToolsRequestSchema, McpError } from "@modelcontextprotocol/sdk/types.js";
import type { Tool as ListedTool } from "@modelcontextprotocol/sdk/types.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { REPO } from "../core/paths.ts";
import { INSTRUCTIONS, promptArgs, PROMPTS } from "./prompts.ts";
import { cut } from "./text.ts";
import { TOOLS } from "./tools.ts";
import type { Tool } from "./tools.ts";
import { stopAll } from "./work.ts";
import type { Result } from "./work.ts";

export const VERSION = (JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")) as { version: string }).version;

/** Drops what only costs tokens: the dialect, the bounds zod adds to every whole number, that anything goes where nothing is said, and that seconds and volumes are not negative. */
const idle = (k: string, x: unknown) => /^(\$schema|propertyNames)$/.test(k) || typeof x === "number" && (Math.abs(x) === Number.MAX_SAFE_INTEGER || x === 0 && /^(minimum|exclusiveMinimum)$/.test(k)) || k === "additionalProperties" && typeof x === "object" && !Object.keys(x!).length;
const lean = (v: unknown): unknown => Array.isArray(v) ? v.map(lean) : v && typeof v === "object"
  ? Object.fromEntries(Object.entries(v).filter(([k, x]) => !idle(k, x)).map(([k, x]) => [k, lean(x)])) : v;
const bare = (v: any): any => Array.isArray(v) ? v.map(bare) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).filter(([k, x]) => !(k === "description" && typeof x === "string" || /^(additionalProperties|minimum|maximum|exclusiveMinimum)$/.test(k) && typeof x !== "object")).map(([k, x]) => [k, bare(x)])) : v;
/** Said in words where the fields would cost more than they help. Their values are checked all the same. */
const brief = (v: any): any => Array.isArray(v) ? v.map(brief) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === "color" && (x as any).properties ? { type: "object", description: (x as any).description } : brief(x)])) : v;
/** Clips, overlays and sounds have the same fields in both editing tools. Explaining them, and their limits, once saves over 1000 tokens. */
function schemaOf(t: Tool) {
  const s = brief(lean(z.toJSONSchema(t.input, { io: "input" }))) as any, fields = t.name === "revise_edit" && s.properties.operations.items.properties;
  if (fields) for (const k of ["clips", "overlays", "music", "sfx"]) fields[k] = { ...bare(fields[k]), description: "Fields as explained in create_edit" };
  return s as ListedTool["inputSchema"];
}
export const LISTED: ListedTool[] = TOOLS.map((t) => ({
  name: t.name, title: t.title, description: t.description, inputSchema: schemaOf(t),
  annotations: { readOnlyHint: t.readOnly ?? false, destructiveHint: false, openWorldHint: t.openWorld ?? false },
}));

/** Some clients send lists and numbers as text. Where text does not fit, try what it spells. */
function check(t: Tool, given: unknown): { data: unknown } | { problem: string } {
  const args = structuredClone(given ?? {}) as Record<string, unknown>;
  for (let i = 0; ; i++) {
    const r = t.input.safeParse(args);
    if (r.success) return { data: r.data };
    let changed = false;
    if (i < 4) for (const issue of r.error.issues) {
      const path = [...issue.path] as (string | number)[], key = path.pop();
      if (key === undefined || issue.code !== "invalid_type") continue;
      const holder = path.reduce<any>((o, k) => o?.[k], args), v = holder?.[key];
      if (v === null) { delete holder[key]; changed = true; continue; }
      if (typeof v === "string") try { const x: unknown = JSON.parse(v); if (typeof x !== "string") { holder[key] = x; changed = true; continue; } } catch { /* Not JSON. */ }
      if (typeof v === "string" && issue.expected === "object" && /^(\w+:)?[pw]\d+/.test(v)) { holder[key] = { from: v }; changed = true; }
      else if (issue.expected === "array" && v !== undefined && !Array.isArray(v)) { holder[key] = [v]; changed = true; }
    }
    if (!changed) return { problem: `${t.name} was not run. Fix these arguments:\n${r.error.issues.slice(0, 8).map((x) => `- ${x.path.join(".") || "arguments"}: ${x.message}`).join("\n")}\nIt takes: ${Object.keys(t.input.shape).join(", ")}.` };
  }
}

export async function callTool(name: string, args: unknown): Promise<Result> {
  const t = TOOLS.find((x) => x.name === name);
  if (!t) throw new McpError(ErrorCode.InvalidParams, `There is no tool "${name}".`);
  const c = check(t, args);
  if ("problem" in c) return { content: [{ type: "text", text: c.problem }], isError: true };
  try { return await t.run(c.data as never); } catch (e) { return { content: [{ type: "text", text: cut(e instanceof Error ? e.message : String(e), 4000) }], isError: true }; }
}

/** Results are text and pictures only. Codex shows a model nothing but structuredContent when a result has it, which would hide the pictures. */
export function createServer(): Server {
  const server = new Server({ name: "cutroom", title: "Cutroom video editor", version: VERSION }, { capabilities: { tools: {}, prompts: {} }, instructions: INSTRUCTIONS });
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: LISTED }));
  server.setRequestHandler(CallToolRequestSchema, async (r) => ({ ...await callTool(r.params.name, r.params.arguments) }));
  server.setRequestHandler(ListPromptsRequestSchema, () => ({ prompts: PROMPTS.map((p) => ({ name: p.name, title: p.title, description: p.description, arguments: Object.entries(p.args).map(([name, a]) => ({ name, description: a.description, required: a.required ?? false })) })) }));
  server.setRequestHandler(GetPromptRequestSchema, (r) => {
    const p = PROMPTS.find((x) => x.name === r.params.name), a = p && promptArgs(p).safeParse(r.params.arguments ?? {});
    if (!p || !a?.success) throw new McpError(ErrorCode.InvalidParams, p ? `Prompt "${p.name}" needs: ${Object.entries(p.args).filter(([, x]) => x.required).map(([k]) => k).join(", ")}.` : `There is no prompt "${r.params.name}".`);
    return { description: p.description, messages: [{ role: "user" as const, content: { type: "text" as const, text: p.text(a.data as Record<string, string>) } }] };
  });
  return server;
}

let leaving: Promise<void> | undefined;
/** Ends child processes before leaving, so a closed client does not leave a render running. Studio is a process of its own and stays. */
export const leave = (code = 0) => leaving ??= (async () => {
  setTimeout(() => process.exit(code), 5000).unref();
  await stopAll().catch(() => {});
  process.exit(code);
})();
export const leaveOnSignals = () => { for (const s of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(s, () => void leave()); };

export async function serveStdio() {
  // Only protocol may reach stdout: a stray print from any library would break the connection.
  console.log = console.info = console.debug = console.error;
  leaveOnSignals();
  process.stdin.once("end", () => void leave()).once("close", () => void leave());
  process.stdout.on("error", () => void leave());
  await createServer().connect(new StdioServerTransport());
}
