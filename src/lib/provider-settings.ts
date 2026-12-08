import {
  DEFAULT_PROVIDER,
  getProvider,
  isProviderId,
  type ProviderId,
} from './providers';

/**
 * Per-provider key/model settings (ak-001). Storage is
 * chrome.storage.local ONLY — the same surface as the
 * existing settings; chrome.storage.sync is never touched,
 * and no key value is ever logged or included in an error.
 *
 * The Anthropic key keeps its existing home (the 'apiKey'
 * entry read by getSettings) so existing users' key handling
 * is byte-for-byte today's. The other providers' keys live
 * in one 'providerKeys' object; the active provider in
 * 'activeProvider'; per-provider model overrides in
 * 'providerModels' (the Anthropic model likewise keeps its
 * existing 'model' entry — see getProviderModel).
 */

const PROVIDER_KEYS = 'providerKeys';
const PROVIDER_MODELS = 'providerModels';
const ACTIVE_PROVIDER = 'activeProvider';

type KeyMap = Partial<Record<ProviderId, string>>;

function readKeyMap(stored: Record<string, unknown>, key: string): KeyMap {
  const raw = stored[key];
  if (!raw || typeof raw !== 'object') return {};
  const out: KeyMap = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (isProviderId(k) && typeof v === 'string' && v) out[k] = v;
  }
  return out;
}

/** The stored key for a provider, or '' when none is set. Never throws on key material. */
export async function getProviderKey(provider: ProviderId): Promise<string> {
  if (provider === 'anthropic') {
    const stored = await chrome.storage.local.get(['apiKey']);
    return typeof stored.apiKey === 'string' ? stored.apiKey : '';
  }
  const stored = await chrome.storage.local.get([PROVIDER_KEYS]);
  return readKeyMap(stored, PROVIDER_KEYS)[provider] ?? '';
}

/**
 * Store a provider's key (trimmed). An empty value CLEARS
 * the key: the entry is removed from storage, not blanked —
 * asserted by tests. Other providers' keys are never
 * touched.
 */
export async function setProviderKey(provider: ProviderId, key: string): Promise<void> {
  const value = key.trim();
  if (provider === 'anthropic') {
    if (value) {
      await chrome.storage.local.set({ apiKey: value });
    } else {
      await chrome.storage.local.remove(['apiKey']);
    }
    return;
  }
  const stored = await chrome.storage.local.get([PROVIDER_KEYS]);
  const map = readKeyMap(stored, PROVIDER_KEYS);
  if (value) {
    map[provider] = value;
  } else {
    delete map[provider];
  }
  if (Object.keys(map).length > 0) {
    await chrome.storage.local.set({ [PROVIDER_KEYS]: map });
  } else {
    await chrome.storage.local.remove([PROVIDER_KEYS]);
  }
}

/** All providers' keys in one read (options page). */
export async function getAllProviderKeys(): Promise<Record<ProviderId, string>> {
  const stored = await chrome.storage.local.get(['apiKey', PROVIDER_KEYS]);
  const map = readKeyMap(stored, PROVIDER_KEYS);
  return {
    anthropic: typeof stored.apiKey === 'string' ? stored.apiKey : '',
    openai: map.openai ?? '',
    google: map.google ?? '',
  };
}

export async function getActiveProvider(): Promise<ProviderId> {
  const stored = await chrome.storage.local.get([ACTIVE_PROVIDER]);
  return isProviderId(stored[ACTIVE_PROVIDER]) ? stored[ACTIVE_PROVIDER] : DEFAULT_PROVIDER;
}

export async function setActiveProvider(provider: ProviderId): Promise<void> {
  await chrome.storage.local.set({ [ACTIVE_PROVIDER]: provider });
}

/** The effective model for a provider: the user's override, else the adapter default. */
export async function getProviderModel(provider: ProviderId): Promise<string> {
  if (provider === 'anthropic') {
    const stored = await chrome.storage.local.get(['model']);
    return typeof stored.model === 'string' && stored.model
      ? stored.model
      : getProvider('anthropic').defaultModel;
  }
  const stored = await chrome.storage.local.get([PROVIDER_MODELS]);
  const map = readKeyMap(stored, PROVIDER_MODELS);
  return map[provider] ?? getProvider(provider).defaultModel;
}

/** Store a per-provider model override (trimmed); empty clears it back to the default. */
export async function setProviderModel(provider: ProviderId, model: string): Promise<void> {
  const value = model.trim();
  if (provider === 'anthropic') {
    // The Anthropic model keeps its existing storage entry.
    await chrome.storage.local.set({ model: value || getProvider('anthropic').defaultModel });
    return;
  }
  const stored = await chrome.storage.local.get([PROVIDER_MODELS]);
  const map = readKeyMap(stored, PROVIDER_MODELS);
  if (value) {
    map[provider] = value;
  } else {
    delete map[provider];
  }
  if (Object.keys(map).length > 0) {
    await chrome.storage.local.set({ [PROVIDER_MODELS]: map });
  } else {
    await chrome.storage.local.remove([PROVIDER_MODELS]);
  }
}

/** All providers' model overrides in one read (options page); '' means default. */
export async function getAllProviderModels(): Promise<Record<ProviderId, string>> {
  const stored = await chrome.storage.local.get(['model', PROVIDER_MODELS]);
  const map = readKeyMap(stored, PROVIDER_MODELS);
  return {
    anthropic: typeof stored.model === 'string' ? stored.model : '',
    openai: map.openai ?? '',
    google: map.google ?? '',
  };
}
