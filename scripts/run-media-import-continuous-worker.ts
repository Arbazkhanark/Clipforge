import { randomUUID } from "node:crypto";
import { getRuntime } from "../src/server/runtime.ts";
import { runNextMediaImportJob } from "../src/server/media-import/import-worker.ts";
import { assertWorkerDatabaseIdentity } from "../src/server/workers/database-identity-guard.ts";
import { runContinuousWorker } from "../src/server/workers/continuous-worker.ts";

assertWorkerDatabaseIdentity();
const runtime = getRuntime();
let media: Awaited<ReturnType<NonNullable<typeof runtime.media>>>;
try {
  if (runtime.mode !== "database") throw new Error("The media import worker requires database mode.");
  media = await runtime.media?.();
  if (!media || media.unavailable || media.storage.kind === "memory") throw new Error("Persistent private media storage is required.");
} catch (error) {
  try { await runtime.dispose?.(); } catch { /* Preserve the startup failure. */ }
  throw error;
}

const workerId = `media-import-${randomUUID()}`;
process.stdout.write("Media import worker started.\n");
await runContinuousWorker({
  runOnce: () => runNextMediaImportJob({ repo: runtime.repo, storage: media.storage, workerId, now: runtime.now }),
  idleDelayMs: (result) => result === "idle" ? 2_000 : 0,
  dispose: () => runtime.dispose?.() ?? Promise.resolve(),
  onShutdownTimeout: () => process.stderr.write("Media import worker shutdown timed out; its lease will expire for safe recovery.\n"),
});
process.stdout.write("Media import worker stopped.\n");
