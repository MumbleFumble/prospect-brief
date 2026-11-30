import { describe, expect, it, vi } from 'vitest';
import type { Brief } from './brief';
import { regenerateBriefSection } from './regenerate';
import type { Detection, NewsItem, PageSignals } from './types';

/**
 * AUDIT EVIDENCE (opt-001, scope 3 — verdict only, NO fix):
 * can a second paid generation for the same account + mode +
 * section fire while one is already in flight?
 *
 * This test demonstrates the library-layer fact: two
 * CONCURRENT regenerateBriefSection calls for the same brief
 * + section BOTH reach the Anthropic API — there is no
 * in-flight dedupe in the library, in the background message
 * handlers, or (beyond a post-render disabled attribute) in
 * the panel callbacks. The traced paths are in the opt-001
 * report. When the opt-002 fix lands, THIS TEST MUST BE
 * UPDATED to assert the new guarded behaviour — it pins the
 * audited behaviour deliberately, as evidence.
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

describe('duplicate-call audit evidence (opt-001)', () => {
  it('two concurrent regenerations of the same section BOTH reach the API (no in-flight dedupe)', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const fetchFn = vi.fn(async () => {
      await gate; // hold every call in flight until both have fired
      return {
        ok: true,
        json: async () => ({
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                risks: [{ point: 'New risk.', sourceRefs: [0], stackRefs: [], basis: 'news' }],
              }),
            },
          ],
          stop_reason: 'end_turn',
        }),
        text: async () => '',
      };
    });
    vi.stubGlobal('fetch', fetchFn);

    const first = regenerateBriefSection('key', 'model', EXISTING, 'risks', signals, detections, news);
    const second = regenerateBriefSection('key', 'model', EXISTING, 'risks', signals, detections, news);
    release();
    const [a, b] = await Promise.all([first, second]);

    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(a.brief.risks[0].point).toBe('New risk.');
    expect(b.brief.risks[0].point).toBe('New risk.');
    vi.unstubAllGlobals();
  });
});
