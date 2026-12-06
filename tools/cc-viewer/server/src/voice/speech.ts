/**
 * Ports for the voice module: text to speech and speech to text.
 * Adapters: gemini-speech.ts (out), openai-speech.ts (out and in). Speech out tries them in order (firstToSpeak),
 * skipping any that isn't ready (no key). Without a key the voice page falls back to the
 * browser's own voice and speech recognition.
 */

/** How answers sound. One definition, used for every answer and the "Got it" clip. */
export interface VoiceProfile {
  readonly model: string;
  readonly voice: string;
  readonly instructions: string;
}

export interface SpeechSynthesizer {
  readonly name: string;
  /** False while it can't speak (its key is missing). Absent means always ready. Read on every use. */
  ready?(): boolean;
  /** A complete audio file (mp3 or wav), or an error message. */
  synth(
    text: string,
    profile: VoiceProfile,
  ): Promise<{ ok: true; audio: Uint8Array } | { ok: false; reason: string }>;
}

export interface SpeechRecognizer {
  readonly name: string;
  transcribe(
    audio: Blob,
    ext: string,
  ): Promise<
    | { ok: true; text: string; model: string }
    /** `transient`: no network, a timeout, a busy service. The same recording can be tried again. */
    | { ok: false; reason: string; transient: boolean }
  >;
}

/** Try synthesizers in order; the first that makes audio wins. */
export function firstToSpeak(all: readonly SpeechSynthesizer[]): SpeechSynthesizer | undefined {
  if (all.length <= 1) return all[0];
  const isReady = (s: SpeechSynthesizer) => s.ready?.() ?? true;
  return {
    name: all.map((s) => s.name).join(", then "),
    ready: () => all.some(isReady),
    async synth(text, profile) {
      const misses: string[] = [];
      for (const s of all) {
        if (!isReady(s)) continue;
        const r = await s.synth(text, profile);
        if (r.ok) return r;
        misses.push(r.reason);
      }
      return { ok: false, reason: misses.join(" | ") };
    },
  };
}

/** Where the speech key came from. The environment wins over the file and can't be changed from a page. */
export type SpeechKeySource = "env" | "file" | "none";

export interface SpeechKeyStatus {
  readonly configured: boolean;
  readonly source: SpeechKeySource;
  /** The key's last four characters, never more. */
  readonly hint: string | null;
  /** The file a saved key goes to. */
  readonly file: string;
  /** False when the environment sets the key: the page can't replace or remove it. */
  readonly editable: boolean;
}

export type SpeechKeyResult = { ok: true; status: SpeechKeyStatus } | { ok: false; reason: string };

/**
 * The speech provider's API key, read on every use: a key saved or removed takes effect on the next request, with
 * no restart. The adapters get `current` and nothing else.
 */
export interface SpeechKeyStore {
  current(): string;
  status(): SpeechKeyStatus;
  /** Checks the key with the provider, then writes it (0600). */
  save(key: string): Promise<SpeechKeyResult>;
  clear(): SpeechKeyResult;
}
