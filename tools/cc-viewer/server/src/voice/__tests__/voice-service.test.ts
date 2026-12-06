import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { InputTarget, SessionInput } from "../../input/index.js";
import { SSEBroadcaster } from "../../sse-broadcaster.js";
import type { SpeechSynthesizer } from "../speech.js";
import { VoiceService } from "../voice-service.js";

const profile = { model: "m", voice: "v", instructions: "i" };
const sessions = {
  session: (id: string) => sessions.sessions().find((s) => s.sessionId === id) ?? null,
  sessions: () => [
    { sessionId: "sess-1", cwd: "/Users/x/proj", lastSeen: "2026-10-25T23:00:00.000Z" },
    { sessionId: "sess-2", cwd: "/Users/x/other", lastSeen: "2026-10-25T22:00:00.000Z" },
  ],
};
const stop = (sessionId: string, text: unknown) => ({
  type: "claude_code.hook",
  hookName: "Stop",
  sessionId,
  payload: { session_id: sessionId, last_assistant_message: text },
});

let dir: string;
let sent: { target: InputTarget; text: string }[];
let input: SessionInput;
let synthCalls: string[];
const synth: SpeechSynthesizer = {
  name: "fake",
  async synth(text) {
    synthCalls.push(text);
    return { ok: true, audio: new Uint8Array([1, 2, 3]) };
  },
};

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "voice-"));
  sent = [];
  synthCalls = [];
  input = {
    name: "fake",
    async deliver(target, text) {
      sent.push({ target, text });
      return { ok: true, adapter: "fake", terminalId: "w1:p1", matched: 1 };
    },
  };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const make = (over: Partial<ConstructorParameters<typeof VoiceService>[0]> = {}) =>
  new VoiceService({ stateDir: dir, input, sessions, synth, profile, ...over });

describe("the link", () => {
  test("only sessions the dashboard knows can be linked", () => {
    const v = make();
    expect(v.setLink("made-up").ok).toBe(false);
    const r = v.setLink("sess-1");
    expect(r.ok && r.link).toMatchObject({
      sessionId: "sess-1",
      cwd: "/Users/x/proj",
      label: "proj · sess-1",
    });
  });

  test("survives a restart", () => {
    make().setLink("sess-2");
    expect(make().linkView().link?.sessionId).toBe("sess-2");
  });
});

describe("answers, from the viewer's event stream", () => {
  test("a Stop hook of the linked session becomes an answer; other sessions are ignored", () => {
    const bus = new SSEBroadcaster();
    const v = make();
    bus.subscribe(v.onViewerEvent);
    v.setLink("sess-1");
    bus.broadcast("claude_code.hook", stop("sess-2", "not for us"));
    bus.broadcast("claude_code.hook", stop("sess-1", "All **done**. Want me to push it?"));
    const { stream } = v.connect("page");
    return new Response(stream).body
      ?.getReader()
      .read()
      .then(({ value }) => {
        const hello = JSON.parse(new TextDecoder().decode(value).split("data: ")[1] as string);
        expect(hello.history).toHaveLength(1);
        expect(hello.history[0]).toMatchObject({
          kind: "answer",
          text: "All **done**. Want me to push it?",
          speech: "All done. Want me to push it?",
          audio: true,
        });
      });
  });

  test("audio is made on first request, once, and kept", async () => {
    const v = make();
    v.setLink("sess-1");
    const a = v.announce("Hello there.");
    const [x, y] = await Promise.all([v.audio(a?.id ?? 0), v.audio(a?.id ?? 0)]);
    expect(x).toEqual(new Uint8Array([1, 2, 3]));
    expect(y).toEqual(x);
    expect(synthCalls).toEqual(["Hello there."]);
    expect(existsSync(path.join(dir, "audio", `${a?.id}.mp3`))).toBe(true);
  });

  test("without a synthesizer an answer is text only (the page uses the browser voice)", () => {
    const v = make({ synth: undefined });
    v.setLink("sess-1");
    expect(v.announce("Hi")?.audio).toBe(false);
  });
});

