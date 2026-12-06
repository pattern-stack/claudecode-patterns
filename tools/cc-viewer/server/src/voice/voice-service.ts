/**
 * The voice module: speaks the linked session's answers and types spoken replies back into it.
 *
 * It owns no transport of its own. Both directions run on the viewer's existing interfaces:
 *   - out: the viewer's event stream (SSEBroadcaster.subscribe). A `Stop` hook for the linked session carries the
 *     turn's final message (`last_assistant_message`); that text is the answer.
 *   - in:  the SessionInput port (input/), the same one POST /admin/input/send projects. Herdr finds the pane by
 *     session id.
 * Speech is behind its own two ports (speech.ts). State (link, settings, history, clips) lives in `stateDir`.
 *
 * Moved from the voice relay (~/.claude/skills/final-answer/web/server.ts): history + clip pruning, the one-active-
 * page rule, idempotent replies, the reply prefix. Dropped: the relay's own token, TLS, pane id and herdr calls.
 */

import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { SessionInput } from "../input/index.js";
import { speakable, speechParts } from "./speakable.js";
import type {
  SpeechKeyStatus,
  SpeechKeyStore,
  SpeechRecognizer,
  SpeechSynthesizer,
  VoiceProfile,
} from "./speech.js";
import { cleanWav } from "./wav.js";

/** The one Claude Code session the voice page talks to. Chosen from sessions the viewer already knows. */
export interface VoiceLink {
  readonly sessionId: string;
  readonly cwd: string | null;
  readonly label: string;
  readonly linkedAt: number;
}

export interface VoiceEntry {
  readonly id: number;
  readonly ts: number;
  readonly kind: "answer" | "reply";
  readonly sessionId: string;
  /** What Claude wrote, or what was transcribed and sent. */
  readonly text: string;
  /** What is said out loud for an answer (speakable(text)). */
  readonly speech?: string;
  /** An answer whose audio can be fetched (a synthesizer is configured). */
  readonly audio?: boolean;
  /** The speech, cut at sentence ends: one clip each, so a long answer starts as soon as the first is made. */
  readonly parts?: string[];
  readonly replyId?: string;
}

/** Per listening device and room. The page edits only these. */
export interface VoiceSettings {
  readonly silenceMs: number;
  readonly countdownMs: number;
  readonly listenWindowMs: number;
  readonly sensitivity: number;
  readonly liveCaptions: boolean;
}

/** What the page needs to know about host speech, before anyone talks. Never carries the key. */
export interface SpeechView {
  /** Answers are spoken by the host's voice (else the browser's). */
  readonly tts: boolean;
  /** Replies are written down by the host (else only by the browser's recognition, where it has one). */
  readonly stt: boolean;
  readonly key: SpeechKeyStatus | null;
}

export type LinkStatus = "idle" | "working" | "waiting" | "ended" | "unknown";

/** The viewer's session registry (EventStore). `session` looks one up without listing the rest. */
export interface SessionDirectory {
  session(id: string): { sessionId: string; cwd: string | null; lastHook?: string | null } | null;
  sessions(limit: number): { sessionId: string; cwd: string | null; lastSeen: string }[];
}

export interface VoiceDeps {
  readonly stateDir: string;
  readonly input: SessionInput;
  readonly sessions?: SessionDirectory;
  readonly synth?: SpeechSynthesizer;
  readonly recognizer?: SpeechRecognizer;
  /** OpenAI's key: speech-to-text needs it; speech out is ready while any of its voices is (see `ready`). */
  readonly speechKey?: SpeechKeyStore;
  readonly profile: VoiceProfile;
  /** Put in front of every reply so Claude reads it as a transcript. Never empty. */
  readonly replyPrefix?: string;
  readonly maxSpeechChars?: number;
  readonly log?: (...a: unknown[]) => void;
}

export type ReplyResult =
  | { ok: true; entry?: VoiceEntry; duplicate?: boolean; adapter?: string; working?: boolean }
  /** `retry`: nothing was typed, so sending the same replyId again is safe. False when it may have arrived. */
  | { ok: false; reason: string; status?: number; say: PhraseName; retry: boolean };

/**
 * What the page says on its own, as clips in the answer voice. The page loads them all at Start, so it can still speak
 * when the connection is gone.
 */
