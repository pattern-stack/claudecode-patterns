import { describe, expect, test } from "bun:test";
import { speakable, speechParts } from "../speakable.js";

describe("speakable", () => {
  test("drops markup, code and link targets", () => {
    const md =
      "## Done\n\n- **Fixed** the `parser`\n- See [the PR](https://github.com/x/y/pull/1)\n\n```ts\nconst a = 1;\n```\nMore at https://example.com.";
    expect(speakable(md)).toBe(
      "Done\nFixed the parser\nSee the PR\n(code on screen)\nMore at a link",
    );
  });

  test("tables are left for the screen", () => {
    expect(speakable("Results:\n| a | b |\n|---|---|\n| 1 | 2 |\nThat's it.")).toBe(
      "Results:\nThat's it.",
    );
  });

  test("long answers stop at a sentence end and say the rest is on screen", () => {
    const s = speakable("One sentence here. ".repeat(100), 200);
    expect(s.length).toBeLessThan(240);
    expect(s.endsWith("here. The rest is on screen.")).toBe(true);
  });
});

describe("speechParts", () => {
  test("cuts at sentence ends and loses nothing", () => {
    const s = Array.from({ length: 40 }, (_, i) => `Sentence number ${i} says a little more.`).join(" ");
    const parts = speechParts(s, 200);
    expect(parts.length).toBeGreaterThan(5);
    expect(parts.every((p) => p.length <= 200)).toBe(true);
    expect(parts.join(" ")).toBe(s);
  });
  test("a short answer is one part; nothing is none", () => {
    expect(speechParts("Done. Shall I push?")).toEqual(["Done. Shall I push?"]);
    expect(speechParts("")).toEqual([]);
  });
});
