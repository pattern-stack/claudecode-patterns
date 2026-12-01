/**
 * Ports for the voice module: text to speech and speech to text.
 * Adapters: gemini-speech.ts (out), openai-speech.ts (out and in). Speech out tries them in order (firstToSpeak). Without a key both are absent and the voice page falls back to the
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
  return {
    name: all.map((s) => s.name).join(", then "),
    async synth(text, profile) {
      const misses: string[] = [];
      for (const s of all) {
        const r = await s.synth(text, profile);
        if (r.ok) return r;
        misses.push(r.reason);
      }
      return { ok: false, reason: misses.join(" | ") };
    },
  };
}
