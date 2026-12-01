import assert from "node:assert/strict";
import test from "node:test";
import type { Environment } from "../src/server/environment.ts";
import type { MediaServices } from "../src/server/context.ts";
import type { Runtime } from "../src/server/runtime.ts";
import { runMediaVerificationWorkflow } from "../src/server/workers/media-verification-workflow.ts";

function stagingEnvironment(overrides: Environment = {}): Environment {
  return {
    NODE_ENV: "production",
    CLIPFORGE_DEPLOYMENT_ENV: "staging",
    CLIPFORGE_MEDIA_VERIFICATION_WORKFLOW_ENABLED: "true",
    DATABASE_URL: "postgresql://clipforge_staging_worker@staging-db.invalid:5432/clipforge_staging",
    CLIPFORGE_EXPECTED_DATABASE_HOST: "staging-db.invalid",
    CLIPFORGE_EXPECTED_DATABASE_NAME: "clipforge_staging",
    CLIPFORGE_EXPECTED_DATABASE_PORT: "5432",
    CLIPFORGE_MEDIA_VERIFICATION_EXPECTED_DATABASE_HOST: "staging-db.invalid",
    CLIPFORGE_MEDIA_VERIFICATION_EXPECTED_DATABASE_NAME: "clipforge_staging",
    CLIPFORGE_MEDIA_VERIFICATION_EXPECTED_DATABASE_PORT: "5432",
    CLIPFORGE_STORAGE_PROVIDER: "s3",
    CLIPFORGE_S3_STAGING_BUCKET: "clipforge-staging-media",
    CLIPFORGE_S3_REGION: "ap-southeast-2",
    CLIPFORGE_AWS_CREDENTIAL_MODE: "render_oidc",
    AWS_ROLE_ARN: "arn:aws:iam::000000000000:role/synthetic-staging-role",
    CLIPFORGE_EXPECTED_AWS_ROLE_ARN: "arn:aws:iam::000000000000:role/synthetic-staging-role",
    AWS_WEB_IDENTITY_TOKEN_FILE: "/run/render/oidc/synthetic-token",
    ...overrides,
  };
}

function runtime(options: { media?: MediaServices | null; mode?: Runtime["mode"]; dispose?: () => Promise<void>; repo?: Runtime["repo"] } = {}): Runtime {
  return {
    mode: options.mode ?? "database",
    repo: options.repo ?? {} as Runtime["repo"],
    currentUserId: async () => null,
    newId: () => "unused",
    now: () => new Date("2026-11-30T00:00:00.000Z"),
    media: async () => options.media ?? null,
    ...(options.dispose ? { dispose: options.dispose } : {}),
  };
}

const stagingMedia: MediaServices = {
  storage: { kind: "s3" } as MediaServices["storage"],
  destination: { provider: "s3", providerLabel: "AWS S3", environment: "staging", bucket: "clipforge-staging-media", region: "ap-southeast-2", privacy: "Private" },
  probe: async () => ({ width: 1, height: 1, durationSeconds: 1 }),
  maxUploadBytes: 100,
};

test("workflow is disabled by default before identity or runtime initialization", async () => {
  let initialized = false;
  await assert.rejects(runMediaVerificationWorkflow("job-123", {
    env: stagingEnvironment({ CLIPFORGE_MEDIA_VERIFICATION_WORKFLOW_ENABLED: "false" }),
    assertDatabaseIdentity: () => assert.fail("identity guard must not run when disabled"),
    getRuntime: () => { initialized = true; return runtime(); },
  }), /not enabled/);
  assert.equal(initialized, false);
});

test("workflow rejects non-staging deployment and missing database configuration before runtime initialization", async (t) => {
  for (const env of [
    stagingEnvironment({ CLIPFORGE_DEPLOYMENT_ENV: "production" }),
    stagingEnvironment({ NODE_ENV: "development" }),
    stagingEnvironment({ DATABASE_URL: "" }),
  ]) {
    await t.test("invalid staging configuration", async () => {
      let initialized = false;
      await assert.rejects(runMediaVerificationWorkflow("job-123", {
        env,
        assertDatabaseIdentity: () => assert.fail("identity guard must not run for invalid task configuration"),
        getRuntime: () => { initialized = true; return runtime(); },
      }));
      assert.equal(initialized, false);
    });
  }
});

test("workflow requires refreshable staging web-identity credentials and rejects static credentials before runtime", async (t) => {
  let initialized = false;
  await assert.rejects(runMediaVerificationWorkflow("job-123", {
    env: stagingEnvironment({ AWS_WEB_IDENTITY_TOKEN_FILE: "" }),
    assertDatabaseIdentity: () => undefined,
    getRuntime: () => { initialized = true; return runtime(); },
  }), /refreshable Render OIDC/);
  assert.equal(initialized, false);

  await t.test("static temporary credentials are refused", async () => {
    await assert.rejects(runMediaVerificationWorkflow("job-123", {
      env: stagingEnvironment({ CLIPFORGE_S3_ACCESS_KEY_ID: "synthetic", CLIPFORGE_S3_SECRET_ACCESS_KEY: "synthetic", CLIPFORGE_S3_SESSION_TOKEN: "synthetic" }),
      assertDatabaseIdentity: () => undefined,
      getRuntime: () => { initialized = true; return runtime(); },
    }), /refreshable Render OIDC/);
    assert.equal(initialized, false);
  });
});

