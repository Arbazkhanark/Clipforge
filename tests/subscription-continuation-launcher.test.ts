import assert from "node:assert/strict";
import test from "node:test";
import { MemoryRepository } from "../src/server/memory-repository.ts";
import { runSubscriptionContinuationLauncher } from "../src/server/billing/subscription-continuation-launcher.ts";
import { assertWorkerDatabaseIdentity } from "../src/server/workers/database-identity-guard.ts";
import type { Runtime } from "../src/server/runtime.ts";
import type { Environment } from "../src/server/environment.ts";

const validTarget = "postgresql://synthetic:synthetic-password@db.example.invalid:55432/clipforge_staging?schema=public";
const baseEnvironment: Environment = {
  CLIPFORGE_SUBSCRIPTION_CONTINUATION_ENABLED: "true",
  CLIPFORGE_DEPLOYMENT_ENV: "staging",
  NODE_ENV: "production",
  DATABASE_URL: validTarget,
  CLIPFORGE_EXPECTED_DATABASE_HOST: "db.example.invalid",
  CLIPFORGE_EXPECTED_DATABASE_NAME: "clipforge_staging",
  CLIPFORGE_EXPECTED_DATABASE_PORT: "55432",
  RAZORPAY_KEY_ID: "rzp_test_synthetic",
  RAZORPAY_KEY_SECRET: "synthetic-test-secret",
};
const counts = { not_due: 0, extended: 1, cancelled: 0, already_handled: 0, needs_manual_review: 0 };

function runtime(overrides: Partial<Runtime> = {}): Runtime {
  return {
    mode: "database",
    repo: new MemoryRepository(),
    currentUserId: async () => null,
    newId: () => "synthetic-id",
    now: () => new Date("2030-01-01T00:00:00.000Z"),
    ...overrides,
  };
}

test("disabled continuation exits before the identity guard or runtime initialization", async () => {
  let guardCalls = 0;
  let runtimeCalls = 0;
  const result = await runSubscriptionContinuationLauncher({
    env: { ...baseEnvironment, CLIPFORGE_SUBSCRIPTION_CONTINUATION_ENABLED: "false" },
    assertDatabaseIdentity: () => { guardCalls += 1; },
    getRuntime: () => { runtimeCalls += 1; return runtime(); },
  });
  assert.equal(result, "disabled");
  assert.equal(guardCalls, 0);
  assert.equal(runtimeCalls, 0);
});

test("non-staging deployments are rejected before database guard or runtime initialization", async () => {
  let guardCalls = 0;
  let runtimeCalls = 0;
  await assert.rejects(runSubscriptionContinuationLauncher({
    env: { ...baseEnvironment, CLIPFORGE_DEPLOYMENT_ENV: "production" },
    assertDatabaseIdentity: () => { guardCalls += 1; },
    getRuntime: () => { runtimeCalls += 1; return runtime(); },
  }), /restricted to the staging deployment/);
  assert.equal(guardCalls, 0);
  assert.equal(runtimeCalls, 0);
});

test("missing DATABASE_URL is rejected before runtime initialization", async () => {
  let runtimeCalls = 0;
  await assert.rejects(runSubscriptionContinuationLauncher({
    env: { ...baseEnvironment, DATABASE_URL: undefined },
    assertDatabaseIdentity: () => assert.fail("identity guard should not run without a database URL"),
    getRuntime: () => { runtimeCalls += 1; return runtime(); },
  }), /requires database mode/);
  assert.equal(runtimeCalls, 0);
});

test("missing and live Razorpay credentials are rejected before runtime initialization", async () => {
  for (const env of [
    { ...baseEnvironment, RAZORPAY_KEY_ID: undefined, RAZORPAY_KEY_SECRET: undefined },
    { ...baseEnvironment, RAZORPAY_KEY_ID: "rzp_live_synthetic" },
  ]) {
    let runtimeCalls = 0;
    await assert.rejects(runSubscriptionContinuationLauncher({
      env,
      assertDatabaseIdentity: () => undefined,
      getRuntime: () => { runtimeCalls += 1; return runtime(); },
    }), /Valid Razorpay test credentials are required/);
    assert.equal(runtimeCalls, 0);
  }
});

test("database identity guard runs before runtime initialization and webhook secret is not required", async () => {
  const events: string[] = [];
  const result = await runSubscriptionContinuationLauncher({
    env: baseEnvironment,
    assertDatabaseIdentity: (env) => { events.push("identity"); assertWorkerDatabaseIdentity(env); },
    getRuntime: () => { events.push("runtime"); return runtime(); },
    runContinuations: async () => { events.push("continuation"); return counts; },
  });
  assert.deepEqual(events, ["identity", "runtime", "continuation"]);
  assert.deepEqual(result, counts);
});

test("database identity guard failure propagates unchanged before runtime initialization", async () => {
  const guardError = new Error("synthetic identity guard failure");
  let runtimeCalls = 0;
  await assert.rejects(runSubscriptionContinuationLauncher({
    env: baseEnvironment,
    assertDatabaseIdentity: () => { throw guardError; },
    getRuntime: () => { runtimeCalls += 1; return runtime(); },
  }), (error: unknown) => error === guardError);
  assert.equal(runtimeCalls, 0);
});

test("database runtime is required and initialized runtimes are disposed on success and failure", async () => {
  let disposed = 0;
  const successful = await runSubscriptionContinuationLauncher({
    env: baseEnvironment,
    assertDatabaseIdentity: () => undefined,
    getRuntime: () => runtime({ dispose: async () => { disposed += 1; } }),
    runContinuations: async () => counts,
  });
  assert.deepEqual(successful, counts);
  assert.equal(disposed, 1);

  const failure = new Error("synthetic continuation failure");
  const disposeFailure = new Error("synthetic disposal failure");
  await assert.rejects(runSubscriptionContinuationLauncher({
    env: baseEnvironment,
    assertDatabaseIdentity: () => undefined,
    getRuntime: () => runtime({ dispose: async () => { disposed += 1; throw disposeFailure; } }),
    runContinuations: async () => { throw failure; },
  }), (error: unknown) => error === failure);
  assert.equal(disposed, 2);

  let invalidModeDisposed = 0;
  await assert.rejects(runSubscriptionContinuationLauncher({
    env: baseEnvironment,
    assertDatabaseIdentity: () => undefined,
    getRuntime: () => runtime({ mode: "local", dispose: async () => { invalidModeDisposed += 1; } }),
    runContinuations: async () => counts,
  }), /refuses non-database runtime modes/);
  assert.equal(invalidModeDisposed, 1);
});
