import { expect, test } from "bun:test";
import { geminiSynthesizer } from "../gemini-speech.js";
import { cleanWav, pcmOf, wav } from "../wav.js";

const profile = { model: "m", voice: "v", instructions: "i" };

/** What Gemini sends now: a whole WAV whose last chunk is C2PA metadata (bytes that are not samples). */
function geminiWav(pcm: Uint8Array, rate = 24_000): Uint8Array {
  const base = wav(pcm, rate);
  const meta = Buffer.alloc(8 + 7656, 0xa5);
  meta.write("C2PA", 0);
  meta.writeUInt32LE(7656, 4);
  const all = Buffer.concat([base, meta]);
  all.writeUInt32LE(all.length - 8, 4);
  return new Uint8Array(all);
}
const speech = new Uint8Array(Buffer.alloc(4800, 1));

test("a Gemini WAV with a metadata chunk comes back as its samples only, under one header", async () => {
  const reply = {
    candidates: [
      {
        content: {
          parts: [{ inlineData: { data: Buffer.from(geminiWav(speech)).toString("base64") } }],
        },
      },
    ],
  };
  const r = await geminiSynthesizer("k", {}, (async () =>
    Response.json(reply)) as unknown as typeof fetch).synth("hi", profile);
  if (!r.ok) throw new Error(r.reason);
  expect(r.audio.length).toBe(44 + speech.length);
  expect(Buffer.from(r.audio.subarray(44)).equals(Buffer.from(speech))).toBe(true);
  expect(Buffer.from(r.audio).indexOf("C2PA")).toBe(-1);
});

test("a clip cached before the fix (Gemini's WAV inside a second header) is cleaned when read", () => {
  const old = wav(geminiWav(speech)); // what the old adapter wrote to disk
  const clean = cleanWav(old);
  expect(clean.length).toBe(44 + speech.length);
  expect(Buffer.from(clean.subarray(44)).equals(Buffer.from(speech))).toBe(true);
  expect(pcmOf(old).rate).toBe(24_000);
});

test("the sample rate is taken from the WAV, not assumed", () => {
  expect(pcmOf(geminiWav(speech, 16_000)).rate).toBe(16_000);
});

test("an mp3 passes through untouched, and a clean WAV stays the same", () => {
  const mp3 = new Uint8Array([0xff, 0xf3, 0x84, 0xc4, 1, 2, 3]);
  expect(cleanWav(mp3)).toBe(mp3);
  const w = wav(speech);
  expect(Buffer.from(cleanWav(w)).equals(Buffer.from(w))).toBe(true);
});
