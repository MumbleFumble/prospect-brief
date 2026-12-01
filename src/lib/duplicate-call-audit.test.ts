import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateBriefWithSignals, type Brief } from './brief';
import { regenerateBriefSection } from './regenerate';
import type { Detection, NewsItem, PageSignals } from './types';

/**
 * GUARD (opt-002 — this file began as the opt-001 audit
 * evidence and is updated, as its header required, now that
 * the fix has landed): concurrent generation requests for
 * the same account + kind + section + mode must result in
 * exactly ONE paid API call; the duplicate joins the
 * in-flight result. Different sections/modes are independent
 * keys, and a failed generation clears its key so a retry
 * can run.
 */

const signals: PageSignals = {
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

const detections: Detection[] = [];
const news: NewsItem[] = [{ title: 'T', link: 'https://n.example/1', source: null, pubDate: null }];

const EXISTING = {
  schemaVersion: 2,
  overview: 'Example sells widgets.',
  overviewRefs: [],
  overviewStackRefs: [],
  overviewBasis: 'site',
  talkingPoints: [{ point: 'Ask about widgets.', sourceRefs: [0], stackRefs: [], basis: 'news' }],
  risks: [],
  opportunities: [],
} as unknown as Brief;

const RISKS_TEXT = JSON.stringify({
  risks: [{ point: 'New risk.', sourceRefs: [0], stackRefs: [], basis: 'news' }],
});
const OPPORTUNITIES_TEXT = JSON.stringify({
  opportunities: [{ point: 'New opening.', sourceRefs: [0], stackRefs: [], basis: 'news' }],
});
const FULL_TEXT = JSON.stringify({
  overview: 'Example sells widgets.',
  overviewRefs: [0],
  talkingPoints: [{ point: 'Ask about widgets.', sourceRefs: [0] }],
});

/** A fetch stub that holds every call in flight until released, keyed by response text queue. */
function gatedFetch(texts: string[]) {
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  let i = 0;
  const fetchFn = vi.fn(async () => {
    const text = texts[Math.min(i++, texts.length - 1)];
    await gate;
    return {
      ok: true,
      json: async () => ({
        content: [{ type: 'text', text }],
        stop_reason: 'end_turn',
      }),
      text: async (): Promise<string> => '',
    };
  });
  vi.stubGlobal('fetch', fetchFn);
  return { fetchFn, release: () => release() };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('in-flight dedupe guard (opt-002)', () => {
  it('two concurrent regenerations of the same section make exactly ONE API call; both callers get the brief', async () => {
    const { fetchFn, release } = gatedFetch([RISKS_TEXT]);
    const first = regenerateBriefSection('key', 'model', EXISTING, 'risks', signals, detections, news);
    const second = regenerateBriefSection('key', 'model', EXISTING, 'risks', signals, detections, news);
    release();
    const [a, b] = await Promise.all([first, second]);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(a.brief.risks[0].point).toBe('New risk.');
    expect(b.brief.risks[0].point).toBe('New risk.');
  });

  it('two concurrent FULL generations for the same account + mode make exactly ONE API call', async () => {
    const { fetchFn, release } = gatedFetch([FULL_TEXT]);
    const first = generateBriefWithSignals('key', 'model', signals, detections, news, null, null, 'executive');
    const second = generateBriefWithSignals('key', 'model', signals, detections, news, null, null, 'executive');
    release();
    const [a, b] = await Promise.all([first, second]);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(a.brief.overview).toBe('Example sells widgets.');
    expect(b.brief.overview).toBe('Example sells widgets.');
  });

  it('a concurrent request for a DIFFERENT section is not blocked (independent keys)', async () => {
    const { fetchFn, release } = gatedFetch([RISKS_TEXT, OPPORTUNITIES_TEXT]);
    const risks = regenerateBriefSection('key', 'model', EXISTING, 'risks', signals, detections, news);
    const opps = regenerateBriefSection(
      'key',
      'model',
      EXISTING,
      'opportunities',
      signals,
      detections,
      news,
    );
    release();
    const [r, o] = await Promise.all([risks, opps]);
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(r.brief.risks[0].point).toBe('New risk.');
    expect(o.brief.opportunities[0].point).toBe('New opening.');
  });

  it('a concurrent FULL generation in a DIFFERENT mode is not blocked', async () => {
    const { fetchFn, release } = gatedFetch([FULL_TEXT, FULL_TEXT]);
    const exec = generateBriefWithSignals('key', 'model', signals, detections, news, null, null, 'executive');
    const std = generateBriefWithSignals('key', 'model', signals, detections, news, null, null, 'standard');
    release();
    await Promise.all([exec, std]);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('after a FAILED generation the same key can be retried (registry cleared on failure)', async () => {
    let calls = 0;
    const fetchFn = vi.fn(async () => {
      calls += 1;
      if (calls <= 2) {
        return { ok: false, status: 500, json: async () => ({}), text: async (): Promise<string> => 'boom' };
      }
      return {
        ok: true,
        json: async () => ({
          content: [{ type: 'text', text: RISKS_TEXT }],
          stop_reason: 'end_turn',
        }),
        text: async (): Promise<string> => '',
      };
    });
    vi.stubGlobal('fetch', fetchFn);
    // The first logical generation fails: the section
    // regenerator's internal attempt loop makes 2 API calls
    // (initial + one retry) and then throws — all under the
    // ONE dedupe key.
    await expect(
      regenerateBriefSection('key', 'model', EXISTING, 'risks', signals, detections, news),
    ).rejects.toThrow();
    expect(calls).toBe(2);
    // The key was cleared on failure: a fresh call runs and
    // succeeds instead of joining the dead entry.
    const retry = await regenerateBriefSection(
      'key',
      'model',
      EXISTING,
      'risks',
      signals,
      detections,
      news,
    );
    expect(retry.brief.risks[0].point).toBe('New risk.');
    expect(calls).toBe(3);
  });
});
