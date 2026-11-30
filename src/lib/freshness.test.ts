import { describe, expect, it } from 'vitest';
import type { SignalSnapshot } from './accounts';
import type { Brief } from './brief';
import {
  briefFreshnessOf,
  freshnessRecordOf,
  freshnessVerdict,
  isStale,
  signalSetId,
  signalSetOf,
  staleAccounts,
  stampBriefFreshness,
  type SignalInputs,
} from './freshness';
import type { HiringSignals } from './hiring';
import type { Detection, NewsItem } from './types';

const DETECTIONS: Detection[] = [
  { name: 'React', category: 'Frontend', confidence: 'high', evidence: ['react.js'] },
  { name: 'Stripe', category: 'Payments', confidence: 'high', evidence: ['js.stripe.com'] },
];

const NEWS: NewsItem[] = [
  { title: 'Acme raises $100M', link: 'https://news.example/1', source: 'TechDaily', pubDate: null },
  { title: 'Acme expands', link: 'https://news.example/2', source: null, pubDate: null },
];

const HIRING: HiringSignals = {
  board: 'greenhouse',
  boardToken: 'acme',
  totalRoles: 12,
  departments: [
    { name: 'Engineering', count: 7 },
    { name: 'Sales', count: 5 },
  ],
  topRoles: [],
};

const INPUTS: SignalInputs = { detections: DETECTIONS, news: NEWS, hiring: HIRING };

const A_BRIEF = {
  schemaVersion: 2,
  overview: 'Acme builds payments infrastructure.',
  overviewRefs: [0],
  overviewStackRefs: [0],
  overviewBasis: 'site',
  talkingPoints: [{ point: 'They raised $100M.', sourceRefs: [0], stackRefs: [], basis: 'news' }],
  risks: [],
  opportunities: [],
} as unknown as Brief;

/** A SignalSnapshot-shaped re-check: the verdict must ignore takenAt entirely. */
function snapshot(inputs: SignalInputs, takenAt: number): SignalSnapshot {
  return { takenAt, detectionQuality: 'full', ...inputs };
}

describe('signal set identity (inc-044)', () => {
  it('reduces inputs to detection names, news links and the hiring shape', () => {
    expect(signalSetOf(INPUTS)).toEqual({
      detections: ['React', 'Stripe'],
      news: ['https://news.example/1', 'https://news.example/2'],
      hiring: { board: 'greenhouse', totalRoles: 12, departments: ['engineering', 'sales'] },
    });
  });

  it('is order-insensitive and duplicate-insensitive for the set collections', () => {
    const reordered: SignalInputs = {
      detections: [DETECTIONS[1], DETECTIONS[0], DETECTIONS[0]],
      news: [NEWS[1], NEWS[0]],
      hiring: { ...HIRING, departments: [HIRING.departments[1], HIRING.departments[0]] },
    };
    expect(signalSetOf(reordered)).toEqual(signalSetOf(INPUTS));
    expect(signalSetId(signalSetOf(reordered))).toBe(signalSetId(signalSetOf(INPUTS)));
  });

  it('department identity is case-insensitive, as in diffSnapshots', () => {
    const cased: SignalInputs = {
      ...INPUTS,
      hiring: {
        ...HIRING,
        departments: [
          { name: 'ENGINEERING', count: 7 },
          { name: 'sales', count: 5 },
        ],
      },
    };
    expect(signalSetId(signalSetOf(cased))).toBe(signalSetId(signalSetOf(INPUTS)));
  });
});

describe('the freshness record and its accessor', () => {
  it('stamps as stored-JSON metadata; the accessor reads it back', () => {
    const brief = stampBriefFreshness(structuredClone(A_BRIEF), INPUTS);
    const record = briefFreshnessOf(brief);
    expect(record).toEqual(freshnessRecordOf(INPUTS));
    expect(record?.signalId).toMatch(/^sig-[0-9a-f]{8}$/);
    expect(brief.schemaVersion).toBe(2);
  });

  it('a legacy brief without the record reads freshness-unknown (null)', () => {
    expect(briefFreshnessOf(A_BRIEF)).toBeNull();
  });

  it('a malformed record reads as unknown, not a crash', () => {
    const odd = { ...A_BRIEF, freshness: { signalId: 42 } } as unknown as Brief;
    expect(briefFreshnessOf(odd)).toBeNull();
  });
});