export const PHRASES = {
  ack: "Got it.",
  queued: "Got it. Claude is still working, so it's queued.",
  offline: "No connection. I kept that, and I'll send it when we're back.",
  later: "No internet right now. I kept what you said, and I'll send it when it's back.",
  lost: "Lost the connection. Reconnecting.",
  back: "Connected again.",
  blocked:
    "Claude is waiting on a question on the Mac, so that isn't sent. I kept it, and I'll keep trying.",
  gone: "That session isn't open in a terminal, so that isn't sent. I kept it, and I'll keep trying.",
  unlinked: "No session is linked. I kept that.",
  unsure: "I'm not sure that arrived. Ask Claude before you say it again.",
  unclear: "Sorry, I couldn't make that out. Say it again.",
  cancelled: "Cancelled.",
  muted: "Stopped listening. Tap Talk to start again.",
  gaveup: "I couldn't send something you said. It's on the page.",
  nothing: "Nothing to repeat yet.",
} as const;
export type PhraseName = keyof typeof PHRASES;

export const DEFAULT_SETTINGS: VoiceSettings = {
  silenceMs: 1700,
  countdownMs: 0, // Doug, 2026-10-25: a reply goes as soon as it is transcribed
  listenWindowMs: 90_000,
  sensitivity: 2.5,
  liveCaptions: true,
};
const SETTING_KEYS = Object.keys(DEFAULT_SETTINGS) as (keyof VoiceSettings)[];
const KEEP = 30; // answers + replies kept (and answer clips)
const MAX_REPLY = 8000; // about eight minutes of talking
const DEFAULT_PREFIX = "[voice] ";

const HOOK_STATUS: Record<string, LinkStatus> = {
  SessionStart: "idle",
  UserPromptSubmit: "working",
  PreToolUse: "working",
  PostToolUse: "working",
  SubagentStart: "working",
  PermissionRequest: "waiting",
  Elicitation: "waiting",
  Stop: "idle",
  StopFailure: "idle",
  SessionEnd: "ended",
};

interface HookEventShape {
  hookName?: string;
  sessionId?: string;
  cwd?: string;
  payload?: Record<string, unknown>;
}

type Client = { id: string; since: number; send: (event: string, data: unknown) => void };

const labelFor = (sessionId: string, cwd: string | null) =>
  `${cwd ? path.basename(cwd) : "session"} · ${sessionId.slice(0, 8)}`;

export class VoiceService {
  private readonly dir: string;
  private readonly audioDir: string;
  private readonly prefix: string;
  private readonly maxSpeech: number;
  private readonly log: (...a: unknown[]) => void;
  private link: VoiceLink | null;
  private status: LinkStatus = "unknown";
  private settings: VoiceSettings;
  private history: VoiceEntry[];
  private seq: number;
  private readonly clips = new Map<string, Promise<Uint8Array | null>>();
  private readonly sending = new Map<string, Promise<ReplyResult>>();
  private readonly clients = new Map<string, Client>();
  private claimed = "";

  constructor(private readonly deps: VoiceDeps) {
    this.dir = deps.stateDir;
    this.audioDir = path.join(this.dir, "audio");
    mkdirSync(this.audioDir, { recursive: true, mode: 0o700 });
    this.prefix = deps.replyPrefix?.trim() ? deps.replyPrefix : DEFAULT_PREFIX;
    this.maxSpeech = deps.maxSpeechChars ?? 4000;
    this.log = deps.log ?? (() => {});
    this.link = this.read<VoiceLink | null>("link.json", null);
    this.settings = {
      ...DEFAULT_SETTINGS,
      ...this.read<Partial<VoiceSettings>>("settings.json", {}),
    };
    this.history = this.read<VoiceEntry[]>("history.json", []);
    this.status = this.lastKnownStatus();
    this.seq = this.history.reduce((m, e) => Math.max(m, e.id), 0);
  }

