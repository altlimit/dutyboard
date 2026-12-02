// How many calls a run of the function has left.
//
// The platform allows one run of the function RUN_CALLS calls to its services in all — the datastore,
// channels, search, blob storage, tasks, auth — and stops the run at the next one, wherever it is: half
// way through removing a duty, before the write that settles what the run started. The function's clock
// does several kinds of work that can each wait a minute, so it meters its run and every sweep asks
// before each piece whether the run can still afford it, leaving the rest for the next run.

/** The calls the platform allows one run of the function. */
export const RUN_CALLS = 500;

/**
 * Kept back from the work that can wait: for the writes that settle what a run started (a clock moved on
 * after a failed turn, waiting notes moved on) and for what an estimate cannot see coming, such as a write
 * retried after losing a race.
 */
export const RUN_RESERVE = 40;

/**
 * `env` with every call to a service binding counted. Only the bindings' own methods are counted, called
 * on the binding itself, so the services see exactly the calls they would have seen.
 */
export function meterRun(env) {
  let calls = 0;
  const metered = { ...env };
  for (const [name, binding] of Object.entries(env)) {
    if (!binding || typeof binding !== "object") continue;
    metered[name] = new Proxy(binding, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (typeof value !== "function") return value;
        return (...args) => {
          calls++;
          return value.apply(target, args);
        };
      },
    });
  }
  return { env: metered, budget: { used: () => calls, left: () => RUN_CALLS - calls } };
}

/**
 * How many pieces of work costing at most `each` calls the run can still afford, at most `max`, keeping
 * RUN_RESERVE back. A run that is not metered — a request answering someone — is bounded by `max` alone.
 */
export function affordable(ctx, each, max) {
  if (!ctx.budget) return max;
  return Math.max(0, Math.min(max, Math.floor((ctx.budget.left() - RUN_RESERVE) / each)));
}
