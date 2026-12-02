/**
 * 16-bit mono PCM in and out of WAV. Gemini's speech sometimes comes as bare PCM and sometimes as a whole WAV file
 * whose last chunk is C2PA provenance metadata (about 7.6 KB). Wrapping that file in a second header made the player
 * read the inner header and the metadata as samples: a click at the start and ~160 ms of full-scale noise at the end
 * of every clip. Only the `data` chunk's samples are audio; everything else is dropped.
 */

const tag = (b: Uint8Array, at: number) =>
  Buffer.from(b.buffer, b.byteOffset + at, 4).toString("latin1");
const u32 = (b: Uint8Array, at: number) => new DataView(b.buffer, b.byteOffset).getUint32(at, true);

export const isWav = (b: Uint8Array) =>
  b.length >= 12 && tag(b, 0) === "RIFF" && tag(b, 8) === "WAVE";

/**
 * The samples and their rate. Bare PCM is taken as is at `rate`. A WAV gives its `data` chunk and its `fmt ` rate,
 * unwrapping any WAV that sits inside that data chunk (the clips cached before this fix are wrapped twice).
 */
export function pcmOf(b: Uint8Array, rate = 24_000): { pcm: Uint8Array; rate: number } {
  if (!isWav(b)) return { pcm: b, rate };
  let at = 12;
  let found = rate;
  while (at + 8 <= b.length) {
    const id = tag(b, at);
    const size = u32(b, at + 4);
    const body = at + 8;
    if (id === "fmt " && size >= 16) found = u32(b, body + 4);
    if (id === "data") {
      const data = b.subarray(body, Math.min(body + size, b.length));
      return isWav(data) ? pcmOf(data, found) : { pcm: data, rate: found };
    }
    at = body + size + (size & 1);
  }
  return { pcm: new Uint8Array(0), rate: found };
}

export function wav(pcm: Uint8Array, rate = 24_000): Uint8Array {
  const even = pcm.subarray(0, pcm.length & ~1); // whole 16-bit samples only
  const h = Buffer.alloc(44);
  h.write("RIFF", 0);
  h.writeUInt32LE(36 + even.length, 4);
  h.write("WAVEfmt ", 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); // PCM
  h.writeUInt16LE(1, 22); // mono
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36);
  h.writeUInt32LE(even.length, 40);
  return new Uint8Array(Buffer.concat([h, even]));
}

/** A clean single-header WAV from bare PCM or any WAV, or `b` unchanged when it is neither (an mp3). */
export function cleanWav(b: Uint8Array): Uint8Array {
  if (!isWav(b)) return b;
  const { pcm, rate } = pcmOf(b);
  return wav(pcm, rate);
}
