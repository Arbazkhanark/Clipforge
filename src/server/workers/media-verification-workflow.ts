import { randomUUID } from "node:crypto";
import type { Environment } from "../environment.ts";
import type { RequestContext } from "../context.ts";
import { runNextMediaVerificationJob } from "../media-verification.ts";
import { getRuntime, type Runtime } from "../runtime.ts";
import { readMediaStorageConfiguration } from "../storage/storage-config.ts";
import { assertWorkerDatabaseIdentity, parseSafeDatabaseTarget } from "./database-identity-guard.ts";

export type MediaVerificationWorkflowResult = "idle" | "verified" | "failed" | "incomplete";

interface WorkflowDependencies {
  env: Environment;
  assertDatabaseIdentity: () => void;
  getRuntime: () => Runtime;
  runJob: (ctx: RequestContext, workerId: string, jobId: string) => Promise<MediaVerificationWorkflowResult>;
  newWorkerId: () => string;
}

const PROCESSING_JOB_ID = /^[A-Za-z0-9_-]{1,128}$/;
const STAGING_VERIFICATION_DATABASE_ROLE = "clipforge_staging_worker";

function assertStagingConfiguration(env: Environment): void {
  if (env["CLIPFORGE_MEDIA_VERIFICATION_WORKFLOW_ENABLED"] !== "true" ||
      env["NODE_ENV"] !== "production" || env["CLIPFORGE_DEPLOYMENT_ENV"] !== "staging" ||
      !env["DATABASE_URL"]?.trim()) {
    throw new Error("Media verification workflow is not enabled for this staging runtime.");
  }

  const storage = readMediaStorageConfiguration(env);
  const roleArn = env["AWS_ROLE_ARN"]?.trim();
  const oidcConfigured = env["CLIPFORGE_AWS_CREDENTIAL_MODE"] === "render_oidc" &&
    Boolean(roleArn) && roleArn === env["CLIPFORGE_EXPECTED_AWS_ROLE_ARN"]?.trim() &&
    Boolean(env["AWS_WEB_IDENTITY_TOKEN_FILE"]?.trim());
  const staticCredentialsPresent = Boolean(storage.ok && storage.provider === "s3" && storage.credentials) ||
    Boolean(env["AWS_ACCESS_KEY_ID"] || env["AWS_SECRET_ACCESS_KEY"] || env["AWS_SESSION_TOKEN"] || env["AWS_PROFILE"] ||
      env["AWS_SHARED_CREDENTIALS_FILE"] || env["AWS_CONTAINER_CREDENTIALS_FULL_URI"] || env["AWS_CONTAINER_CREDENTIALS_RELATIVE_URI"]);
  if (!storage.ok || storage.provider !== "s3" || storage.environment !== "staging" || !oidcConfigured || staticCredentialsPresent) {
    throw new Error("Staging private storage requires the approved refreshable Render OIDC credential path.");
  }
}

/** Run only the explicitly requested verification job; the repository claim still owns lease/fencing. */
export async function runMediaVerificationWorkflow(
  processingJobId: string,
  overrides: Partial<WorkflowDependencies> = {},
): Promise<MediaVerificationWorkflowResult> {
  if (typeof processingJobId !== "string" || !PROCESSING_JOB_ID.test(processingJobId)) {
    throw new Error("A valid processing job ID is required.");
  }

  const env = overrides.env ?? process.env;
  assertStagingConfiguration(env);
  const assertIdentity = overrides.assertDatabaseIdentity ?? (() => assertWorkerDatabaseIdentity(env));
  assertIdentity();
  const databaseTarget = parseSafeDatabaseTarget(env["DATABASE_URL"]);
  const workflowHost = env["CLIPFORGE_MEDIA_VERIFICATION_EXPECTED_DATABASE_HOST"]?.trim().toLowerCase();
  const workflowDatabase = env["CLIPFORGE_MEDIA_VERIFICATION_EXPECTED_DATABASE_NAME"]?.trim();
  const workflowPort = env["CLIPFORGE_MEDIA_VERIFICATION_EXPECTED_DATABASE_PORT"]?.trim();
  if (!workflowHost || !workflowDatabase || !workflowPort || !/^[1-9][0-9]{0,4}$/.test(workflowPort) ||
      databaseTarget.host !== workflowHost || databaseTarget.database !== workflowDatabase || databaseTarget.port !== Number(workflowPort) ||
      workflowHost !== env["CLIPFORGE_EXPECTED_DATABASE_HOST"]?.trim().toLowerCase() ||
      workflowDatabase !== env["CLIPFORGE_EXPECTED_DATABASE_NAME"]?.trim() ||
      workflowPort !== env["CLIPFORGE_EXPECTED_DATABASE_PORT"]?.trim() ||
      databaseTarget.username !== STAGING_VERIFICATION_DATABASE_ROLE) {
    throw new Error("Staging media verification database identity is not approved.");
  }

  let runtime: Runtime | undefined;
  let failed = false;
  try {
    runtime = (overrides.getRuntime ?? (() => getRuntime(env)))();
    if (runtime.mode !== "database") throw new Error("Media verification workflow requires database runtime.");

    const media = await runtime.media?.();
    if (!media || media.unavailable || media.storage.kind !== "s3" ||
        media.destination?.provider !== "s3" || media.destination.environment !== "staging" || !media.probe) {
      throw new Error("Staging private S3 storage and ffprobe are required.");
    }

    const context: RequestContext = {
      userId: null,
      now: runtime.now(),
      repo: runtime.repo,
      newId: runtime.newId,
      config: { coverSupport: "unknown" },
      media,
    };
    return await (overrides.runJob ?? runNextMediaVerificationJob)(
      context,
      (overrides.newWorkerId ?? (() => `media-verification-workflow-${randomUUID()}`))(),
      processingJobId,
    );
  } catch {
    failed = true;
    throw new Error("Media verification workflow failed; inspect the persisted job status.");
  } finally {
    try {
      await runtime?.dispose?.();
    } catch {
      if (!failed) throw new Error("Media verification workflow runtime could not be disposed.");
    }
  }
}
