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
 * ak-001 built the registry and key storage; ak-002 wired
 * generation through it: callProvider below executes the
 * adapter's request, and the brief/section/salvage paths run
 * through the ACTIVE provider. The Anthropic adapter's
 * request stays fixture-pinned byte-for-byte against the
 * original callAnthropic, which remains the Anthropic path.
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
          // Gemini's responseSchema is an OpenAPI subset:
          // the derived JSON schema is translated by
          // toGeminiSchema (ak-002) — the schema-v2 contract
          // itself does not change.
          ...(schema ? { responseSchema: toGeminiSchema(schema) } : {}),
        },
      },
    };
  },
};

/**
 * Translate a JSON schema into Gemini's OpenAPI-subset
 * Schema shape (ak-002): only the subset's keys survive
 * (additionalProperties, $schema, defaults and the size
 * constraints the Anthropic transform already strips are
 * dropped), type values become Gemini's uppercase enum
 * names, and a JSON-schema type array (['string','null'])
 * becomes the single type plus nullable: true. Structure —
 * properties, required, items, nesting — is preserved.
 */
const GEMINI_SCHEMA_KEYS = new Set([
  'type',
  'format',
  'description',
  'enum',
  'items',
  'properties',
  'required',
  'nullable',
  'anyOf',
]);

export function toGeminiSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(toGeminiSchema);
  if (node === null || typeof node !== 'object') return node;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (!GEMINI_SCHEMA_KEYS.has(key)) continue;
    if (key === 'type') {
      if (typeof value === 'string') {
        out.type = value.toUpperCase();
      } else if (Array.isArray(value)) {
        const nonNull = value.filter((t) => t !== 'null');
        if (nonNull.length > 0) out.type = String(nonNull[0]).toUpperCase();
        if (value.includes('null')) out.nullable = true;
      }
      continue;
    }
    if (key === 'properties' && value !== null && typeof value === 'object') {
      const props: Record<string, unknown> = {};
      for (const [name, sub] of Object.entries(value as Record<string, unknown>)) {
        props[name] = toGeminiSchema(sub);
      }
      out.properties = props;
      continue;
    }
    out[key] = toGeminiSchema(value);
  }
  return out;
}

/** The named missing-key error for a provider — names the provider, never any key material. */
export function missingKeyError(provider: ProviderId): Error {
  return new Error(
    `No ${getProvider(provider).label} API key set. Open the extension options to add one.`,
  );
}

export interface ProviderCallResult {
  text: string;
  stopReason: string | null;
}

/**
 * Execute one generation call against a provider (ak-002):
 * build via the adapter, fetch, parse that provider's
 * response shape into { text, stopReason }, with stop
 * reasons normalised to the Anthropic vocabulary the
 * classifier speaks ('max_tokens' / 'end_turn'). Errors name
 * the provider and the HTTP status — never the key. There
 * is NO fallback to another provider anywhere in this layer.
 */
export async function callProvider(
  provider: ProviderId,
  apiKey: string,
  model: string,
  prompt: string,
  maxTokens: number,
  schema?: Record<string, unknown>,
): Promise<ProviderCallResult> {
  const adapter = getProvider(provider);
  const req = adapter.buildRequest({ apiKey, model, prompt, maxTokens, schema });
  const res = await fetch(req.url, {
    method: 'POST',
    headers: req.headers,
    body: JSON.stringify(req.body),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`${adapter.label} API error: HTTP ${res.status} ${body.slice(0, 200)}`);
  }
  const data = (await res.json()) as Record<string, unknown>;
  const noText = () => new Error(`${adapter.label} returned no text content.`);
  if (provider === 'anthropic') {
    const content = data.content as Array<{ type?: string; text?: string }> | undefined;
    const text = content?.find((b) => b.type === 'text')?.text;
    if (!text) throw noText();
    return { text, stopReason: (data.stop_reason as string | null) ?? null };
  }
  if (provider === 'openai') {
    const choices = data.choices as
      | Array<{ message?: { content?: string }; finish_reason?: string | null }>
      | undefined;
    const text = choices?.[0]?.message?.content;
    if (!text) throw noText();
    const finish = choices?.[0]?.finish_reason ?? null;
    return {
      text,
      stopReason: finish === 'length' ? 'max_tokens' : finish === 'stop' ? 'end_turn' : finish,
    };
  }
  const candidates = data.candidates as
    | Array<{ content?: { parts?: Array<{ text?: string }> }; finishReason?: string | null }>
    | undefined;
  const parts = candidates?.[0]?.content?.parts ?? [];
  const text = parts.map((p) => p.text ?? '').join('');
  if (!text) throw noText();
  const finish = candidates?.[0]?.finishReason ?? null;
  return {
    text,
    stopReason: finish === 'MAX_TOKENS' ? 'max_tokens' : finish === 'STOP' ? 'end_turn' : finish,
  };
}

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
