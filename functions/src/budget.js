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
 * `env` with every call to a service binding counted.
 *
 * Neither `env` nor a binding is copied, enumerated or wrapped: the hosted runtime's `env` is not the
 * emulator's plain object of plain objects. Its bindings may be getters that are neither own nor
 * enumerable, frozen objects (a Proxy may not answer for a frozen method with another function), or
 * stubs to another isolate whose methods are callable but are not Functions (`put.apply` is a call to a
 * remote `put.apply`). site-v2.51.0 copied `env` and put a Proxy around each binding, and answered every
 * request there with "internal error"; scripts/budget-check.mjs runs the function on each of these shapes.
 *
 * So both proxies here stand on objects of their own and only answer reads: a name read from the metered
 * env is read from `env`, and a method read from a metered binding is read from the binding and called on
 * it, exactly as `binding[method](...args)` would be.
 */
export function meterRun(env) {
  let calls = 0;
  const meter = (binding) =>
    new Proxy({}, {
      get(_, method) {
        const member = binding[method];
        if (typeof member !== "function") return member;
        return (...args) => {
          calls++;
          // Not `member.apply`: a stub's method has no Function.prototype to find it on.
          return Reflect.apply(member, binding, args);
        };
      },
    });
  const metered = new Map();
  const meteredEnv = new Proxy({}, {
    get(_, name) {
      const binding = env[name];
      if (!binding || typeof binding !== "object") return binding;
      // The same metered binding each time it is read, as `env` answers with the same binding.
      if (!metered.has(name)) metered.set(name, meter(binding));
      return metered.get(name);
    },
  });
  return {
    env: meteredEnv,
    budget: {
      used: () => calls,
      left: () => RUN_CALLS - calls,
      // Reserve external fetches before launching work that may outlive its timeout.
      countFetches: (count) => { calls += count; },
    },
  };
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
