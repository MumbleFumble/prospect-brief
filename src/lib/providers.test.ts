import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BRIEF_JSON_SCHEMA, callAnthropic } from './brief';
import {
  getAllProviderKeys,
  getAllProviderModels,
  getActiveProvider,
  getProviderKey,
  getProviderModel,
  setActiveProvider,
  setProviderKey,
  setProviderModel,
} from './provider-settings';
import { PROVIDERS, PROVIDER_IDS, getProvider, type ProviderId } from './providers';
import { DEFAULT_MODEL } from './settings';

/**
 * Provider layer + key storage (ak-001). The leak test uses
 * a SENTINEL key value: it must appear ONLY in its own
 * provider's request and its own storage entry — never in
 * another provider's request, never in a log, an error, or
 * any synced surface.
 */
const SENTINEL = 'SENTINEL-KEY-7f3a9-DO-NOT-LEAK';

/** In-memory chrome.storage with a spied sync surface (must never be touched). */
function stubStorage() {
  const store = new Map<string, unknown>();
  const clone = <T,>(v: T): T => (v === undefined ? v : (structuredClone(v) as T));
  const local = {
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
  };
  const sync = {
    get: vi.fn(async () => ({})),
    set: vi.fn(async () => {}),
    remove: vi.fn(async () => {}),
  };
  const chromeObj = { storage: { local, sync } };
  vi.stubGlobal('chrome', chromeObj);
  return { store, sync, chromeObj };
}

const INPUT = { model: 'model-x', prompt: 'PROMPT', maxTokens: 4096, schema: BRIEF_JSON_SCHEMA };

describe('provider registry (ak-001)', () => {
  it('registers exactly the three providers with their hosts and defaults', () => {
    expect(PROVIDER_IDS).toEqual(['anthropic', 'openai', 'google']);
    expect(PROVIDERS.anthropic.apiBaseUrl).toBe('https://api.anthropic.com');
    expect(PROVIDERS.openai.apiBaseUrl).toBe('https://api.openai.com');
    expect(PROVIDERS.google.apiBaseUrl).toBe('https://generativelanguage.googleapis.com');
    // Today's provider keeps today's default model.
    expect(PROVIDERS.anthropic.defaultModel).toBe(DEFAULT_MODEL);
    expect(PROVIDERS.anthropic.hostPermission).toBe('https://api.anthropic.com/*');
    expect(PROVIDERS.openai.hostPermission).toBe('https://api.openai.com/*');
    expect(PROVIDERS.google.hostPermission).toBe('https://generativelanguage.googleapis.com/*');
  });

  it.each(PROVIDER_IDS)(
    'key isolation: a %s request carries ONLY its own key, only to its own endpoint, in its header shape',
    (id: ProviderId) => {
      const own = `OWN-KEY-${id}`;
      const req = getProvider(id).buildRequest({ ...INPUT, apiKey: own });
      const serialised = JSON.stringify(req);
      expect(req.url.startsWith(getProvider(id).apiBaseUrl)).toBe(true);
      expect(serialised).toContain(own);
      for (const other of PROVIDER_IDS) {
        if (other !== id) expect(serialised).not.toContain(`OWN-KEY-${other}`);
      }
      // The key is in a header, never in the URL.
      expect(req.url).not.toContain(own);
      if (id === 'anthropic') expect(req.headers['x-api-key']).toBe(own);
      if (id === 'openai') expect(req.headers.authorization).toBe(`Bearer ${own}`);
      if (id === 'google') expect(req.headers['x-goog-api-key']).toBe(own);
    },
  );

  it('the Anthropic adapter builds byte-for-byte the request callAnthropic sends today', async () => {
    const captured: Array<{ url: string; headers: Record<string, string>; body: unknown }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: { headers: Record<string, string>; body: string }) => {
        captured.push({ url, headers: init.headers, body: JSON.parse(init.body) });
        return {
          ok: true,
          json: async () => ({ content: [{ type: 'text', text: '{}' }], stop_reason: 'end_turn' }),
          text: async () => '',
        };
      }),
    );
    await callAnthropic('KEY', 'model-x', 'PROMPT');
    const adapter = getProvider('anthropic').buildRequest({ ...INPUT, apiKey: 'KEY' });
    expect(captured).toHaveLength(1);
    expect(adapter.url).toBe(captured[0].url);
    expect(adapter.headers).toEqual(captured[0].headers);
    expect(adapter.body).toEqual(captured[0].body);
    vi.unstubAllGlobals();
  });
});