describe('freshnessVerdict — set difference only, never timestamps', () => {
  const brief = stampBriefFreshness(structuredClone(A_BRIEF), INPUTS);
  const T0 = 1_700_000_000_000;

  it('identical set at a wildly later timestamp → fresh (not stale)', () => {
    const later = snapshot(INPUTS, T0 + 10 * 365 * 24 * 3600 * 1000);
    expect(freshnessVerdict(brief, later)).toBe('fresh');
    expect(isStale(brief, later)).toBe(false);
  });

  it('identical set, reordered, same instant → fresh', () => {
    const reordered = snapshot(
      { detections: [DETECTIONS[1], DETECTIONS[0]], news: [NEWS[1], NEWS[0]], hiring: HIRING },
      T0,
    );
    expect(freshnessVerdict(brief, reordered)).toBe('fresh');
  });

  it('a headline retitled under the SAME link is the same set → fresh (identity by link)', () => {
    const retitled = snapshot(
      {
        ...INPUTS,
        news: NEWS.map((n) => ({ ...n, title: `${n.title} (updated)` })),
      },
      T0 + 1000,
    );
    expect(freshnessVerdict(brief, retitled)).toBe('fresh');
  });

  it('tech added → stale, even at the same instant', () => {
    const added = snapshot(
      {
        ...INPUTS,
        detections: [
          ...DETECTIONS,
          { name: 'Kubernetes', category: 'Infra', confidence: 'high', evidence: ['k8s'] },
        ],
      },
      T0,
    );
    expect(freshnessVerdict(brief, added)).toBe('stale');
    expect(isStale(brief, added)).toBe(true);
  });

  it('tech removed → stale', () => {
    const removed = snapshot({ ...INPUTS, detections: [DETECTIONS[0]] }, T0 + 1000);
    expect(freshnessVerdict(brief, removed)).toBe('stale');
  });

  it('news added (a new link) → stale', () => {
    const added = snapshot(
      {
        ...INPUTS,
        news: [
          ...NEWS,
          { title: 'Acme IPO filing', link: 'https://news.example/3', source: null, pubDate: null },
        ],
      },
      T0 + 1000,
    );
    expect(freshnessVerdict(brief, added)).toBe('stale');
  });

  it('hiring changed (role total) → stale; hiring appearing where none was → stale', () => {
    const grew = snapshot({ ...INPUTS, hiring: { ...HIRING, totalRoles: 20 } }, T0 + 1000);
    expect(freshnessVerdict(brief, grew)).toBe('stale');
    const noHiringBrief = stampBriefFreshness(structuredClone(A_BRIEF), { ...INPUTS, hiring: null });
    expect(freshnessVerdict(noHiringBrief, snapshot(INPUTS, T0 + 1000))).toBe('stale');
    expect(freshnessVerdict(noHiringBrief, snapshot({ ...INPUTS, hiring: null }, T0 + 1000))).toBe(
      'fresh',
    );
  });

  it('a legacy brief is unknown — neither stale nor fresh', () => {
    expect(freshnessVerdict(A_BRIEF, snapshot(INPUTS, T0))).toBe('unknown');
    expect(isStale(A_BRIEF, snapshot(INPUTS, T0))).toBe(false);
  });
});

describe('staleAccounts — the regenerate-all-stale selection seam (inc-045)', () => {
  const snap = (inputs: SignalInputs, takenAt = 1): SignalSnapshot => ({
    takenAt,
    detectionQuality: 'full',
    ...inputs,
  });
  const CHANGED: SignalInputs = {
    ...INPUTS,
    detections: [
      ...DETECTIONS,
      { name: 'Kubernetes', category: 'Infra', confidence: 'high', evidence: ['k8s'] },
    ],
  };
  const stamped = () => stampBriefFreshness(structuredClone(A_BRIEF), INPUTS);

  const staleAcct = { domain: 'stale.com', brief: stamped(), snapshots: [snap(CHANGED)] };
  const freshAcct = { domain: 'fresh.com', brief: stamped(), snapshots: [snap(INPUTS)] };
  const legacyAcct = { domain: 'legacy.com', brief: structuredClone(A_BRIEF), snapshots: [snap(CHANGED)] };
  const noSnapAcct = { domain: 'nosnap.com', brief: stamped(), snapshots: [] as SignalSnapshot[] };
  const noBriefAcct = { domain: 'nobrief.com', brief: null, snapshots: [snap(CHANGED)] };
  const recoveredAcct = {
    domain: 'recovered.com',
    brief: stamped(),
    snapshots: [snap(CHANGED, 1), snap(INPUTS, 2)],
  };

  it('returns exactly the stale accounts — fresh, unknown, no-snapshot and no-brief excluded', () => {
    const all = [staleAcct, freshAcct, legacyAcct, noSnapAcct, noBriefAcct, recoveredAcct];
    const result = staleAccounts(all);
    expect(result).toEqual([staleAcct]);
    expect(result[0]).toBe(staleAcct);
  });

  it('the LATEST snapshot governs: changed-then-recovered is not stale', () => {
    expect(staleAccounts([recoveredAcct])).toEqual([]);
    const regressed = {
      domain: 'regressed.com',
      brief: stamped(),
      snapshots: [snap(INPUTS, 1), snap(CHANGED, 2)],
    };
    expect(staleAccounts([regressed])).toEqual([regressed]);
  });
});
