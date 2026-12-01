/**
 * cc-viewer entry point.
 *
 * - Resolves a SQLite path under XDG_STATE_HOME / ~/.local/state/cc-viewer/
 * - Builds the Hono app — SPA assets are embedded at compile time via
 *   `scripts/codegen-static.ts` + `bun build --compile`.
 * - Serves on PORT (default 3993) via Bun.serve.
 */

import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { createServer } from "./app.js";
import { Pairing } from "./pairing.js";
import { watchCommandSources } from "./command-watcher.js";
import { EventStore } from "./event-store.js";
import { sessionInputFromEnv } from "./input/index.js";
import { SSEBroadcaster } from "./sse-broadcaster.js";
import { STATIC_BUNDLE } from "./static-bundle.js";
import { voiceFromEnv } from "./voice/index.js";

const PORT = Number.parseInt(process.env.PORT ?? "3993", 10);
// On the network by default; every request that isn't from this machine needs a paired device (pairing.ts).
// CC_VIEWER_HOST=127.0.0.1 keeps it on this machine only.
const HOST = process.env.CC_VIEWER_HOST ?? "0.0.0.0";
// CC_VIEWER_STATE_DIR moves the pairing key, voice state and database together (a second server on a spare port).
const STATE_DIR = path.resolve(
  process.env.CC_VIEWER_STATE_DIR ??
    path.join(process.env.XDG_STATE_HOME ?? path.join(homedir(), ".local", "state"), "cc-viewer"),
);

function resolveEventStore(): { store?: EventStore; banner: string } {
  if (process.env.CC_VIEWER_PERSISTENCE === "0") {
    return { banner: "disabled (CC_VIEWER_PERSISTENCE=0)" };
  }

  const dbPath = resolveDbPath();
  mkdirSync(path.dirname(dbPath), { recursive: true });

  try {
    const store = new EventStore({ path: dbPath });
    // No event count here: it reads a whole index and would hold up the first requests.
    return { store, banner: dbPath };
  } catch (err) {
    return { banner: `disabled (EventStore init failed: ${(err as Error).message})` };
  }
}

function resolveDbPath(): string {
  const override = process.env.CC_VIEWER_DB;
  if (override) return path.resolve(override);
  return path.join(STATE_DIR, "events.db");
}

const persistence = resolveEventStore();
const broadcaster = new SSEBroadcaster();

// Live-update the slash-command palette when plugin config changes on disk.
watchCommandSources(broadcaster);

const pairing = new Pairing(STATE_DIR);
// Adapters are bound here, once: how replies reach a terminal, and the voice module that speaks answers.
const input = sessionInputFromEnv();
const voice = voiceFromEnv({
  stateDir: path.join(STATE_DIR, "voice"),
  input,
  sessions: persistence.store,
  log: (...a: unknown[]) => console.log(new Date().toLocaleTimeString(), ...a),
});
if (voice) broadcaster.subscribe(voice.onViewerEvent);
const app = createServer({
  eventStore: persistence.store,
  broadcaster,
  pairing,
  input,
  voice,
});

const spaAssetCount = Object.keys(STATIC_BUNDLE).length;

console.log("");
console.log("  cc-viewer");
console.log(`  url      http://localhost:${PORT} (bound to ${HOST})`);
console.log(`  pairing  off-host devices pair at /pair (key in ${path.join(STATE_DIR, "viewer-key")})`);
console.log(`  storage  ${persistence.banner}`);
console.log(`  input    ${input.name}`);
console.log(`  voice    ${voice ? `http://localhost:${PORT}/voice` : "off (CC_VIEWER_VOICE=0)"}`);
console.log(
  `  spa      ${spaAssetCount > 0 ? `${spaAssetCount} embedded asset(s)` : "not bundled — run vite dev separately"}`,
);
console.log("");

export default {
  hostname: HOST,
  port: PORT,
  fetch: app.fetch,
  // SSE streams hold connections open indefinitely with bursty (or zero)
  // traffic. Bun's default 10s idle close would terminate them mid-flight
  // and trigger client reconnect storms (the dashboard "reconnecting…"
  // badge perpetually flashing). 0 disables idle reaping; the broadcaster
  // additionally emits keepalive pings every 15s so any intermediary
  // (proxy, browser) that has its own idle policy stays happy.
  idleTimeout: 0,
};
