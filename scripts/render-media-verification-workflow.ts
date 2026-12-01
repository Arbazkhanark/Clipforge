import { task, type TaskContext } from "@renderinc/sdk/workflows";
import { runMediaVerificationWorkflow } from "../src/server/workers/media-verification-workflow.ts";

export const verifyMediaProcessingJob = task(
  // The database job owns bounded retries; duplicate workflow deliveries are fenced by its lease token.
  { name: "media-verification", retry: { maxRetries: 0, waitDurationMs: 1_000 } },
  async function verifyMediaProcessingJob(_context: TaskContext, processingJobId: string) {
    return runMediaVerificationWorkflow(processingJobId);
  },
);