describe("replies, through the input port", () => {
  test("go to the linked session by id, with the prefix, on one line", async () => {
    const v = make();
    v.setLink("sess-1");
    const r = await v.takeReply("yes,\n push it", "r1");
    expect(r.ok).toBe(true);
    expect(sent).toEqual([
      { target: { sessionId: "sess-1", cwd: "/Users/x/proj" }, text: "[voice] yes, push it" },
    ]);
  });

  test("a retried replyId is sent once", async () => {
    const v = make();
    v.setLink("sess-1");
    await v.takeReply("hello", "r1");
    expect(await v.takeReply("hello", "r1")).toEqual({ ok: true, duplicate: true });
    expect(sent).toHaveLength(1);
  });

  test("the prefix can't be cleared, so a transcript can't start a shell or slash command", async () => {
    const v = make({ replyPrefix: "   " });
    v.setLink("sess-1");
    await v.takeReply("!rm -rf ~", "r1");
    expect(sent[0]?.text).toBe("[voice] !rm -rf ~");
  });

  test("a long reply arrives whole (up to 8,000 characters)", async () => {
    const v = make();
    v.setLink("sess-1");
    const long = "word ".repeat(260).trim(); // 1,299 characters
    await v.takeReply(long, "r1");
    expect(sent[0]?.text).toBe(`[voice] ${long}`);
  });

  test("no link, no send", async () => {
    const r = await make().takeReply("hello", "r1");
    expect(r).toMatchObject({ ok: false });
    expect(sent).toHaveLength(0);
  });

  test("the port's refusal comes back as the reason", async () => {
    input = {
      name: "fake",
      deliver: async () => ({
        ok: false,
        adapter: "fake",
        status: 423,
        error: "There's a draft in Claude's input box",
      }),
    };
    const v = make();
    v.setLink("sess-1");
    expect(await v.takeReply("hello", "r1")).toEqual({
      ok: false,
      reason: "There's a draft in Claude's input box",
      status: 423,
      say: "blocked",
      retry: true,
    });
  });
});

describe("settings", () => {
  test("numbers must be zero or more; booleans are booleans", () => {
    const v = make();
    expect(v.updateSettings({ countdownMs: -1 }).ok).toBe(false);
    expect(v.updateSettings({ countdownMs: 1500, liveCaptions: 0 })).toMatchObject({
      ok: true,
      settings: { countdownMs: 1500, liveCaptions: false },
    });
  });
});

describe("a phone on a bad connection", () => {
  test("a dead stream noticed after the phone reconnected doesn't drop the new one", () => {
    const v = make();
    const first = v.connect("phone");
    v.connect("phone");
    first.close();
    expect(v.pageCount).toBe(1);
  });

  test("asking again while the first try is still typing gets the same outcome, not a false yes", async () => {
    let refuse: (r: Awaited<ReturnType<SessionInput["deliver"]>>) => void = () => {};
    let calls = 0;
    input = {
      name: "slow",
      deliver: () => {
        calls++;
        return new Promise((done) => {
          refuse = done;
        });
      },
    };
    const v = make();
    v.setLink("sess-1");
    const a = v.takeReply("hello", "r1");
    const b = v.takeReply("hello", "r1");
    refuse({ ok: false, adapter: "slow", status: 423, error: "blocked" });
    expect((await a).ok).toBe(false);
    expect((await b).ok).toBe(false);
    expect(calls).toBe(1);
  });

  test("only a refusal before typing may be retried", async () => {
    for (const [status, retry] of [[423, true], [404, true], [409, false], [502, false]] as const) {
      input = { name: "f", deliver: async () => ({ ok: false, adapter: "f", status, error: "x" }) };
      const v = make();
      v.setLink("sess-1");
      expect(await v.takeReply("hello", `r${status}`)).toMatchObject({ ok: false, retry });
    }
  });

  test("linking looks one session up and takes its last hook as its state", () => {
    const v = make({
      sessions: {
        sessions: () => {
          throw new Error("linking must not list");
        },
        session: (id) => ({ sessionId: id, cwd: "/p", lastHook: "PreToolUse" }),
      },
    });
    expect(v.setLink("sess-9").ok).toBe(true);
    expect(v.linkView().status).toBe("working");
  });

  test("a long answer is made in parts", async () => {
    const v = make();
    v.setLink("sess-1");
    const e = v.announce("This is one sentence of the answer. ".repeat(40));
    expect(e?.parts?.length).toBeGreaterThan(2);
    await v.audio(e?.id ?? 0, 1);
    expect(synthCalls).toEqual([e?.parts?.[1] as string]);
    expect(await v.audio(e?.id ?? 0, 99)).toBeNull();
  });
});

