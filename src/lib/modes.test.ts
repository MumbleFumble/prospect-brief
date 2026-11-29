import { describe, expect, it } from 'vitest';
import type { Brief } from './brief';
import {
  BRIEF_MODES,
  MODE_TABLE_VERSION,
  briefModeOf,
  briefModeTableVersionOf,
  stampBriefMode,
  type BriefModeId,
  type ModeSectionKey,
} from './modes';

const ALL_SECTIONS: ModeSectionKey[] = ['overview', 'talkingPoints', 'risks', 'opportunities'];
const MODE_IDS = Object.keys(BRIEF_MODES) as BriefModeId[];

const A_BRIEF: Brief = {
  schemaVersion: 2,
  overview: 'Overview.',
  overviewRefs: [],
  overviewStackRefs: [],
  overviewBasis: 'site',
  talkingPoints: [{ point: 'Point.', sourceRefs: [], stackRefs: [], basis: 'news' }],
  risks: [],
  opportunities: [],
};

describe('the mode table (inc-041)', () => {
  it('ships standard plus two framing-distinct modes; Displacement is NOT in the table (Q1: deferred to v1.1)', () => {
    expect(MODE_IDS).toEqual(['standard', 'executive', 'risk-forward']);
    expect((BRIEF_MODES as Record<string, unknown>).displacement).toBeUndefined();
  });

  it('every mode: sectionOrder is a permutation of the four sections', () => {
    for (const id of MODE_IDS) {
      expect([...BRIEF_MODES[id].sectionOrder].sort()).toEqual([...ALL_SECTIONS].sort());
    }
  });

  it('every mode: budget shares sum to 1 (fractions of the FIXED budget)', () => {
    for (const id of MODE_IDS) {
      const sum = Object.values(BRIEF_MODES[id].budgetShares).reduce((a, b) => a + b, 0);
      expect(Math.abs(sum - 1)).toBeLessThan(1e-9);
    }
  });

  it('standard is today expressed as a table entry: no framing, no additions, today\'s order', () => {
    expect(BRIEF_MODES.standard.framing).toBe('');
    expect(BRIEF_MODES.standard.sectionInstructions).toEqual({});
    expect(BRIEF_MODES.standard.sectionOrder).toEqual([
      'talkingPoints',
      'risks',
      'opportunities',
      'overview',
    ]);
  });

  it('non-standard modes are framing-distinct: framing text and at least one instruction addition', () => {
    for (const id of ['executive', 'risk-forward'] as const) {
      expect(BRIEF_MODES[id].framing.length).toBeGreaterThan(0);
      expect(Object.keys(BRIEF_MODES[id].sectionInstructions).length).toBeGreaterThan(0);
      expect(BRIEF_MODES[id].sectionOrder).not.toEqual(BRIEF_MODES.standard.sectionOrder);
    }
  });
});

describe('the mode stamp (inc-041)', () => {
  it('a legacy brief without the stamp reads mode: null and version: null', () => {
    expect(briefModeOf(A_BRIEF)).toBeNull();
    expect(briefModeTableVersionOf(A_BRIEF)).toBeNull();
  });

  it('a stamped brief reads back its mode and the table version', () => {
    const stamped = stampBriefMode(structuredClone(A_BRIEF), 'executive');
    expect(briefModeOf(stamped)).toBe('executive');
    expect(briefModeTableVersionOf(stamped)).toBe(MODE_TABLE_VERSION);
    expect(MODE_TABLE_VERSION).toBe(1);
    // The stamp does not touch the schema version.
    expect(stamped.schemaVersion).toBe(2);
  });

  it('an unknown stamped mode reads as null (no crash, no invention)', () => {
    const odd = { ...A_BRIEF, mode: 'displacement', modeTableVersion: 1 } as unknown as Brief;
    expect(briefModeOf(odd)).toBeNull();
  });
});
