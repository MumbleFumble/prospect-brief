import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BRIEF_JSON_SCHEMA,
  generateBriefWithSignals,
  type Brief,
  type SalvageDeps,
} from './brief';
import { PROVIDERS, toGeminiSchema, type ProviderId } from './providers';
import { regenerateBriefSection, validateSectionResponse } from './regenerate';
import type { PageSignals } from './types';

/**
 * Generation through the active provider (ak-002). All
 * fetches are MOCKED — no live API keys exist in this
 * environment; what is proven here is routing (only the
 * active provider's endpoint, only its key), response-shape
 * parsing, the shared validation/salvage path, error
 * surfacing, and the absence of any cross-provider fallback.
 */
const SENTINEL = 'SENTINEL-KEY-7f3a9-DO-NOT-LEAK';

const SIGNALS: PageSignals = {
  dom: {
    url: 'https://example.com/',
    title: 'Example',
    metaDescription: null,
    generator: null,
    visibleText: 'We sell widgets.',
    ogTags: {},
    scriptSrcs: [],
    linkHrefs: [],
    cookieNames: [],
  },
  mainWorld: null,
  collectedAt: 0,
};

const VALID_TEXT = JSON.stringify({
  overview: 'Example sells widgets.',
  overviewRefs: [0],
  talkingPoints: [{ point: 'Ask about widgets.', sourceRefs: [0] }],
});

