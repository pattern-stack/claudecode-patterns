import { expect, test } from "bun:test";
import { openAiRecognizer } from "../openai-speech.js";

const run = async (reply: () => Promise<Response>) => {
  let calls = 0;
  const r = await openAiRecognizer("k", {}, (async () => {
    calls++;
    return reply();
  }) as unknown as typeof fetch).transcribe(new Blob(["x"]), "webm");
  return { r, calls };
};

test("no network is transient and doesn't wait for a second model", async () => {
  const { r, calls } = await run(() => Promise.reject(new Error("ENOTFOUND")));
  expect(r).toMatchObject({ ok: false, transient: true });
  expect(calls).toBe(1);
});

test("a recording it refuses is not transient; a busy service is", async () => {
  expect((await run(async () => new Response("bad", { status: 400 }))).r).toMatchObject({ transient: false });
  expect((await run(async () => new Response("busy", { status: 503 }))).r).toMatchObject({ transient: true });
});
