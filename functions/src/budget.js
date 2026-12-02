// How many calls a run of the function has left.
//
// The platform allows one run of the function RUN_CALLS calls to its services in all — the datastore,
// channels, search, blob storage, tasks, auth — and stops the run at the next one, wherever it is: half
// way through removing a duty, before the write that settles what the run started. Every run is metered
// (index.js): the clock's, and each request's. Work that can wait — the clock's sweeps, the notes a
// finish lets go — asks before each piece, at what that piece costs at the most, whether the run can
// still afford it, and leaves the rest for a later run.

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
 * RUN_RESERVE back. A context that is not metered — a handler called on its own, as tests do — is
 * bounded by `max` alone.
 */
export function affordable(ctx, each, max) {
  if (!ctx.budget) return max;
  return Math.max(0, Math.min(max, Math.floor((ctx.budget.left() - RUN_RESERVE) / each)));
}

/** Whether the run can still afford one more piece of work costing at most `calls`. */
export const canAfford = (ctx, calls) => affordable(ctx, calls, 1) === 1;
