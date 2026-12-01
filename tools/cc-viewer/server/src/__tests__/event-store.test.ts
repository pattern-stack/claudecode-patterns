import { expect, test } from "bun:test";
import { EventStore } from "../event-store.js";

const hook = (sessionId: string, hookName: string, at: string, cwd?: string) => ({
  type: "claude_code.hook" as const,
  traceId: sessionId,
  runId: sessionId,
  spanId: "s",
  timestamp: new Date(at),
  hookName,
  sessionId,
  cwd,
  payload: {},
});

function store() {
  const s = new EventStore({ path: ":memory:" });
  const add = (...a: Parameters<typeof hook>) => s.append(hook(...a) as never);
  add("b", "SessionStart", "2026-12-01T10:00:00Z", "/repo");
  add("a", "SessionStart", "2026-12-01T11:00:00Z", "/a");
  add("b", "Stop", "2026-12-01T12:00:00Z", "/repo/z/deep");
  add("c", "Stop", "2026-12-01T09:00:00Z");
  s.append({ type: "other", timestamp: new Date("2026-12-01T13:00:00Z") } as never);
  return s;
}

test("sessions: newest first, the folder each started in, its span and its count", () => {
  expect(store().sessions(2)).toEqual([
    { sessionId: "b", cwd: "/repo", firstSeen: "2026-12-01T10:00:00.000Z", lastSeen: "2026-12-01T12:00:00.000Z", eventCount: 2 },
    { sessionId: "a", cwd: "/a", firstSeen: "2026-12-01T11:00:00.000Z", lastSeen: "2026-12-01T11:00:00.000Z", eventCount: 1 },
  ]);
  expect(store().sessions().map((s) => s.sessionId)).toEqual(["b", "a", "c"]);
  expect(new EventStore({ path: ":memory:" }).sessions()).toEqual([]);
});

test("session: one by id, with its last hook", () => {
  expect(store().session("b")).toEqual({ sessionId: "b", cwd: "/repo", lastSeen: "2026-12-01T12:00:00.000Z", lastHook: "Stop" });
  expect(store().session("nope")).toBeNull();
});