  // ---- out: answers from the viewer's event stream ------------------------------------------------------------
  /** Wire to SSEBroadcaster.subscribe. Ignores everything but hooks of the linked session. */
  onViewerEvent = (name: string, data: unknown): void => {
    if (name !== "claude_code.hook" || !this.link) return;
    const e = data as HookEventShape;
    if (e.sessionId !== this.link.sessionId || !e.hookName) return;
    const next = HOOK_STATUS[e.hookName];
    if (next && next !== this.status) {
      this.status = next;
      this.broadcast("status", this.linkView());
    }
    if (e.hookName === "StopFailure") {
      // Nobody is looking at the screen: a turn that died must be heard, or the wait never ends.
      const why = e.payload?.last_assistant_message;
      this.announce(
        `Claude's turn stopped on an error. ${typeof why === "string" ? why.slice(0, 160) : ""} Say carry on to try again.`,
      );
    }
    if (e.hookName === "Stop") {
      const text = e.payload?.last_assistant_message;
      if (typeof text === "string" && text.trim()) this.announce(text.trim());
      else this.log("voice: Stop without last_assistant_message; nothing to say");
    }
  };

  /** Record an answer for the linked session and push it to the pages. Audio is made on first request. */
  announce(text: string): VoiceEntry | null {
    if (!this.link) return null;
    const speech = speakable(text, this.maxSpeech);
    const entry = this.record({
      kind: "answer",
      sessionId: this.link.sessionId,
      text,
      speech,
      audio: this.canSpeak(),
      parts: speechParts(speech),
    });
    this.broadcast("answer", { ...entry, primary: this.primary() });
    if (entry.audio && this.clients.size) {
      void this.audio(entry.id); // start before the page asks
      void this.audio(entry.id, 1);
    }
    this.log(`voice: answer #${entry.id} (${text.length} chars) -> ${this.clients.size} page(s)`);
    return entry;
  }

  /** One part of an answer's mp3: from disk, or synthesized once (concurrent requests share one call). */
  audio(id: number, part = 0): Promise<Uint8Array | null> {
    const entry = this.history.find((h) => h.id === id && h.kind === "answer");
    const text = entry && (entry.parts ?? [entry.speech ?? entry.text])[part];
    if (!text) return Promise.resolve(null);
    const name = part ? `${id}-${part}.mp3` : `${id}.mp3`;
    return this.clip(path.join(this.audioDir, name), text, () =>
      this.history.some((h) => h.id === id),
    );
  }

  /** One of PHRASES in the answer voice, made once per voice profile. */
  phrase(name: string): Promise<Uint8Array | null> {
    if (!Object.hasOwn(PHRASES, name)) return Promise.resolve(null);
    const text = PHRASES[name as PhraseName];
    const key = createHash("sha256")
      .update(JSON.stringify([this.deps.profile, this.deps.synth?.name, text]))
      .digest("hex")
      .slice(0, 12);
    return this.clip(path.join(this.dir, `phrase-${name}-${key}.mp3`), text);
  }

  private clip(file: string, text: string, keep = () => true): Promise<Uint8Array | null> {
    // cleanWav: clips cached before wav.ts carry Gemini's metadata as noise at the end; mp3s pass through.
    if (existsSync(file)) return Promise.resolve(cleanWav(new Uint8Array(readFileSync(file))));
    const synth = this.deps.synth;
    if (!synth || !this.canSpeak()) return Promise.resolve(null);
    let p = this.clips.get(file);
    if (!p) {
      p = synth.synth(text, this.deps.profile).then((r) => {
        this.clips.delete(file);
        if (!r.ok) {
          this.log(`voice: synthesis failed for ${path.basename(file)}: ${r.reason}`);
          return null;
        }
        if (keep()) writeFileSync(file, r.audio);
        return r.audio;
      });
      this.clips.set(file, p);
    }
    return p;
  }

  transcribe(audio: Blob, ext: string) {
    if (!this.deps.recognizer || !this.canHear())
      return Promise.resolve({
        ok: false as const,
        reason: this.deps.recognizer
          ? "no OpenAI key on the host, so it can't write replies down (add one in Settings)"
          : "no speech-to-text configured on the host",
        transient: false,
      });
    return this.deps.recognizer.transcribe(audio, ext);
  }

  // ---- host speech: the key ----------------------------------------------------------------------------------
  speechView(): SpeechView {
    return {
      tts: this.canSpeak(),
      stt: this.canHear(),
      key: this.deps.speechKey?.status() ?? null,
    };
  }

  async saveKey(
    key: string,
  ): Promise<{ ok: true; speech: SpeechView } | { ok: false; reason: string }> {
    const store = this.deps.speechKey;
    if (!store) return { ok: false, reason: "This viewer has no key store." };
    const r = await store.save(key);
    if (!r.ok) return r;
    this.log(`voice: OpenAI key saved (…${r.status.hint})`);
    return this.speechChanged();
  }

