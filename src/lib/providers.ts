import { DEFAULT_MODEL } from './settings';

/**
 * Provider layer (ak-001, "any API key" step 1): a registry
 * of provider adapters behind the existing single generation
 * interface. Each adapter is a descriptor + a request
 * builder: given (apiKey, model, prompt, maxTokens, schema)
 * it produces the exact fetch (url, headers, body) for its
 * provider. A request built for provider B carries ONLY B's
 * key and goes ONLY to B's endpoint — pinned by fixtures.
 *
 * ak-001 wires NOTHING new into generation: today's
 * callAnthropic remains the only live call path, and the
 * Anthropic adapter's request is fixture-pinned to match it
 * byte-for-byte, so ak-002 can swap the call site safely.
 * Keys never appear in any error this module can produce:
 * buildRequest does not throw on key material, and no value
 * here is ever logged.
 */

export type ProviderId = 'anthropic' | 'openai' | 'google';

export interface ProviderRequest {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

export interface ProviderRequestInput {
  apiKey: string;
  model: string;
  prompt: string;
  maxTokens: number;
  /** The brief JSON schema (structured output), when the caller has one. */
  schema?: Record<string, unknown>;
}

export interface ProviderAdapter {
  id: ProviderId;
  label: string;
  /** API origin; requests go here and nowhere else. */
  apiBaseUrl: string;
  /** Host pattern requested as an optional permission when this provider is configured. */
  hostPermission: string;
  /** Model used when the user has not set a per-provider override. */
  defaultModel: string;
  /** Placeholder shown in the key field. */
  keyPlaceholder: string;
  buildRequest(input: ProviderRequestInput): ProviderRequest;
}

export const ANTHROPIC_VERSION = '2023-06-01';

const anthropic: ProviderAdapter = {
  id: 'anthropic',
  label: 'Anthropic',
  apiBaseUrl: 'https://api.anthropic.com',
  hostPermission: 'https://api.anthropic.com/*',
  defaultModel: DEFAULT_MODEL,
  keyPlaceholder: 'sk-ant-…',
  buildRequest({ apiKey, model, prompt, maxTokens, schema }) {
    return {
      url: 'https://api.anthropic.com/v1/messages',
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': ANTHROPIC_VERSION,
        'anthropic-dangerous-direct-browser-access': 'true',
      },
      body: {
        model,
        max_tokens: maxTokens,
        messages: [{ role: 'user', content: prompt }],
        ...(schema
          ? { output_config: { format: { type: 'json_schema', schema } } }
          : {}),
      },
    };
  },
};

const openai: ProviderAdapter = {
  id: 'openai',
  label: 'OpenAI',
  apiBaseUrl: 'https://api.openai.com',
  hostPermission: 'https://api.openai.com/*',
  defaultModel: 'gpt-4o',
  keyPlaceholder: 'sk-…',
  buildRequest({ apiKey, model, prompt, maxTokens, schema }) {
    return {
      url: 'https://api.openai.com/v1/chat/completions',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: {
        model,
        max_tokens: maxTokens,
        messages: [{ role: 'user', content: prompt }],
        ...(schema
          ? {
              response_format: {
                type: 'json_schema',
                json_schema: { name: 'prospect_brief', schema, strict: true },
              },
            }
          : {}),
      },
    };
  },
};

const google: ProviderAdapter = {
  id: 'google',
  label: 'Google (Gemini)',
  apiBaseUrl: 'https://generativelanguage.googleapis.com',
  hostPermission: 'https://generativelanguage.googleapis.com/*',
  defaultModel: 'gemini-2.5-flash',
  keyPlaceholder: 'AIza…',
  buildRequest({ apiKey, model, prompt, maxTokens, schema }) {
    return {
      url: `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
      headers: {
        'content-type': 'application/json',
        // Header, never the ?key= query parameter: URLs land in
        // logs and error surfaces, headers do not.
        'x-goog-api-key': apiKey,
      },
      body: {
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          maxOutputTokens: maxTokens,
          responseMimeType: 'application/json',
          // Gemini's responseSchema is an OpenAPI subset, not
          // the brief JSON schema itself; the translation is
          // ak-002's wiring work. The schema is accepted in
          // the input now so the interface does not change.
          ...(schema ? { responseSchema: schema } : {}),
        },
      },
    };
  },
};

export const PROVIDERS: Record<ProviderId, ProviderAdapter> = {
  anthropic,
  openai,
  google,
};

export const PROVIDER_IDS = Object.keys(PROVIDERS) as ProviderId[];

/** The provider existing users and fresh installs start on: today's. */
export const DEFAULT_PROVIDER: ProviderId = 'anthropic';

export function getProvider(id: ProviderId): ProviderAdapter {
  return PROVIDERS[id];
}

export function isProviderId(value: unknown): value is ProviderId {
  return value === 'anthropic' || value === 'openai' || value === 'google';
}
