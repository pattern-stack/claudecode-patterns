/**
 * SessionInput adapter: Herdr 2 (herdr-core, the `hc` CLI).
 *
 * Finds the terminal by the Claude session id its `claude.session` label carries (written by `herdr-claude-session`),
 * via `hc ls --label claude.session=<id>`, so a reply follows its session and never lands in whatever runs in that
 * terminal after the session ends. There is no cwd fallback: without a session id this adapter matches nothing.
 *
 * One machine runs several cores (HC_SESSION: tempo, builder, ...), and `hc` only answers for one. The dashboard serves
 * all of them, so every running core is searched and nothing is inherited from the terminal that started it. Only cores
 * whose socket answers are asked: any `hc` command, even `hc server status`, starts a core that isn't running.
 *
 * Delivery is `hc send`: one paste plus Enter. hc itself holds the send while a person's draft is unfinished and
 * refuses a terminal that is `blocked` on a question or approval (exit 9, kind `blocked`), which maps to 423.
 * hc has no "type without Enter", so `submit=false` is refused rather than silently submitted.
 *
 * The child runs without `HC_TERMINAL_ID`, so hc doesn't tag the reply as a message from whichever terminal
 * happened to start the dashboard: the text arrives as the person's own words.
 */

import { readdirSync } from "node:fs";
import { connect } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import type { DeliverResult, SessionInput } from "./session-input.js";

/** One running Herdr 2 core. `run` is an `hc` that talks to it and nothing else. */
export type HcRun = (args: string[]) => Promise<{ ok: boolean; out: string; err: string }>;
export interface HcCore {
  readonly name: string;
  readonly run: HcRun;
}
export type HcCores = () => Promise<HcCore[]>;

interface HcTerminal {
  address: string;
  name?: string | null;
  agent?: string;
  status?: string | null;
  state?: string;
}

const CALL_TIMEOUT_MS = 90_000; // `hc send` waits up to 60 s for a person's unfinished draft

export function spawnHc(session: string, bin = "hc"): HcRun {
  return async (args) => {
    try {
      const env: Record<string, string | undefined> = { ...process.env, HC_SESSION: session };
      for (const k of ["HC_TERMINAL_ID", "HC_TERMINAL_SOCKET", "HC_SOCKET", "HC_SCOPE"])
        delete env[k];
      const p = Bun.spawn([bin, ...args], {
        stdout: "pipe",
        stderr: "pipe",
        env,
        timeout: CALL_TIMEOUT_MS,
      });
      const [out, err] = await Promise.all([
        new Response(p.stdout).text(),
        new Response(p.stderr).text(),
      ]);
      return { ok: (await p.exited) === 0, out, err };
    } catch (e) {
      return { ok: false, out: "", err: `can't run ${bin}: ${(e as Error).message}` };
    }
  };
}

const answers = (socket: string) =>
  new Promise<boolean>((done) => {
    const s = connect(socket);
    const end = (up: boolean) => {
      s.destroy();
      done(up);
    };
    s.setTimeout(1000, () => end(false));
    s.once("connect", () => end(true));
    s.once("error", () => end(false));
  });

/**
 * The cores running on this machine: `<state>/herdr-core/<name>/<name>.sock` that accept a connection. Older herdr-core
 * (0.1.x) keeps its socket at `$XDG_RUNTIME_DIR/herdr-core/<name>.sock` instead, so that folder is searched too.
 */
export async function runningCores(
  root = path.join(
    process.env.XDG_STATE_HOME ?? path.join(homedir(), ".local", "state"),
    "herdr-core",
  ),
  make: (name: string) => HcRun = spawnHc,
  legacyRoot: string | undefined = process.env.XDG_RUNTIME_DIR
    ? path.join(process.env.XDG_RUNTIME_DIR, "herdr-core")
    : undefined,
): Promise<HcCore[]> {
  const sockets = new Map<string, string[]>();
  const add = (name: string, socket: string) => sockets.set(name, [...(sockets.get(name) ?? []), socket]);
  try {
    for (const d of readdirSync(root, { withFileTypes: true }))
      if (d.isDirectory()) add(d.name, path.join(root, d.name, `${d.name}.sock`));
  } catch {}
  if (legacyRoot)
    try {
      for (const d of readdirSync(legacyRoot, { withFileTypes: true }))
        if (!d.isDirectory() && d.name.endsWith(".sock"))
          add(d.name.slice(0, -".sock".length), path.join(legacyRoot, d.name));
    } catch {}
  const names = [...sockets.keys()].sort();
  const up = await Promise.all(
    names.map(async (n) => (await Promise.all((sockets.get(n) ?? []).map(answers))).some(Boolean)),
  );
  return names.filter((_, i) => up[i]).map((name) => ({ name, run: make(name) }));
}

