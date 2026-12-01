/**
 * Gemini adapter for the speech-out port. Gemini answers with raw 24 kHz mono PCM; a WAV header makes it playable.
 * The text is sent as is: Gemini reads a style instruction in front of it out loud too often to be worth it.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { SpeechSynthesizer } from "./speech.js";

const API = "https://generativelanguage.googleapis.com/v1beta/models";

/** The key in the file named by `CC_VOICE_GEMINI_KEY_FILE`, else `~/.config/gemini/key`. "" when there is none. */
export function geminiKey(env: NodeJS.ProcessEnv = process.env): string {
  const file = env.CC_VOICE_GEMINI_KEY_FILE ?? path.join(homedir(), ".config", "gemini", "key");
  try {
    return existsSync(file) ? readFileSync(file, "utf8").trim() : "";
  } catch {
    return "";
  }
}

export function wav(pcm: Uint8Array, rate = 24_000): Uint8Array {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0);
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write("WAVEfmt ", 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); // PCM
  h.writeUInt16LE(1, 22); // mono
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36);
  h.writeUInt32LE(pcm.length, 40);
  return new Uint8Array(Buffer.concat([h, pcm]));
}

interface GeminiReply {
  candidates?: { content?: { parts?: { inlineData?: { data?: string } }[] } }[];
}

export function geminiSynthesizer(
  key: string,
  opts: { model?: string; voice?: string } = {},
  fetchImpl: typeof fetch = fetch,
): SpeechSynthesizer {
  const model = opts.model ?? "gemini-3.8-flash-tts";
  const voiceName = opts.voice ?? "Kore";
  return {
    name: `gemini ${model} ${voiceName}`,
    async synth(text) {
      try {
        const r = await fetchImpl(`${API}/${model}:generateContent`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": key },
          body: JSON.stringify({
            contents: [{ parts: [{ text }] }],
            generationConfig: {
              responseModalities: ["AUDIO"],
              speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName } } },
            },
          }),
          signal: AbortSignal.timeout(12_000),
        });
        if (!r.ok)
          return {
            ok: false,
            reason: `Gemini HTTP ${r.status}: ${(await r.text()).slice(0, 160)}`,
          };
        const parts = ((await r.json()) as GeminiReply).candidates?.[0]?.content?.parts ?? [];
        const pcm = Buffer.concat(
          parts.map((p) => Buffer.from(p.inlineData?.data ?? "", "base64")),
        );
        if (!pcm.length) return { ok: false, reason: "Gemini sent no audio" };
        return { ok: true, audio: wav(pcm) };
      } catch (e) {
        return { ok: false, reason: `Gemini: ${(e as Error).message}` };
      }
    },
  };
}