  clearKey(): { ok: true; speech: SpeechView } | { ok: false; reason: string } {
    const store = this.deps.speechKey;
    if (!store) return { ok: false, reason: "This viewer has no key store." };
    const r = store.clear();
    if (!r.ok) return r;
    this.log("voice: OpenAI key removed");
    return this.speechChanged();
  }

  private speechChanged() {
    const speech = this.speechView();
    this.broadcast("speech", speech);
    return { ok: true as const, speech };
  }

  private keyHeld(): boolean {
    return this.deps.speechKey ? this.deps.speechKey.status().configured : true;
  }

  private canSpeak(): boolean {
    const synth = this.deps.synth;
    return !!synth && (synth.ready?.() ?? true);
  }

  private canHear(): boolean {
    return !!this.deps.recognizer && this.keyHeld();
  }

  // ---- in: replies through the input port --------------------------------------------------------------------
  /** Idempotent by replyId: a phone that lost the answer to its first try asks again and gets the same outcome. */
  takeReply(raw: string, replyId: string): Promise<ReplyResult> {
    if (this.history.some((h) => h.replyId === replyId))
      return Promise.resolve({ ok: true, duplicate: true });
    let p = this.sending.get(replyId);
    if (!p) {
      p = this.sendReply(raw, replyId).finally(() => this.sending.delete(replyId));
      this.sending.set(replyId, p);
    }
    return p;
  }

