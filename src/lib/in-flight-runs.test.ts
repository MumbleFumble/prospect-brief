import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createInFlightRegistry, generationKey } from './in-flight';
import {
  clearInFlightRun,
  listInFlightRuns,
  reconcileInFlightRuns,
  startInFlightRun,
} from './in-flight-runs';

/**
 * In-flight run persistence (opt-004). The context-kill
 * cases are simulated exactly the way the runtime behaves:
 * a record persisted by one context, then a reconcile whose
 * liveness evidence is a FRESH registry (the dead context's
 * registry is gone — that absence IS the evidence). The
 * no-paid-call invariant is pinned by a counting fetch stub
 * across every recovery operation.
 */
function stubStorage() {
  const store = new Map<string, unknown>();
  const clone = <T,>(v: T): T => (v === undefined ? v : (structuredClone(v) as T));
  vi.stubGlobal('chrome', {
    storage: {
      local: {
        get: async (keys: string | string[] | null) => {
          const list = keys === null ? [...store.keys()] : Array.isArray(keys) ? keys : [keys];
          const out: Record<string, unknown> = {};
          for (const k of list) if (store.has(k)) out[k] = clone(store.get(k));
          return out;
        },
        set: async (entries: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(entries)) store.set(k, clone(v));
        },
        remove: async (keys: string | string[]) => {
          for (const k of Array.isArray(keys) ? keys : [keys]) store.delete(k);
        },
      },
    },
  });
  return store;
}

const KEY = generationKey.full('acme.example', 'standard', 'openai');

describe('in-flight run persistence (opt-004)', () => {
  let store: Map<string, unknown>;
  let fetchCount: () => number;
  beforeEach(() => {
    store = stubStorage();
    let count = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      count += 1;
      throw new Error('recovery must never fetch');
    }));
    fetchCount = () => count;
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('persists the record with run id, join key, scope and provider — and NO key material', async () => {
    const record = await startInFlightRun({
      key: KEY,
      kind: 'full',
      domain: 'acme.example',
      mode: 'standard',
      provider: 'openai',
    });
    expect(record.runId).toBeTruthy();
    expect(record.startedAt).toBeGreaterThan(0);
    const stored = JSON.stringify(store.get('inFlightRuns'));
    expect(stored).toContain('openai');
    expect(stored).toContain(KEY);
    expect(stored).not.toContain('apiKey');
    expect(stored).not.toMatch(/sk-|KEY-/);
    expect(await listInFlightRuns()).toEqual([record]);
  });

  it('kill mid-generation: a fresh (empty) registry reconciles the leftover as interrupted, surfaced once', async () => {
    await startInFlightRun({ key: KEY, kind: 'full', domain: 'acme.example', mode: 'standard', provider: 'openai' });
    // The owning context is gone: a new registry knows nothing.
    const fresh = createInFlightRegistry();
    const first = await reconcileInFlightRuns((k) => fresh.inFlight(k));
    expect(first.inProgress).toEqual([]);
    expect(first.interrupted).toHaveLength(1);
    expect(first.interrupted[0].domain).toBe('acme.example');
    // Surfaced once: storage is clear and a second reconcile is empty.
    expect(store.has('inFlightRuns')).toBe(false);
    const second = await reconcileInFlightRuns((k) => fresh.inFlight(k));
    expect(second).toEqual({ inProgress: [], interrupted: [] });
    expect(fetchCount()).toBe(0);
  });

  it('live-run reopen: a record whose run is in the live registry is in-progress, stays persisted, and is never duplicated', async () => {
    const registry = createInFlightRegistry();
    await startInFlightRun({ key: KEY, kind: 'full', domain: 'acme.example', mode: 'standard', provider: 'openai' });
    // The run genuinely in flight in this context.
    let release!: () => void;
    const running = registry.run(KEY, () => new Promise<void>((r) => { release = r; }));
    const reconciled = await reconcileInFlightRuns((k) => registry.inFlight(k));
    expect(reconciled.inProgress).toHaveLength(1);
    expect(reconciled.interrupted).toEqual([]);
    // Still persisted — its own completion path will clear it.
    expect(await listInFlightRuns()).toHaveLength(1);
    release();
    await running;
    await clearInFlightRun(KEY);
    expect(await listInFlightRuns()).toEqual([]);
    expect(fetchCount()).toBe(0);
  });

  it('kill-after-completion: record cleared on the completion path — no phantom in-progress or interrupted state', async () => {
    await startInFlightRun({ key: KEY, kind: 'full', domain: 'acme.example', mode: 'standard', provider: 'anthropic' });
    await clearInFlightRun(KEY);
    const fresh = createInFlightRegistry();
    const reconciled = await reconcileInFlightRuns((k) => fresh.inFlight(k));
    expect(reconciled).toEqual({ inProgress: [], interrupted: [] });
    expect(store.has('inFlightRuns')).toBe(false);
  });

  it('interrupted section run: the record carries the section scope, and reconcile touches nothing else in storage', async () => {
    store.set('savedBriefs', [{ domain: 'acme.example' }]);
    const sectionKey = generationKey.section('acme.example', 'risks', 'standard', 'google');
    await startInFlightRun({
      key: sectionKey,
      kind: 'section',
      domain: 'acme.example',
      section: 'risks',
      mode: 'standard',
      provider: 'google',
    });
    const fresh = createInFlightRegistry();
    const reconciled = await reconcileInFlightRuns((k) => fresh.inFlight(k));
    expect(reconciled.interrupted).toHaveLength(1);
    expect(reconciled.interrupted[0].kind).toBe('section');
    expect(reconciled.interrupted[0].section).toBe('risks');
    // The saved brief (with its intact sections) is not the
    // run record's business and is left exactly as it was —
    // the panel surfaces the interruption against it and the
    // user regenerates the missing section through the
    // normal per-section path.
    expect(store.get('savedBriefs')).toEqual([{ domain: 'acme.example' }]);
    expect(fetchCount()).toBe(0);
  });

  it('recovery issues zero API calls across every operation', async () => {
    await startInFlightRun({ key: KEY, kind: 'full', domain: 'acme.example', mode: 'standard', provider: 'openai' });
    await listInFlightRuns();
    await reconcileInFlightRuns(() => false);
    await startInFlightRun({ key: KEY, kind: 'full', domain: 'acme.example', mode: 'standard', provider: 'openai' });
    await clearInFlightRun(KEY);
    expect(fetchCount()).toBe(0);
  });
});