interface RecordedCall {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function providerResponse(provider: ProviderId, text: string, finish?: string) {
  if (provider === 'openai') {
    return {
      choices: [{ message: { content: text }, finish_reason: finish ?? 'stop' }],
    };
  }
  if (provider === 'google') {
    return {
      candidates: [
        { content: { parts: [{ text }] }, finishReason: finish ?? 'STOP' },
      ],
    };
  }
  return { content: [{ type: 'text', text }], stop_reason: finish ?? 'end_turn' };
}

/** A fetch mock that answers every call with the provider's response shape. */
function mockProviderFetch(provider: ProviderId, texts: string[], finishes?: string[]) {
  const calls: RecordedCall[] = [];
  const queue = [...texts];
  const fetchFn = vi.fn(async (url: string, init: { headers: Record<string, string>; body: string }) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    const text = queue.shift();
    if (text === undefined) throw new Error('mock exhausted');
    return {
      ok: true,
      json: async () => providerResponse(provider, text, finishes?.[calls.length - 1]),
      text: async () => '',
    };
  });
  vi.stubGlobal('fetch', fetchFn);
  return { calls, fetchFn };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('generation through the active provider (ak-002)', () => {
  it('OpenAI full generation: only the OpenAI endpoint, only its key, parsed + validated', async () => {
    const { calls } = mockProviderFetch('openai', [VALID_TEXT]);
    const result = await generateBriefWithSignals(
      'KEY-O', 'gpt-4o', SIGNALS, [], [], null, null, 'standard', undefined, 'openai',
    );
    expect(result.validation.valid).toBe(true);
    expect(result.brief.overview).toContain('Example sells widgets');
    expect(result.attemptOutcome).toBe('clean');
    expect(result.stopReason).toBe('end_turn'); // 'stop' normalised
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://api.openai.com/v1/chat/completions');
    expect(calls[0].headers.authorization).toBe('Bearer KEY-O');
    expect(JSON.stringify(calls[0])).not.toContain('api.anthropic.com');
    expect(JSON.stringify(calls[0])).not.toContain('generativelanguage');
  });

  it('Google full generation: Gemini endpoint + header key, responseSchema translated, parsed + validated', async () => {
    const { calls } = mockProviderFetch('google', [VALID_TEXT]);
    const result = await generateBriefWithSignals(
      'KEY-G', 'gemini-2.5-flash', SIGNALS, [], [], null, null, 'standard', undefined, 'google',
    );
    expect(result.validation.valid).toBe(true);
    expect(result.attemptOutcome).toBe('clean');
    expect(result.stopReason).toBe('end_turn'); // 'STOP' normalised
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent',
    );
    expect(calls[0].headers['x-goog-api-key']).toBe('KEY-G');
    expect(calls[0].url).not.toContain('KEY-G');
    const config = (calls[0].body as { generationConfig: Record<string, unknown> }).generationConfig;
    const schemaJson = JSON.stringify(config.responseSchema);
    expect(schemaJson).not.toContain('additionalProperties');
    expect((config.responseSchema as { type?: string }).type).toBe('OBJECT');
  });

  it('OpenAI per-section regeneration goes to the OpenAI endpoint and merges', async () => {
    const { calls } = mockProviderFetch('openai', [
      JSON.stringify({ overview: 'New overview.', overviewRefs: [], overviewStackRefs: [], overviewBasis: 'site' }),
    ]);
    const existing = {
      schemaVersion: 2,
      overview: 'Old overview.',
      overviewRefs: [],
      overviewStackRefs: [],
      overviewBasis: 'site',
      talkingPoints: [{ point: 'Ask about widgets.', sourceRefs: [] }],
      risks: [],
      opportunities: [],
    } as unknown as Brief;
    const result = await regenerateBriefSection(
      'KEY-O', 'gpt-4o', existing, 'overview', SIGNALS, [], [], null, null, undefined, 'openai',
    );
    expect(result.brief.overview).toBe('New overview.');
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://api.openai.com/v1/chat/completions');
    expect(calls[0].headers.authorization).toBe('Bearer KEY-O');
  });

  it('Google salvage: a truncated MAX_TOKENS response is completed via Google section calls', async () => {
    const truncated =
      '{"overview":"Kept overview.","overviewRefs":[],"overviewStackRefs":[],"overviewBasis":"site","risks":[],"opportunities":[],"talkingPoints":[{"point":"Cut off mid';
    const { calls } = mockProviderFetch(
      'google',
      [truncated, JSON.stringify({ talkingPoints: [{ point: 'Recovered point.', sourceRefs: [] }] })],
      ['MAX_TOKENS', 'STOP'],
    );
    const deps: SalvageDeps = {
      regenerateSection: (apiKey, model, existing, section, signals, detections, news, seller, hiring, mode, provider) =>
        regenerateBriefSection(apiKey, model, existing, section, signals, detections, news, seller, hiring, mode, provider),
      validateSection: (section, raw) => {
        const v = validateSectionResponse(section, raw);
        return { valid: v.valid, value: v.value ?? undefined };
      },
    };
    const result = await generateBriefWithSignals(
      'KEY-G', 'gemini-2.5-flash', SIGNALS, [], [], null, null, 'standard', deps, 'google',
    );
    expect(result.attemptOutcome).toBe('salvaged');
    expect(result.brief.overview).toBe('Kept overview.');
    expect(result.brief.talkingPoints[0].point).toBe('Recovered point.');
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.url.startsWith('https://generativelanguage.googleapis.com/')).toBe(true);
      expect(call.headers['x-goog-api-key']).toBe('KEY-G');
    }
  });

  it.each(['anthropic', 'openai', 'google'] as ProviderId[])(
    '%s HTTP error: surfaces provider + status, never the sentinel key, and NO other provider is tried',
    async (provider) => {
      const calls: string[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => {
          calls.push(url);
          return {
            ok: false,
            status: 401,
            json: async () => ({}),
            text: async () => 'authentication_error',
          };
        }),
      );
      const thrown = await generateBriefWithSignals(
        SENTINEL, 'model-x', SIGNALS, [], [], null, null, 'standard', undefined, provider,
      ).catch((e: unknown) => e);
      expect(thrown).toBeInstanceOf(Error);
      const message = (thrown as Error).message;
      expect(message).toContain(PROVIDERS[provider].label);
      expect(message).toContain('401');
      expect(message).not.toContain(SENTINEL);
      // Attempt + the one named fallback — both to the SAME
      // provider; no cross-provider fallback, ever.
      expect(calls).toHaveLength(2);
      for (const url of calls) expect(url.startsWith(PROVIDERS[provider].apiBaseUrl)).toBe(true);
    },
  );

  it.each(['anthropic', 'openai', 'google'] as ProviderId[])(
    '%s missing key: the named error fires before any request is built or sent',
    async (provider) => {
      const fetchFn = vi.fn(async () => {
        throw new Error('fetch must not be called');
      });
      vi.stubGlobal('fetch', fetchFn);
      await expect(
        generateBriefWithSignals('', 'model-x', SIGNALS, [], [], null, null, 'standard', undefined, provider),
      ).rejects.toThrow(`No ${PROVIDERS[provider].label} API key set`);
      expect(fetchFn).not.toHaveBeenCalled();
    },
  );
});

describe('toGeminiSchema (ak-002)', () => {
  it('translates the derived brief schema into the Gemini subset', () => {
    const translated = toGeminiSchema(BRIEF_JSON_SCHEMA) as Record<string, unknown>;
    const json = JSON.stringify(translated);
    expect(json).not.toContain('additionalProperties');
    expect(json).not.toContain('$schema');
    expect(translated.type).toBe('OBJECT');
    const props = translated.properties as Record<string, Record<string, unknown>>;
    expect(props.talkingPoints.type).toBe('ARRAY');
    expect((props.talkingPoints.items as Record<string, unknown>).type).toBe('OBJECT');
    expect(translated.required).toEqual(
      expect.arrayContaining(['overview', 'talkingPoints']),
    );
  });

  it('maps a JSON-schema type array to a single type plus nullable', () => {
    expect(toGeminiSchema({ type: ['string', 'null'] })).toEqual({
      type: 'STRING',
      nullable: true,
    });
  });
});
