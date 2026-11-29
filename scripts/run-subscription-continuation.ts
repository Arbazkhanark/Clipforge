import { runSubscriptionContinuationLauncher } from "../src/server/billing/subscription-continuation-launcher.ts";

try {
  const result = await runSubscriptionContinuationLauncher();
  process.stdout.write(result === "disabled"
    ? "Subscription continuation disabled; explicit opt-in is required.\n"
    : "Subscription continuation run completed.\n");
} catch {
  process.stderr.write("Subscription continuation failed; verify staging configuration and review its durable status.\n");
  process.exitCode = 1;
}