  private async sendReply(raw: string, replyId: string): Promise<ReplyResult> {
    const link = this.link;
    if (!link)
      return {
        ok: false,
        reason: "No session is linked. Pick one in Settings.",
        say: "unlinked",
        retry: true,
      };
    // biome-ignore lint/suspicious/noControlCharactersInRegex: removing control characters is the point
    const clean = raw
      .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!clean) return { ok: false, reason: "Nothing to send.", say: "unclear", retry: false };
    const text = (this.prefix + clean).slice(0, MAX_REPLY);
    const r = await this.deps.input.deliver(
      { sessionId: link.sessionId, cwd: link.cwd ?? undefined },
      text,
      true,
    );
    if (!r.ok) {
      this.log(`voice: reply refused (${r.adapter} ${r.status}): ${r.error}`);
      // Found but not ready, or not found: nothing was typed. Anything else may have arrived, so never again by itself.
      const say = r.status === 423 ? "blocked" : r.status === 404 ? "gone" : "unsure";
      return { ok: false, reason: r.error, status: r.status, say, retry: say !== "unsure" };
    }
    const entry = this.record({ kind: "reply", sessionId: link.sessionId, text: clean, replyId });
    this.broadcast("reply", entry);
    this.log(`voice: reply typed in (${clean.length} chars${r.working ? ", queued" : ""})`);
    return { ok: true, entry, adapter: r.adapter, working: r.working };
  }

  // ---- the link ------------------------------------------------------------------------------------------------
  /** Sessions the viewer knows, newest first: the only targets a page can pick. */
  sessionChoices(limit = 25) {
    return (this.deps.sessions?.sessions(limit) ?? []).map((s) => ({
      sessionId: s.sessionId,
      cwd: s.cwd,
      label: labelFor(s.sessionId, s.cwd),
      lastSeen: s.lastSeen,
      linked: s.sessionId === this.link?.sessionId,
    }));
  }

  setLink(sessionId: string): { ok: true; link: VoiceLink } | { ok: false; reason: string } {
    const known = this.deps.sessions?.session(sessionId);
    if (!known) return { ok: false, reason: "The dashboard doesn't know that session." };
    this.link = {
      sessionId,
      cwd: known.cwd,
      label: labelFor(sessionId, known.cwd),
      linkedAt: Date.now(),
    };
    this.status = this.lastKnownStatus();
    this.write("link.json", this.link);
    this.broadcast("link", this.linkView());
    this.broadcast("history", this.linkHistory());
    this.log(`voice: linked to ${this.link.label}`);
    return { ok: true, link: this.link };
  }

  /** Before the next hook arrives (a restart, a new link): what the session's last recorded one said. */
  private lastKnownStatus(): LinkStatus {
    if (!this.link) return "unknown";
    const hook = this.deps.sessions?.session(this.link.sessionId)?.lastHook;
    return (hook && HOOK_STATUS[hook]) || "unknown";
  }

  linkView() {
    return { link: this.link, status: this.link ? this.status : "unknown" };
  }

  // ---- settings ------------------------------------------------------------------------------------------------
  getSettings(): VoiceSettings {
    return this.settings;
  }

  updateSettings(
    body: Record<string, unknown>,
  ): { ok: true; settings: VoiceSettings } | { ok: false; reason: string } {
    const next: Record<string, number | boolean> = { ...this.settings };
    for (const k of SETTING_KEYS) {
      if (!(k in body)) continue;
      if (typeof DEFAULT_SETTINGS[k] === "boolean") next[k] = Boolean(body[k]);
      else {
        const n = Number(body[k]);
        if (!Number.isFinite(n) || n < 0)
          return { ok: false, reason: `${k} must be a number of zero or more` };
        next[k] = n;
      }
    }
    this.settings = next as unknown as VoiceSettings;
    this.write("settings.json", this.settings);
    this.broadcast("settings", this.settings);
    return { ok: true, settings: this.settings };
  }

  // ---- pages (one active at a time) ------------------------------------------------------------------------------
  /** An SSE stream for one page. The page that last pressed Start plays and listens; the others show text. */
  connect(clientId?: string): {
    id: string;
    stream: ReadableStream<Uint8Array>;
    close: () => void;
  } {
    const id = clientId || randomBytes(6).toString("hex");
    const enc = new TextEncoder();
    let timer: ReturnType<typeof setInterval> | undefined;
    let client: Client | undefined;
    const close = () => {
      if (timer) clearInterval(timer);
      // A phone that dropped off reconnects under the same id long before its dead stream is noticed; that late close
      // must not take the new stream with it.
      if (this.clients.get(id) !== client) return;
      this.clients.delete(id);
      this.announcePrimary();
    };
    const stream = new ReadableStream<Uint8Array>({
      start: (ctrl) => {
        const send = (event: string, data: unknown) => {
          try {
            ctrl.enqueue(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
          } catch {
            // closed
          }
        };
        client = { id, since: Date.now(), send };
        this.clients.set(id, client);
        send("hello", {
          client: id,
          settings: this.settings,
          history: this.linkHistory(),
          speech: this.speechView(),
          ...this.linkView(),
          now: Date.now(),
        });
        this.announcePrimary();
        timer = setInterval(() => send("ping", Date.now()), 15_000);
      },
      cancel: close,
    });
    return { id, stream, close };
  }

  claim(clientId: string): string {
    if (this.clients.has(clientId)) {
      this.claimed = clientId;
      this.announcePrimary();
    }
    return this.primary();
  }

  /** Ask every open page to reload (after the page changed). Started pages start again on their own. */
  reloadPages(): number {
    this.broadcast("reload", {});
    return this.clients.size;
  }

  get pageCount(): number {
    return this.clients.size;
  }

  private primary(): string {
    if (this.clients.has(this.claimed)) return this.claimed;
    return [...this.clients.values()].sort((a, b) => b.since - a.since)[0]?.id ?? "";
  }

  private announcePrimary() {
    this.broadcast("primary", { primary: this.primary() });
  }

  private broadcast(event: string, data: unknown) {
    for (const c of this.clients.values()) c.send(event, data);
  }

  // ---- history + files -------------------------------------------------------------------------------------------
  private linkHistory(): VoiceEntry[] {
    return this.link ? this.history.filter((h) => h.sessionId === this.link?.sessionId) : [];
  }

  private record(e: Omit<VoiceEntry, "id" | "ts">): VoiceEntry {
    const entry: VoiceEntry = { id: ++this.seq, ts: Date.now(), ...e };
    this.history = [...this.history, entry].slice(-KEEP);
    this.write("history.json", this.history);
    const keep = new Set(this.history.filter((h) => h.kind === "answer").map((h) => h.id));
    for (const f of readdirSync(this.audioDir))
      if (!keep.has(Number.parseInt(f, 10))) rmSync(path.join(this.audioDir, f), { force: true });
    return entry;
  }

  private read<T>(file: string, fallback: T): T {
    try {
      return JSON.parse(readFileSync(path.join(this.dir, file), "utf8")) as T;
    } catch {
      return fallback;
    }
  }

  private write(file: string, data: unknown) {
    writeFileSync(path.join(this.dir, file), `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  }
}