/** hc prints `{error: {kind, message, hint}}` on stderr. */
function hcError(err: string): { kind?: string; message?: string } {
  try {
    const e = (JSON.parse(err) as { error?: { kind?: string; message?: string } }).error;
    return e ?? {};
  } catch {
    return {};
  }
}

// Control characters could end the paste early or drive the terminal; newlines and tabs are text.
// biome-ignore lint/suspicious/noControlCharactersInRegex: removing control characters is the point
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

/** Where a session was found: the core to send through, and its terminal there. */
interface Found extends HcTerminal {
  readonly core: HcCore;
}

/**
 * A core also lists the terminals of machines added to it (`compute/t29`), so one terminal can show up in two cores.
 * A core's own terminal wins over the same session seen from outside; a remote one seen twice counts once.
 */
function distinct(found: Found[]): Found[] {
  const own = found.filter((t) => !t.address.includes("/"));
  return own.length
    ? own
    : found.filter((t, i) => found.findIndex((o) => o.address === t.address) === i);
}

export function hcInput(cores: HcCores = () => runningCores()): SessionInput {
  const fail = (
    status: 404 | 409 | 423 | 502,
    error: string,
    extra: Partial<DeliverResult> = {},
  ): DeliverResult => ({ ok: false, adapter: "hc", status, error, ...extra }) as DeliverResult;

  return {
    name: "hc",
    async deliver(target, rawText, submit) {
      if (!target.sessionId) return fail(404, "hc matches sessions by Claude session id only");

      const lists = await Promise.all(
        (await cores()).map(async (core) => ({
          core,
          r: await core.run(["ls", "--json", "--label", `claude.session=${target.sessionId}`]),
        })),
      );
      const answered = lists.filter((l) => l.r.ok);
      if (answered.length === 0)
        return fail(404, "Herdr 2 (hc) isn't running here", {
          unavailable: true,
          details: lists.map((l) => `${l.core.name}: ${l.r.err.trim().slice(0, 120)}`),
        });
      let terminals: Found[];
      try {
        terminals = distinct(
          answered.flatMap(({ core, r }) =>
            ((JSON.parse(r.out) as { terminals?: HcTerminal[] }).terminals ?? [])
              .filter((t) => (t.state ?? "live") === "live")
              .map((t) => ({ ...t, core })),
          ),
        );
      } catch {
        return fail(502, "couldn't read `hc ls`");
      }

      if (terminals.length === 0) return fail(404, "no Herdr 2 terminal is running this session");
      if (terminals.length > 1) {
        return fail(409, "more than one Herdr 2 terminal carries this session", {
          details: {
            candidates: terminals.map((t) => ({
              core: t.core.name,
              terminal: t.address,
              name: t.name ?? null,
              status: t.status ?? null,
            })),
          },
        });
      }
      const found = terminals[0] as Found;
      const terminal = found.address;
      const working = found.status === "working";
      const blocked = () =>
        fail(
          423,
          "Claude is waiting on a question or approval in that terminal. Answer it there first.",
          {
            details: { reason: "blocked", terminal },
          },
        );
      if (found.status === "blocked") return blocked();

      if (!submit) {
        return fail(502, "hc can only paste and submit; it can't leave text unsent in the box", {
          details: { reason: "no_type_only", terminal },
        });
      }

      const text = rawText.replace(CONTROL, "");
      // `--` so text starting with "-" stays text.
      const s = await found.core.run(["send", "--json", "--", terminal, text]);
      if (s.ok) return { ok: true, adapter: "hc", terminalId: terminal, matched: 1, working };
      const e = hcError(s.err);
      if (e.kind === "blocked") return blocked();
      if (e.kind === "not_found" || e.kind === "finished")
        return fail(404, "that Herdr 2 terminal ended before the reply was sent");
      return fail(
        502,
        `sending to ${terminal} failed: ${(e.message ?? (s.err || s.out)).trim().slice(0, 160)}`,
      );
    },
  };
}
