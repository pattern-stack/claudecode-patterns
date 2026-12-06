import { describe, expect, test } from "bun:test";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { type HcCores, type HcRun, hcInput, runningCores } from "../hc.js";

const one =
  (run: HcRun): HcCores =>
  async () => [{ name: "tempo", run }];

type Term = { address: string; name?: string; status?: string | null; state?: string };

/** A fake hc: `ls --label claude.session=<id>` filters a canned table; `send` answers as told; every call is logged. */
function fakeHc(
  over: {
    terms?: Record<string, Term[]>;
    ls?: { ok: boolean; out?: string; err?: string };
    send?: { ok: boolean; err?: string };
  } = {},
) {
  const table = over.terms ?? { "sess-a": [{ address: "t7", status: "idle", state: "live" }] };
  const calls: string[][] = [];
  const run: HcRun = async (args) => {
    calls.push(args);
    if (args[0] === "ls") {
      if (over.ls) return { ok: over.ls.ok, out: over.ls.out ?? "", err: over.ls.err ?? "" };
      const label = args[args.indexOf("--label") + 1] ?? "";
      const id = label.replace(/^claude\.session=/, "");
      return { ok: true, out: JSON.stringify({ terminals: table[id] ?? [] }), err: "" };
    }
    if (args[0] === "send")
      return { ok: over.send?.ok ?? true, out: '{"turn":1}', err: over.send?.err ?? "" };
    return { ok: true, out: "", err: "" };
  };
  return { run, calls };
}

describe("hcInput", () => {
  test("finds the terminal by its claude.session label and sends with hc send", async () => {
    const { run, calls } = fakeHc();
    const r = await hcInput(one(run)).deliver({ sessionId: "sess-a" }, "[voice] hello", true);
    expect(r).toMatchObject({ ok: true, adapter: "hc", terminalId: "t7", matched: 1, working: false });
    expect(calls).toEqual([
      ["ls", "--json", "--label", "claude.session=sess-a"],
      ["send", "--json", "--", "t7", "[voice] hello"],
    ]);
  });

  test("text starting with a dash stays text, and control characters are stripped", async () => {
    const { run, calls } = fakeHc();
    await hcInput(one(run)).deliver({ sessionId: "sess-a" }, "-x\u001b[2Jline\nnext", true);
    expect(calls[1]).toEqual(["send", "--json", "--", "t7", "-x[2Jline\nnext"]);
  });

  test("no terminal for the session is a plain 404 (the next adapter may try)", async () => {
    const { run, calls } = fakeHc();
    const r = await hcInput(one(run)).deliver({ sessionId: "other" }, "hi", true);
    expect(r).toMatchObject({ ok: false, adapter: "hc", status: 404 });
    expect(r.ok === false && r.unavailable).toBeFalsy();
    expect(calls.some((c) => c[0] === "send")).toBe(false);
  });

  test("without a session id it matches nothing and runs nothing", async () => {
    const { run, calls } = fakeHc();
    const r = await hcInput(one(run)).deliver({ cwd: "/repo" }, "hi", true);
    expect(r).toMatchObject({ ok: false, status: 404 });
    expect(calls).toEqual([]);
  });

  test("hc not running is unavailable, so another adapter may try", async () => {
    const { run } = fakeHc({ ls: { ok: false, err: "can't run hc: ENOENT" } });
    const r = await hcInput(one(run)).deliver({ sessionId: "sess-a" }, "hi", true);
    expect(r).toMatchObject({ ok: false, status: 404, unavailable: true });
  });

  test("unreadable ls output is a 502", async () => {
    const { run } = fakeHc({ ls: { ok: true, out: "not json" } });
    const r = await hcInput(one(run)).deliver({ sessionId: "sess-a" }, "hi", true);
    expect(r).toMatchObject({ ok: false, status: 502 });
  });

  test("two live terminals with the same session is a 409 with the candidates", async () => {
    const { run, calls } = fakeHc({
      terms: {
        "sess-a": [
          { address: "t7", name: "lead", status: "idle", state: "live" },
          { address: "t8", status: "working", state: "live" },
        ],
      },
    });
    const r = await hcInput(one(run)).deliver({ sessionId: "sess-a" }, "hi", true);
    expect(r).toMatchObject({
      ok: false,
      status: 409,
      details: {
        candidates: [
          { terminal: "t7", name: "lead", status: "idle" },
          { terminal: "t8", name: null, status: "working" },
        ],
      },
    });
    expect(calls.some((c) => c[0] === "send")).toBe(false);
  });

  test("a finished terminal doesn't count", async () => {
    const { run } = fakeHc({
      terms: {
        "sess-a": [
          { address: "t6", state: "finished" },
          { address: "t7", status: "idle", state: "live" },
        ],
      },
    });
    const r = await hcInput(one(run)).deliver({ sessionId: "sess-a" }, "hi", true);
    expect(r).toMatchObject({ ok: true, terminalId: "t7" });
  });

  test("a blocked terminal is a 423 and nothing is sent", async () => {
    const { run, calls } = fakeHc({
      terms: { "sess-a": [{ address: "t7", status: "blocked", state: "live" }] },
    });
    const r = await hcInput(one(run)).deliver({ sessionId: "sess-a" }, "hi", true);
    expect(r).toMatchObject({
      ok: false,
      status: 423,
      details: { reason: "blocked", terminal: "t7" },
    });
    expect(calls.some((c) => c[0] === "send")).toBe(false);
  });

  test("hc send refusing as blocked is a 423", async () => {
    const err = JSON.stringify({ error: { kind: "blocked", message: "t7 is blocked" } });
    const { run } = fakeHc({ send: { ok: false, err } });
    const r = await hcInput(one(run)).deliver({ sessionId: "sess-a" }, "hi", true);
    expect(r).toMatchObject({ ok: false, status: 423 });
  });

  test("the terminal ending before the send is a 404", async () => {
    const err = JSON.stringify({ error: { kind: "not_found", message: 'no terminal "t7"' } });
    const { run } = fakeHc({ send: { ok: false, err } });
    const r = await hcInput(one(run)).deliver({ sessionId: "sess-a" }, "hi", true);
    expect(r).toMatchObject({ ok: false, status: 404 });
  });

  test("any other send failure is a 502 carrying hc's message", async () => {
    const err = JSON.stringify({ error: { kind: "io", message: "socket closed" } });
    const { run } = fakeHc({ send: { ok: false, err } });
    const r = await hcInput(one(run)).deliver({ sessionId: "sess-a" }, "hi", true);
    expect(r).toMatchObject({ ok: false, status: 502 });
    expect(r.ok === false && r.error).toContain("socket closed");
  });

  test("submit=false is refused: hc can't type without Enter", async () => {
    const { run, calls } = fakeHc();
    const r = await hcInput(one(run)).deliver({ sessionId: "sess-a" }, "draft", false);
    expect(r).toMatchObject({ ok: false, status: 502, details: { reason: "no_type_only" } });
    expect(calls.some((c) => c[0] === "send")).toBe(false);
  });
});

