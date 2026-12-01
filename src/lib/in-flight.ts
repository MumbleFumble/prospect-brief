/**
 * In-flight dedupe (opt-002, closing the opt-001 duplicate-
 * call finding): a second generation request for the same
 * account + kind + section + mode must not start a second
 * paid API call while one is already in flight.
 *
 * Chosen duplicate behaviour: JOIN — the duplicate receives
 * the in-flight promise's result, exactly as if it had made
 * the call itself. This fits the existing message/response
 * shape with no new surface (the response is the same
 * BriefResponse either way), and it makes the panel
 * close/reopen case correct: the reopened panel's request
 * awaits the still-running generation and displays its brief
 * instead of paying for a second one or erroring.
 *
 * The entry is cleared when the promise settles — success,
 * failure or exception — so a failed generation never blocks
 * a retry, and nothing outlives the worker that owns it.
 */
export interface InFlightRegistry {
  run<T>(key: string, task: () => Promise<T>): Promise<T>;
  inFlight(key: string): boolean;
}

export function createInFlightRegistry(): InFlightRegistry {
  const entries = new Map<string, Promise<unknown>>();
  return {
    run<T>(key: string, task: () => Promise<T>): Promise<T> {
      const existing = entries.get(key);
      if (existing) return existing as Promise<T>;
      // Defer the task start by a microtask so the entry is
      // registered before the task can do anything.
      const promise = Promise.resolve().then(task);
      entries.set(key, promise);
      const clear = () => {
        if (entries.get(key) === promise) entries.delete(key);
      };
      promise.then(clear, clear);
      return promise;
    },
    inFlight: (key: string) => entries.has(key),
  };
}

/**
 * The registry the library generation entry points dedupe
 * through (generateBriefWithSignals, regenerateBriefSection,
 * regenerateAllSections). The background handlers keep their
 * OWN instance (background.ts) so handler-level work
 * (persistence) also runs once; the two compose because the
 * handler task simply calls the library functions.
 */
export const libraryInFlight: InFlightRegistry = createInFlightRegistry();

/** Dedupe keys: account (domain) + generation kind + section + mode. */
export const generationKey = {
  full: (domain: string, mode: string) => `full:${domain}:${mode}`,
  section: (domain: string, section: string, mode: string) =>
    `section:${domain}:${section}:${mode}`,
  allSections: (domain: string, mode: string) => `all:${domain}:${mode}`,
};
