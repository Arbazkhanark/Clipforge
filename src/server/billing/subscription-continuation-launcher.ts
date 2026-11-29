import { readRazorpayTestConfig, RazorpayTestClient } from "./razorpay-client.ts";
import { runSubscriptionContinuations } from "./subscription-continuation.ts";
import { getRuntime, type Runtime } from "../runtime.ts";
import type { Environment } from "../environment.ts";
import { assertWorkerDatabaseIdentity } from "../workers/database-identity-guard.ts";

export interface SubscriptionContinuationLauncherDependencies {
  env?: Environment;
  assertDatabaseIdentity?: (env: Environment) => void;
  getRuntime?: () => Runtime;
  runContinuations?: typeof runSubscriptionContinuations;
}

/** Validates staging-only credentials and runtime before one scheduled continuation pass. */
export async function runSubscriptionContinuationLauncher(
  dependencies: SubscriptionContinuationLauncherDependencies = {},
): Promise<"disabled" | Awaited<ReturnType<typeof runSubscriptionContinuations>>> {
  const env = dependencies.env ?? process.env;
  if (env["CLIPFORGE_SUBSCRIPTION_CONTINUATION_ENABLED"] !== "true") return "disabled";
  if (env["CLIPFORGE_DEPLOYMENT_ENV"] !== "staging") {
    throw new Error("Subscription continuation is restricted to the staging deployment.");
  }
  if (!env["DATABASE_URL"]) throw new Error("Subscription continuation requires database mode.");

  (dependencies.assertDatabaseIdentity ?? assertWorkerDatabaseIdentity)(env);
  const config = readRazorpayTestConfig(env);
  if (!config) throw new Error("Valid Razorpay test credentials are required.");

  const runtime = (dependencies.getRuntime ?? getRuntime)();
  let operationFailed = false;
  try {
    if (runtime.mode !== "database") throw new Error("Subscription continuation refuses non-database runtime modes.");
    return await (dependencies.runContinuations ?? runSubscriptionContinuations)(
      runtime.repo,
      new RazorpayTestClient(config),
      runtime.now(),
    );
  } catch (error) {
    operationFailed = true;
    throw error;
  } finally {
    try {
      await runtime.dispose?.();
    } catch (disposeError) {
      if (!operationFailed) throw disposeError;
    }
  }
}
