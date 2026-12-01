import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import { runConsolidatedWorker, type WorkerSignals } from "../src/server/workers/consolidated-worker.ts";

test("a long render does not block the other durable queue lanes and drains before disposal", async () => {
  const emitter = new EventEmitter();
  let finishRender!: (result: "processed") => void;
  const calls = new Map<string, number>();
  let disposed = false;
  const lane = (name: string) => ({
    name,
    runOnce: async () => { calls.set(name, (calls.get(name) ?? 0) + 1); return "idle"; },
    isIdle: (result: unknown) => result === "idle",
  });
  const loop = runConsolidatedWorker({
    signals: emitter as unknown as WorkerSignals,
    idleDelayMs: 5,
    shutdownTimeoutMs: 1_000,
    lanes: [
      lane("media-import"),
      lane("media-verification"),
      lane("media-replacement"),
      lane("media-cleanup"),
      { name: "render", runOnce: () => new Promise((resolve) => { finishRender = resolve; }), isIdle: (result) => result === "idle", background: true },
    ],
    dispose: async () => { disposed = true; },
  });

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(typeof finishRender, "function", "render starts through its independent claim lane");
  for (const name of ["media-import", "media-verification", "media-replacement", "media-cleanup"]) {
    assert.ok((calls.get(name) ?? 0) > 0, `${name} remains pollable while rendering is active`);
  }
  emitter.emit("SIGTERM");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(disposed, false, "runtime remains alive while FFmpeg work is draining");
  finishRender("processed");
  await loop;
  assert.equal(disposed, true);
}
);

test("the scheduler never starts a second render while the first render is in flight", async () => {
  const emitter = new EventEmitter();
  let finishRender!: (result: "processed") => void;
  let renders = 0;
  let imports = 0;
  const loop = runConsolidatedWorker({
    signals: emitter as unknown as WorkerSignals,
    idleDelayMs: 1,
    shutdownTimeoutMs: 1_000,
    lanes: [
      { name: "media-import", runOnce: async () => { imports += 1; return "worked"; }, isIdle: (result) => result === "idle" },
      { name: "render", runOnce: () => { renders += 1; return new Promise((resolve) => { finishRender = resolve; }); }, isIdle: (result) => result === "idle", background: true },
    ],
  });

  while (imports < 5) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(renders, 1);
  emitter.emit("SIGTERM");
  finishRender("processed");
  await loop;
  assert.equal(renders, 1);
}
);

test("lane failures are categorized without exposing error details and polling backs off", async () => {
  const emitter = new EventEmitter();
  const categories: string[] = [];
  let calls = 0;
  const loop = runConsolidatedWorker({
    signals: emitter as unknown as WorkerSignals,
    idleDelayMs: 10_000,
    lanes: [{
      name: "media-cleanup",
      runOnce: async () => {
        calls += 1;
        if (calls === 1) throw new Error("synthetic-sensitive-error");
        return "idle";
      },
      isIdle: (result) => result === "idle",
    }],
    onLaneError: (name) => categories.push(name),
  });
  while (calls < 1) await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(categories, ["media-cleanup"]);
  emitter.emit("SIGTERM");
  await loop;
  assert.equal(calls, 1, "a failed lane does not enter a hot retry loop");
});