test("workflow requires the fixed staging database role before runtime initialization", async () => {
  let initialized = false;
  await assert.rejects(runMediaVerificationWorkflow("job-123", {
    env: stagingEnvironment({ DATABASE_URL: "postgresql://wrong_role@staging-db.invalid:5432/clipforge_staging" }),
    assertDatabaseIdentity: () => undefined,
    getRuntime: () => { initialized = true; return runtime(); },
  }), /database identity is not approved/);
  assert.equal(initialized, false);
});

test("workflow rejects a database target that does not match independently configured staging pins", async () => {
  let initialized = false;
  await assert.rejects(runMediaVerificationWorkflow("job-123", {
    env: stagingEnvironment({ CLIPFORGE_EXPECTED_DATABASE_NAME: "different-staging-db" }),
    getRuntime: () => { initialized = true; return runtime(); },
  }), /Deployment database identity/);
  assert.equal(initialized, false);
});

test("workflow rejects database URL and general pins unless they also match workflow-specific staging pins", async () => {
  let initialized = false;
  await assert.rejects(runMediaVerificationWorkflow("job-123", {
    env: stagingEnvironment({ CLIPFORGE_MEDIA_VERIFICATION_EXPECTED_DATABASE_NAME: "clipforge_production" }),
    assertDatabaseIdentity: () => undefined,
    getRuntime: () => { initialized = true; return runtime(); },
  }), /database identity is not approved/);
  assert.equal(initialized, false);
});

test("database identity is checked before runtime creation and its error is preserved", async () => {
  const identityError = new Error("synthetic identity mismatch");
  let initialized = false;
  await assert.rejects(runMediaVerificationWorkflow("job-123", {
    env: stagingEnvironment(),
    assertDatabaseIdentity: () => { throw identityError; },
    getRuntime: () => { initialized = true; return runtime(); },
  }), (error) => error === identityError);
  assert.equal(initialized, false);
});

test("workflow passes only the explicit job ID to the existing verifier and disposes runtime", async () => {
  let disposed = false;
  let invocation: { workerId: string; jobId: string } | undefined;
  const result = await runMediaVerificationWorkflow("job-123", {
    env: stagingEnvironment(),
    assertDatabaseIdentity: () => undefined,
    getRuntime: () => runtime({ media: stagingMedia, dispose: async () => { disposed = true; } }),
    newWorkerId: () => "media-verification-workflow-synthetic",
    runJob: async (_ctx, workerId, jobId) => { invocation = { workerId, jobId }; return "verified"; },
  });
  assert.equal(result, "verified");
  assert.deepEqual(invocation, { workerId: "media-verification-workflow-synthetic", jobId: "job-123" });
  assert.equal(disposed, true);
});

test("workflow rejects unavailable/non-S3 storage, unavailable ffprobe and invalid job IDs", async (t) => {
  for (const options of [
    { media: null },
    { media: { ...stagingMedia, unavailable: "unavailable" } },
    { media: { ...stagingMedia, destination: { provider: "local-disk" as const, providerLabel: "Local disk" as const, environment: "development" as const, locationLabel: "Private application storage" as const, privacy: "Private" as const } } },
    { media: { ...stagingMedia, probe: null } },
  ]) {
    await t.test("storage prerequisites fail closed", async () => {
      await assert.rejects(runMediaVerificationWorkflow("job-123", {
        env: stagingEnvironment(), assertDatabaseIdentity: () => undefined,
        getRuntime: () => runtime(options), runJob: async () => assert.fail("job must not be claimed"),
      }));
    });
  }
  let initialized = false;
  await assert.rejects(runMediaVerificationWorkflow("../not-an-opaque-id", {
    env: stagingEnvironment(), assertDatabaseIdentity: () => undefined,
    getRuntime: () => { initialized = true; return runtime(); },
  }));
  assert.equal(initialized, false);
});

test("runtime is disposed after processing failure without exposing the underlying error", async () => {
  let disposed = false;
  const processingError = new Error("synthetic password=private database failure");
  await assert.rejects(runMediaVerificationWorkflow("job-123", {
    env: stagingEnvironment(), assertDatabaseIdentity: () => undefined,
    getRuntime: () => runtime({ media: stagingMedia, dispose: async () => { disposed = true; throw new Error("synthetic disposal error"); } }),
    runJob: async () => { throw processingError; },
  }), (error: unknown) => error instanceof Error && error.message === "Media verification workflow failed; inspect the persisted job status." && !error.message.includes("private"));
  assert.equal(disposed, true);
});
