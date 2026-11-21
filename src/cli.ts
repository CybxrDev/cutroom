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
                    [--folder PATH] keeps your files there, and brings along what you have. The old folder stays
                    until you say [--remove-old-folder]. [--yes] accepts a warning about the place
                    [--larger-voice] adds an optional better voice: 3.9 GB, for Macs with 16 GB of memory or more
  cutroom doctor    Check this computer and say how to fix each problem
  cutroom studio    Open the review app      [--port 4747] [--no-open]
                    It runs in the background. [--stop] ends it, [--foreground] keeps it in this terminal
  cutroom mcp       Serve one assistant over stdio (assistants start this themselves)
  cutroom http      Serve over HTTP on this computer  [--port 4748] [--allow-host NAME]

Your files are kept in ~/Movies/Cutroom unless you choose another folder in setup or in Studio.
CUTROOM_HOME goes before that choice.`;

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
  const { positionals: [command = "help"], values } = parseArgs({ allowPositionals: true, options: { port: { type: "string" }, "allow-host": { type: "string", multiple: true }, folder: { type: "string" }, "remove-old-folder": { type: "boolean" }, yes: { type: "boolean" }, "no-open": { type: "boolean" }, stop: { type: "boolean" }, foreground: { type: "boolean" }, "larger-voice": { type: "boolean" }, help: { type: "boolean", short: "h" } } });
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
      const { ensureStudio, IDLE_HOURS, serveStudio, stopStudio } = await import("./studio/service.ts");
      if (values.stop) return console.log(await stopStudio() ? "Studio has stopped." : "Studio is not running.");
      const served = values.foreground && await serveStudio({ ...(port !== undefined && { port }), onRender: (await import("./mcp/studio.ts")).startRender }), s = served || await ensureStudio({ ...(port !== undefined && { port }) });
      if (!values["no-open"]) (await import("node:child_process")).spawn(process.platform === "darwin" ? "open" : "xdg-open", [s.url], { stdio: "ignore" }).on("error", () => {});
      if (!served) return console.log(`Studio is at ${s.url}. It runs in the background and ends by itself after ${IDLE_HOURS} hours without a viewer. To end it now: cutroom studio --stop`);
      for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(sig, () => void served.stop());
      console.log(`Studio is at ${s.url}. Press Ctrl+C to stop.`);
      console.log(`Studio has stopped: ${await served.ended}.`);
      process.exit(0);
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
      await (await import("./core/setup-folder.ts")).setupFolder(console.log, { folder: values.folder, removeOld: values["remove-old-folder"], yes: values.yes });
      const { setup } = await import("./mcp/doctor.ts"), good = await setup(console.log, { larger: values["larger-voice"] === true });
      console.log(good ? `\nReady. Check any time with: cutroom doctor\n\n${clients()}` : "\nSetup is not complete. Fix the problem above and run it again.");
      process.exitCode = good ? 0 : 1;
      return;
    }
    default: throw new Error(`Unknown command "${command}".\n\n${HELP}`);
  }
}
main().catch((e: unknown) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