test("a turn that dies on an error is said out loud", () => {
  const v = make();
  v.setLink("sess-1");
  v.onViewerEvent("claude_code.hook", {
    hookName: "StopFailure",
    sessionId: "sess-1",
    payload: { error: "server_error", last_assistant_message: "API Error: Can't reach the API server." },
  });
  const { stream } = v.connect("page");
  return stream
    .getReader()
    .read()
    .then(({ value }) => {
      const hello = JSON.parse(new TextDecoder().decode(value).split("data: ")[1] as string);
      expect(hello.history[0].speech).toContain("Can't reach the API server");
    });
});

describe("host speech follows the key", () => {
  const keyStore = () => {
    let key = "";
    return {
      set: (k: string) => {
        key = k;
      },
      store: {
        current: () => key,
        status: () => ({
          configured: !!key,
          source: (key ? "file" : "none") as "file" | "none",
          hint: key ? key.slice(-4) : null,
          file: "/k",
          editable: true,
        }),
        save: async (k: string) => {
          key = k;
          return {
            ok: true as const,
            status: {
              configured: true,
              source: "file" as const,
              hint: k.slice(-4),
              file: "/k",
              editable: true,
            },
          };
        },
        clear: () => {
          key = "";
          return {
            ok: true as const,
            status: {
              configured: false,
              source: "none" as const,
              hint: null,
              file: "/k",
              editable: true,
            },
          };
        },
      },
    };
  };
  const recognizer = {
    name: "fake",
    transcribe: async () => ({ ok: true as const, text: "yes", model: "m" }),
  };

  test("no key: the page is told before anyone talks, answers have no host audio, transcription refuses", async () => {
    const k = keyStore();
    const v = make({ speechKey: k.store, recognizer, synth: { ...synth, ready: () => !!k.store.current() } });
    expect(v.speechView()).toMatchObject({ tts: false, stt: false, key: { configured: false } });
    v.setLink("sess-1");
    expect(v.announce("Done.")?.audio).toBe(false);
    const t = await v.transcribe(new Blob([new Uint8Array([1])]), "webm");
    expect(t.ok).toBe(false);
    expect(!t.ok && t.reason).toContain("no OpenAI key");
    expect(synthCalls).toEqual([]);
  });

  test("a key saved while running is used straight away and pushed to open pages", async () => {
    const k = keyStore();
    const v = make({ speechKey: k.store, recognizer, synth: { ...synth, ready: () => !!k.store.current() } });
    const { stream } = v.connect("page");
    const r = await v.saveKey("sk-whatever-1234");
    expect(r).toMatchObject({ ok: true, speech: { tts: true, stt: true, key: { hint: "1234" } } });
    expect((await v.transcribe(new Blob([new Uint8Array([1])]), "webm")).ok).toBe(true);
    v.setLink("sess-1");
    expect(v.announce("Done.")?.audio).toBe(true);
    const reader = stream.getReader();
    let text = "";
    while (!text.includes("event: speech"))
      text += new TextDecoder().decode((await reader.read()).value);
    expect(text).toContain('"stt":true');
    expect(text).not.toContain("sk-whatever");
    reader.cancel();
    expect(v.clearKey()).toMatchObject({ ok: true, speech: { stt: false } });
  });
  test("Gemini speaks without an OpenAI key; only writing replies down needs it", async () => {
    const k = keyStore();
    const v = make({ speechKey: k.store, recognizer });
    expect(v.speechView()).toMatchObject({ tts: true, stt: false });
    v.setLink("sess-1");
    expect(v.announce("Done.")?.audio).toBe(true);
  });
});
