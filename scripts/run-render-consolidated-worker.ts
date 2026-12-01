import { randomUUID } from "node:crypto";
import { getRuntime } from "../src/server/runtime.ts";
import { runNextMediaVerificationJob } from "../src/server/media-verification.ts";
import { runNextEditedMediaReplacement } from "../src/server/media-replacement-worker.ts";
import { runNextMediaCleanupJob } from "../src/server/media-deletion/cleanup-worker.ts";
import { runNextMediaImportJob } from "../src/server/media-import/import-worker.ts";
import { runNextPersistedRenderJob } from "../src/server/render/export-service.ts";
import { assertConsolidatedWorkerStagingDatabaseIdentity, assertWorkerDatabaseIdentity } from "../src/server/workers/database-identity-guard.ts";
import { runConsolidatedWorker } from "../src/server/workers/consolidated-worker.ts";

if (process.env["CLIPFORGE_RENDER_CONSOLIDATED_WORKER_ENABLED"] !== "true") {
  process.stdout.write("Consolidated Render worker disabled; explicit staging opt-in is required.\n");
  process.exit(0);
}

function assertStagingWorkerEnvironment(): void {
  const env = process.env;
  if (env["CLIPFORGE_DEPLOYMENT_ENV"] !== "staging" || env["NODE_ENV"] !== "production" || !env["DATABASE_URL"] ||
      env["CLIPFORGE_AWS_CREDENTIAL_MODE"] !== "render_oidc" || !env["AWS_ROLE_ARN"] ||
      env["AWS_ROLE_ARN"] !== env["CLIPFORGE_EXPECTED_AWS_ROLE_ARN"] || !env["AWS_WEB_IDENTITY_TOKEN_FILE"] ||
      env["AWS_ACCESS_KEY_ID"] || env["AWS_SECRET_ACCESS_KEY"] || env["AWS_SESSION_TOKEN"] || env["AWS_PROFILE"] ||
      env["AWS_SHARED_CREDENTIALS_FILE"] || env["AWS_CONTAINER_CREDENTIALS_FULL_URI"] || env["AWS_CONTAINER_CREDENTIALS_RELATIVE_URI"]) {
    throw new Error("The consolidated worker requires the explicitly approved staging database and refreshable AWS OIDC configuration.");
  }
}

assertStagingWorkerEnvironment();
assertConsolidatedWorkerStagingDatabaseIdentity();
assertWorkerDatabaseIdentity();

const runtime = getRuntime();
let runtimeDisposed = false;
const disposeRuntime = async () => {
  if (runtimeDisposed) return;
  runtimeDisposed = true;
  await runtime.dispose?.();
};

try {
  if (runtime.mode !== "database" || !runtime.media) {
    throw new Error("The consolidated worker requires the PostgreSQL runtime and private S3 storage.");
  }
  const media = await runtime.media();
  if (!media || media.unavailable || media.storage.kind !== "s3" || media.destination?.provider !== "s3" ||
      media.destination.environment !== "staging" || !media.probe) {
    throw new Error("The consolidated worker requires staging private S3 storage and ffprobe.");
  }

  const workerId = `render-consolidated-${randomUUID()}`;
  const context = {
    userId: null,
    now: runtime.now(),
    repo: runtime.repo,
    newId: runtime.newId,
    config: { coverSupport: "unknown" as const },
    media,
  };
  process.stdout.write("Consolidated Render worker started.\n");
  await runConsolidatedWorker({
    lanes: [
      { name: "media-import", runOnce: () => runNextMediaImportJob({ repo: runtime.repo, storage: media.storage, workerId, now: runtime.now }), isIdle: (result) => result === "idle" },
      { name: "media-verification", runOnce: () => runNextMediaVerificationJob({ ...context, now: runtime.now() }, workerId), isIdle: (result) => result === "idle" },
      { name: "media-replacement", runOnce: () => runNextEditedMediaReplacement({ ...context, now: runtime.now() }, workerId), isIdle: (result) => result === "idle" },
      { name: "media-cleanup", runOnce: () => runNextMediaCleanupJob({ repo: runtime.repo, storage: media.storage, workerId, now: runtime.now() }), isIdle: (result) => result === "idle" },
      { name: "render", runOnce: () => runNextPersistedRenderJob({ ...context, now: runtime.now() }, workerId), isIdle: (result) => result === "idle", background: true },
    ],
    idleDelayMs: 2_000,
    dispose: disposeRuntime,
    onLaneError: (laneName) => process.stderr.write(`Consolidated worker lane ${laneName} failed; durable job retry and lease recovery remain authoritative.\n`),
    onShutdownTimeout: () => process.stderr.write("Consolidated worker shutdown timed out; the in-flight render lease will expire for safe recovery.\n"),
  });
  process.stdout.write("Consolidated Render worker stopped.\n");
} catch (error) {
  try { await disposeRuntime(); } catch { /* Preserve the startup or worker failure. */ }
  throw error;
}