describe('provider key storage (ak-001)', () => {
  let store: Map<string, unknown>;
  let sync: { get: ReturnType<typeof vi.fn>; set: ReturnType<typeof vi.fn>; remove: ReturnType<typeof vi.fn> };
  let chromeObj: { storage: unknown };
  beforeEach(() => {
    const stub = stubStorage();
    store = stub.store;
    sync = stub.sync;
    chromeObj = stub.chromeObj;
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('round-trips one key per provider; the Anthropic key keeps its existing storage home', async () => {
    await setProviderKey('anthropic', 'KEY-A');
    await setProviderKey('openai', 'KEY-O');
    await setProviderKey('google', 'KEY-G');
    expect(store.get('apiKey')).toBe('KEY-A');
    expect(store.get('providerKeys')).toEqual({ openai: 'KEY-O', google: 'KEY-G' });
    expect(await getAllProviderKeys()).toEqual({ anthropic: 'KEY-A', openai: 'KEY-O', google: 'KEY-G' });
    expect(await getProviderKey('google')).toBe('KEY-G');
  });

  it('clearing a key REMOVES it from storage (and drops the map when it empties)', async () => {
    await setProviderKey('openai', 'KEY-O');
    await setProviderKey('google', 'KEY-G');
    await setProviderKey('openai', '');
    expect(store.get('providerKeys')).toEqual({ google: 'KEY-G' });
    expect(await getProviderKey('openai')).toBe('');
    await setProviderKey('google', '   ');
    expect(store.has('providerKeys')).toBe(false);
    await setProviderKey('anthropic', 'KEY-A');
    await setProviderKey('anthropic', '');
    expect(store.has('apiKey')).toBe(false);
  });

  it('switching the active provider never mutates any stored key', async () => {
    await setProviderKey('openai', 'KEY-O');
    await setProviderKey('google', 'KEY-G');
    expect(await getActiveProvider()).toBe('anthropic'); // today's default
    await setActiveProvider('google');
    expect(await getActiveProvider()).toBe('google');
    expect(store.get('providerKeys')).toEqual({ openai: 'KEY-O', google: 'KEY-G' });
    await setActiveProvider('openai');
    expect(await getAllProviderKeys()).toEqual({ anthropic: '', openai: 'KEY-O', google: 'KEY-G' });
  });

  it('model overrides: per-provider, defaulting to the adapter default, clearable', async () => {
    expect(await getProviderModel('openai')).toBe(PROVIDERS.openai.defaultModel);
    await setProviderModel('openai', 'gpt-custom');
    expect(await getProviderModel('openai')).toBe('gpt-custom');
    expect(await getProviderModel('google')).toBe(PROVIDERS.google.defaultModel);
    await setProviderModel('openai', '');
    expect(await getProviderModel('openai')).toBe(PROVIDERS.openai.defaultModel);
    expect(await getAllProviderModels()).toEqual({ anthropic: '', openai: '', google: '' });
    // The Anthropic model keeps its existing 'model' entry.
    await setProviderModel('anthropic', 'claude-custom');
    expect(store.get('model')).toBe('claude-custom');
    expect(await getProviderModel('anthropic')).toBe('claude-custom');
  });

  it('LEAK SCAN: the sentinel key appears in no log, error, other-provider request, or synced surface', async () => {
    const logs: string[] = [];
    const logSpy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => logs.push(String(a)));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation((...a: unknown[]) => logs.push(String(a)));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => logs.push(String(a)));
    try {
      // Configure flow: store the sentinel as the OpenAI key.
      await setProviderKey('openai', SENTINEL);
      await setProviderKey('anthropic', 'PLAIN-A');
      await setProviderKey('google', 'PLAIN-G');
      await setActiveProvider('openai');
      // Its own provider's request legitimately carries it…
      const own = getProvider('openai').buildRequest({ ...INPUT, apiKey: await getProviderKey('openai') });
      expect(JSON.stringify(own)).toContain(SENTINEL);
      // …and NO other provider's request does.
      for (const other of ['anthropic', 'google'] as ProviderId[]) {
        const req = getProvider(other).buildRequest({ ...INPUT, apiKey: await getProviderKey(other) });
        expect(JSON.stringify(req)).not.toContain(SENTINEL);
      }
      // Generate-error flow: a failed Anthropic call (today's
      // live path) whose key IS the sentinel — the thrown
      // error names the provider and status, never the key.
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => ({
          ok: false,
          status: 401,
          json: async () => ({}),
          text: async () => 'authentication_error: invalid x-api-key',
        })),
      );
      const thrown = await callAnthropic(SENTINEL, 'model-x', 'PROMPT').catch((e: unknown) => e);
      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).toContain('Anthropic API error');
      expect((thrown as Error).message).not.toContain(SENTINEL);
      vi.unstubAllGlobals();
      vi.stubGlobal('chrome', chromeObj);
      // No log line captured anywhere in the flows contains it.
      expect(logs.join('\n')).not.toContain(SENTINEL);
      // The synced surface was never touched at all.
      expect(sync.get).not.toHaveBeenCalled();
      expect(sync.set).not.toHaveBeenCalled();
      expect(sync.remove).not.toHaveBeenCalled();
      // In local storage the sentinel lives ONLY in its own
      // provider's entry.
      for (const [k, v] of store) {
        if (k === 'providerKeys') continue;
        expect(JSON.stringify(v)).not.toContain(SENTINEL);
      }
      expect(JSON.stringify(store.get('providerKeys'))).toContain(SENTINEL);
      // Clearing removes it from storage entirely.
      await setProviderKey('openai', '');
      expect(JSON.stringify([...store.values()])).not.toContain(SENTINEL);
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });
});
