#!/usr/bin/env node
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { parseArgs } from "node:util";
import { REPO } from "./core/paths.ts";

// Apps started from the Dock get a short PATH without Homebrew, and would not find yt-dlp or uv.
const path = (process.env.PATH ?? "").split(delimiter);
process.env.PATH = [...path, ...["/opt/homebrew/bin", "/usr/local/bin", join(homedir(), ".local/bin")].filter((d) => !path.includes(d))].join(delimiter);

const HELP = `Cutroom: a local video editor for AI assistants.

  cutroom setup     Install what is needed and show how to connect an assistant
  cutroom doctor    Check this computer and say how to fix each problem
  cutroom studio    Open the review app      [--port 4747] [--no-open]
  cutroom mcp       Serve one assistant over stdio (assistants start this themselves)
  cutroom http      Serve over HTTP on this computer  [--port 4748] [--allow-host NAME]

Projects are kept in ~/Movies/Cutroom. Set CUTROOM_HOME to change that.`;

/** A path to node that survives upgrades: Homebrew's own folder names the version. */
const node = () => ["/opt/homebrew/bin/node", "/usr/local/bin/node"].find((f) => existsSync(f) && realpathSync(f) === realpathSync(process.execPath)) ?? process.execPath;
const clients = () => {
  const cli = join(REPO, "src/cli.ts"), q = (s: string) => (/^[\w./-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`), run = `${q(node())} ${q(cli)} mcp`;
  return `Connect an assistant. Run or paste the one you use; nothing has been changed for you.

Claude Code
  claude mcp add --scope user cutroom -- ${run}

Codex
  codex mcp add cutroom -- ${run}

Claude Desktop, Cursor and most others: add this to their MCP settings file
${JSON.stringify({ mcpServers: { cutroom: { command: node(), args: [cli, "mcp"] } } }, null, 2)}

Details, ChatGPT included: ${join(REPO, "docs/SETUP.md")}`;
};

async function main() {
  const { positionals: [command = "help"], values } = parseArgs({ allowPositionals: true, options: { port: { type: "string" }, "allow-host": { type: "string", multiple: true }, "no-open": { type: "boolean" }, help: { type: "boolean", short: "h" } } });
  const port = values.port === undefined ? undefined : Number(values.port);
  if (port !== undefined && !(Number.isInteger(port) && port >= 0 && port < 65536)) throw new Error("--port must be a number from 0 to 65535.");
  if (values.help) return console.log(HELP);
  switch (command) {
    case "help": return console.log(HELP);
    case "mcp": return (await import("./mcp/server.ts")).serveStdio();
    case "http": {
      const [{ serveHttp }, { leaveOnSignals }] = await Promise.all([import("./mcp/http.ts"), import("./mcp/server.ts")]), token = process.env.CUTROOM_TOKEN || undefined;
      const s = await serveHttp({ ...(port !== undefined && { port }), allowHosts: values["allow-host"] ?? [], token });
      leaveOnSignals();
      return console.log(`Cutroom is at ${s.url}${token ? ", bearer token needed (CUTROOM_TOKEN)" : ", for programs on this computer"}. Press Ctrl+C to stop.`);
    }
    case "studio": {
      const [{ studio }, { leaveOnSignals }] = await Promise.all([import("./mcp/studio.ts"), import("./mcp/server.ts")]), s = await studio(port);
      if (!values["no-open"]) (await import("node:child_process")).spawn(process.platform === "darwin" ? "open" : "xdg-open", [s.url], { stdio: "ignore" }).on("error", () => {});
      if (s.reused) return console.log(`Studio is already running at ${s.url}.`);
      leaveOnSignals();
      return console.log(`Studio is at ${s.url}. Press Ctrl+C to stop.`);
    }
    case "doctor": {
      const checks = await (await import("./mcp/doctor.ts")).doctor(), mark = { ok: "ok      ", problem: "PROBLEM ", optional: "optional" };
      for (const c of checks) console.log(`${mark[c.state]}  ${c.name}: ${c.detail}${c.fix ? `\n          Fix: ${c.fix}` : ""}`);
      const bad = checks.filter((c) => c.state === "problem").length;
      console.log(bad ? `\n${bad} to fix.` : "\nReady.");
      process.exitCode = bad ? 1 : 0;
      return;
    }
    case "setup": {
      const { setup } = await import("./mcp/doctor.ts"), good = await setup(console.log);
      console.log(good ? `\nReady. Check any time with: cutroom doctor\n\n${clients()}` : "\nSetup is not complete. Fix the problem above and run it again.");
      process.exitCode = good ? 0 : 1;
      return;
    }
    default: throw new Error(`Unknown command "${command}".\n\n${HELP}`);
  }
}
main().catch((e: unknown) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
