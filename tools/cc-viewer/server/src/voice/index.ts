/**
 * Composition: the voice module from the environment.
 *
 *   CC_VIEWER_VOICE=0        turn the voice page off
 *   OPENAI_API_KEY / CC_VOICE_KEY_FILE (default ~/.config/cc-voice/key)   read on every use; the page's Settings
 *                            can save or remove the file. OpenAI writes replies down and is the fallback voice
 *   CC_VOICE_TTS (gemini,openai: who speaks, in order) · CC_VOICE_GEMINI_KEY_FILE (~/.config/gemini/key)
 *   CC_VOICE_GEMINI_MODEL (gemini-3.8-flash-tts) · CC_VOICE_GEMINI_VOICE (Kore)
 *   Without any key the page uses browser speech
 *   CC_VOICE_TTS_MODEL (gpt-4o-mini-tts-2025-03-20) · CC_VOICE_VOICE (marin) · CC_VOICE_INSTRUCTIONS
 *   CC_VOICE_STT_MODEL (gpt-4o-mini-transcribe, then whisper-1) · CC_VOICE_LANGUAGE (en)
 *   CC_VOICE_PREFIX ("[voice] ", never empty) · CC_VOICE_MAX_CHARS (4000, how much of an answer is said aloud)
 */

import type { SessionInput } from "../input/index.js";
import { geminiKey, geminiSynthesizer } from "./gemini-speech.js";
import { openAiKeyStore, openAiRecognizer, openAiSynthesizer } from "./openai-speech.js";
import { type SpeechKeyStore, type SpeechSynthesizer, firstToSpeak } from "./speech.js";
import { type SessionDirectory, VoiceService } from "./voice-service.js";

export { PHRASES, VoiceService } from "./voice-service.js";

/**
 * Speech-out adapters by name; `CC_VOICE_TTS` orders them. Gemini is there when its key is; OpenAI always is, and
 * counts as ready while the key store holds a key, so a key saved from the page takes effect without a restart.
 */
const SYNTHS: Record<
  string,
  (env: NodeJS.ProcessEnv, openAiKey: SpeechKeyStore) => SpeechSynthesizer | undefined
> = {
  gemini: (env) => {
    const key = geminiKey(env);
    return key
      ? geminiSynthesizer(key, {
          model: env.CC_VOICE_GEMINI_MODEL,
          voice: env.CC_VOICE_GEMINI_VOICE,
        })
      : undefined;
  },
  openai: (_env, openAiKey) => openAiSynthesizer(openAiKey.current),
};

export function voiceFromEnv(opts: {
  stateDir: string;
  input: SessionInput;
  sessions?: SessionDirectory;
  env?: NodeJS.ProcessEnv;
  log?: (...a: unknown[]) => void;
}): VoiceService | undefined {
  const env = opts.env ?? process.env;
  if (env.CC_VIEWER_VOICE === "0") return undefined;
  const speechKey = openAiKeyStore(env);
  const order = (env.CC_VOICE_TTS ?? "gemini,openai").split(",").map((s) => s.trim());
  const maxChars = Number.parseInt(env.CC_VOICE_MAX_CHARS ?? "", 10);
  return new VoiceService({
    stateDir: opts.stateDir,
    input: opts.input,
    sessions: opts.sessions,
    speechKey,
    synth: firstToSpeak(
      order
        .map((name) => {
          const make = SYNTHS[name];
          if (!make)
            throw new Error(
              `CC_VOICE_TTS: unknown voice service "${name}" (known: ${Object.keys(SYNTHS).join(", ")})`,
            );
          return make(env, speechKey);
        })
        .filter((s) => s !== undefined),
    ),
    recognizer: openAiRecognizer(speechKey.current, {
      model: env.CC_VOICE_STT_MODEL,
      language: env.CC_VOICE_LANGUAGE,
    }),
    profile: {
      // Pinned: the bare gpt-4o-mini-tts alias resolves to a newer snapshot that sounds different.
      model: env.CC_VOICE_TTS_MODEL ?? "gpt-4o-mini-tts-2025-03-20",
      voice: env.CC_VOICE_VOICE ?? "marin",
      instructions:
        env.CC_VOICE_INSTRUCTIONS ??
        "Warm, clear, conversational; a colleague giving a spoken update. Natural pace.",
    },
    replyPrefix: env.CC_VOICE_PREFIX,
    maxSpeechChars: Number.isFinite(maxChars) && maxChars > 0 ? maxChars : undefined,
    log: opts.log,
  });
}