describe("searching every core", () => {
  const core = (name: string, terms: Term[]) => {
    const f = fakeHc({ terms: { "sess-a": terms } });
    return { ...f, core: { name, run: f.run } };
  };
  const idle = (address: string): Term => ({ address, status: "idle", state: "live" });

  test("the session is found in whichever core runs it, and sent through that core", async () => {
    const a = core("builder", []);
    const b = core("tempo", [idle("t7")]);
    const r = await hcInput(async () => [a.core, b.core]).deliver({ sessionId: "sess-a" }, "hi", true);
    expect(r.ok).toBe(true);
    expect(a.calls.some((c) => c[0] === "send")).toBe(false);
    expect(b.calls.at(-1)).toEqual(["send", "--json", "--", "t7", "hi"]);
  });

  test("a core's own terminal wins over the same session seen through another core's machine", async () => {
    const a = core("builder", [idle("compute/t9")]);
    const b = core("tempo", [idle("t9")]);
    const r = await hcInput(async () => [a.core, b.core]).deliver({ sessionId: "sess-a" }, "hi", true);
    expect(r).toMatchObject({ ok: true, terminalId: "t9" });
  });

  test("a remote terminal two cores list counts once; two real ones are ambiguous", async () => {
    const a = core("builder", [idle("compute/t9")]);
    const b = core("personal", [idle("compute/t9")]);
    const single = await hcInput(async () => [a.core, b.core]).deliver({ sessionId: "sess-a" }, "hi", true);
    expect(single.ok).toBe(true);
    const c = core("tempo", [idle("t1")]);
    const d = core("work", [idle("t1")]);
    const two = await hcInput(async () => [c.core, d.core]).deliver({ sessionId: "sess-a" }, "hi", true);
    expect(two).toMatchObject({ ok: false, status: 409 });
  });

  test("one core failing doesn't hide the others", async () => {
    const bad = fakeHc({ ls: { ok: false, err: "boom" } });
    const good = core("tempo", [idle("t7")]);
    const r = await hcInput(async () => [{ name: "x", run: bad.run }, good.core]).deliver(
      { sessionId: "sess-a" },
      "hi",
      true,
    );
    expect(r.ok).toBe(true);
  });

  test("a session mid-turn says so", async () => {
    const a = core("tempo", [{ address: "t7", status: "working", state: "live" }]);
    const r = await hcInput(async () => [a.core]).deliver({ sessionId: "sess-a" }, "hi", true);
    expect(r).toMatchObject({ ok: true, working: true });
  });

  test("only cores whose socket answers are asked (hc would start the others)", async () => {
    const root = mkdtempSync("/tmp/cores-");
    for (const n of ["up", "down", "stale"]) mkdirSync(path.join(root, n));
    writeFileSync(path.join(root, "stale", "stale.sock"), "");
    const server = createServer().listen(path.join(root, "up", "up.sock"));
    await once(server, "listening");
    const { run } = fakeHc();
    expect((await runningCores(root, () => run, path.join(root, "none"))).map((c) => c.name)).toEqual(["up"]);
    server.close();
    rmSync(root, { recursive: true, force: true });
  });

  test("an older core's socket in the runtime folder counts too, once per name", async () => {
    const root = mkdtempSync("/tmp/cores-");
    const legacy = mkdtempSync("/tmp/cores-run-");
    mkdirSync(path.join(root, "new"));
    const a = createServer().listen(path.join(root, "new", "new.sock"));
    const b = createServer().listen(path.join(legacy, "default.sock"));
    const c = createServer().listen(path.join(legacy, "new.sock"));
    writeFileSync(path.join(legacy, "gone.sock"), "");
    await Promise.all([once(a, "listening"), once(b, "listening"), once(c, "listening")]);
    const { run } = fakeHc();
    expect((await runningCores(root, () => run, legacy)).map((x) => x.name)).toEqual(["default", "new"]);
    for (const s of [a, b, c]) s.close();
    for (const d of [root, legacy]) rmSync(d, { recursive: true, force: true });
  });
});
