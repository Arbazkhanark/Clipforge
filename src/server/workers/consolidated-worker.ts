export type WorkerSignals = Pick<NodeJS.Process, "once" | "removeListener">;

export interface ConsolidatedWorkerLane {
  name: string;
  runOnce: () => Promise<unknown>;
  isIdle: (result: unknown) => boolean;
  /** Only the render lane should run in the background so it cannot block other queue claims. */
  background?: boolean;
}

export interface ConsolidatedWorkerOptions {
  lanes: readonly ConsolidatedWorkerLane[];
  idleDelayMs?: number;
  shutdownTimeoutMs?: number;
  dispose?: () => Promise<void>;
  signals?: WorkerSignals;
  forceExit?: (code: number) => never;
  onShutdownTimeout?: () => void;
  onLaneError?: (laneName: string) => void;
}

type LaneOutcome = { kind: "result"; result: unknown } | { kind: "error" };
const DEFAULT_IDLE_DELAY_MS = 2_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 4 * 60_000;

/** Fairly polls durable job queues while at most one render/FFmpeg job runs at a time. */
export async function runConsolidatedWorker(options: ConsolidatedWorkerOptions): Promise<void> {
  if (options.lanes.length === 0 || options.lanes.filter((lane) => lane.background).length > 1) {
    throw new Error("The consolidated worker requires queue lanes and at most one background lane.");
  }

  const signals = options.signals ?? process;
  const forceExit = options.forceExit ?? ((code: number) => process.exit(code));
  const idleDelayMs = options.idleDelayMs ?? DEFAULT_IDLE_DELAY_MS;
  const shutdownTimeoutMs = options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
  let stopping = false;
  let safeToDispose = true;
  let activeBackground: Promise<LaneOutcome> | undefined;
  let backgroundSettled: LaneOutcome | undefined;
  const stopWaiters = new Set<() => void>();

  const requestStop = () => {
    if (stopping) return;
    stopping = true;
    for (const wake of stopWaiters) wake();
    stopWaiters.clear();
  };
  const waitOrStop = (delay: number): Promise<void> => new Promise((resolve) => {
    if (stopping) { resolve(); return; }
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      stopWaiters.delete(finish);
      resolve();
    };
    const timer = setTimeout(finish, delay);
    stopWaiters.add(finish);
  });
  const observe = (lane: ConsolidatedWorkerLane): Promise<LaneOutcome> => Promise.resolve().then(lane.runOnce).then(
    (result) => ({ kind: "result", result }),
    () => ({ kind: "error" }),
  );

  signals.once("SIGINT", requestStop);
  signals.once("SIGTERM", requestStop);
  let cursor = 0;
  try {
    while (!stopping) {
      let didWork = false;
      let hadError = false;

      if (activeBackground && backgroundSettled) {
        const outcome = backgroundSettled;
        activeBackground = undefined;
        backgroundSettled = undefined;
        if (outcome.kind === "error") {
          hadError = true;
          options.onLaneError?.(options.lanes.find((lane) => lane.background)!.name);
        }
        else if (!options.lanes.find((lane) => lane.background)!.isIdle(outcome.result)) didWork = true;
      }

      for (let offset = 0; offset < options.lanes.length && !stopping; offset += 1) {
        const index = (cursor + offset) % options.lanes.length;
        const lane = options.lanes[index]!;

        if (lane.background) {
          if (activeBackground) continue;
          activeBackground = observe(lane);
          void activeBackground.then((outcome) => { backgroundSettled = outcome; });
          // The result is observed later; do not treat an idle claim as progress or spin.
          continue;
        }

        const outcome = await observe(lane);
        if (outcome.kind === "error") {
          hadError = true;
          options.onLaneError?.(lane.name);
        } else if (!lane.isIdle(outcome.result)) {
          didWork = true;
        }
      }
      cursor = (cursor + 1) % options.lanes.length;

      if (hadError || !didWork) await waitOrStop(idleDelayMs);
      else await new Promise<void>((resolve) => setImmediate(resolve));
    }
  } finally {
    signals.removeListener("SIGINT", requestStop);
    signals.removeListener("SIGTERM", requestStop);

    if (activeBackground) {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const drained = await Promise.race([
        activeBackground.then(() => true),
        new Promise<boolean>((resolve) => { timeout = setTimeout(() => resolve(false), shutdownTimeoutMs); }),
      ]);
      if (timeout) clearTimeout(timeout);
      if (!drained) {
        safeToDispose = false;
        options.onShutdownTimeout?.();
        forceExit(1);
      }
    }

    if (safeToDispose) await options.dispose?.();
  }
}
