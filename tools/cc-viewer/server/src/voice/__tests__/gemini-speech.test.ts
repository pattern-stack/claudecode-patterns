import { expect, test } from "bun:test";
import { geminiSynthesizer } from "../gemini-speech.js";
import { type SpeechSynthesizer, firstToSpeak } from "../speech.js";

const profile = { model: "m", voice: "v", instructions: "i" };

test("Gemini's PCM comes back as a playable wav", async () => {
  const pcm = Buffer.alloc(480);
  const reply = { candidates: [{ content: { parts: [{ inlineData: { data: pcm.toString("base64") } }] } }] };
  const r = await geminiSynthesizer("k", {}, (async () => Response.json(reply)) as unknown as typeof fetch).synth("hi", profile);
  expect(r.ok && Buffer.from(r.audio.slice(0, 4)).toString()).toBe("RIFF");
  expect(r.ok && r.audio.length).toBe(44 + 480);
});

test("no audio in the answer is a failure, not silence", async () => {
  const r = await geminiSynthesizer("k", {}, (async () => Response.json({})) as unknown as typeof fetch).synth("hi", profile);
  expect(r.ok).toBe(false);
});

test("the next voice speaks when the first can't", async () => {
  const no: SpeechSynthesizer = { name: "no", synth: async () => ({ ok: false, reason: "down" }) };
  const yes: SpeechSynthesizer = { name: "yes", synth: async () => ({ ok: true, audio: new Uint8Array([7]) }) };
  expect(await firstToSpeak([no, yes])?.synth("hi", profile)).toEqual({ ok: true, audio: new Uint8Array([7]) });
  expect(firstToSpeak([])).toBeUndefined();
});
