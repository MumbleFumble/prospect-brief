import type { Brief } from './brief';

/**
 * Brief modes (v1.0 step 2a, foundation).
 *
 * A mode changes FRAMING AND EMPHASIS ONLY (the round-3
 * sourcing rule): framing text, the order the section rules
 * are presented in, per-section instruction additions, and
 * each section's share of the FIXED output budget
 * (BRIEF_MAX_OUTPUT_TOKENS never grows; shares are fractions
 * of it). A mode may NEVER ask for a kind of fact the app
 * cannot source — the only groundable material is the website
 * text, the detected stack, the headlines and the hiring
 * signals the prompt already carries.
 *
 * The mode is recorded on newly generated briefs as metadata
 * (see stampBriefMode) — it is NOT part of BriefSchema and
 * does not change schemaVersion. A mode change means a full
 * regenerate (enforced on the regenerate paths in inc-042);
 * briefs written before modes existed carry no stamp and read
 * as mode: null.
 */
export const MODE_TABLE_VERSION = 1 as const;

export type BriefModeId = 'standard' | 'executive' | 'risk-forward';

export type ModeSectionKey = 'overview' | 'talkingPoints' | 'risks' | 'opportunities';

export interface BriefMode {
  id: BriefModeId;
  /** Display label (mode picker, brief view) — from this table, never duplicated in the UI. */
  label: string;
  /** Framing text presented before the RULES block; '' adds nothing. */
  framing: string;
  /**
   * The order the four section rules are presented in. The
   * prompt builder keeps the general rules in their fixed
   * positions and fills the four section-rule slots in this
   * order.
   */
  sectionOrder: ModeSectionKey[];
  /** Extra instruction appended to a section's rule; absent = none. */
  sectionInstructions: Partial<Record<ModeSectionKey, string>>;
  /** Each section's share of the fixed output budget; sums to 1. */
  budgetShares: Record<ModeSectionKey, number>;
}

/**
 * THE mode table — one declarative structure. `standard` is
 * today's behaviour expressed as a table entry (no framing, no
 * additions, section rules in today's order) and MUST keep
 * reproducing today's prompts byte-identically; the golden
 * prompt snapshots pin that.
 */
export const BRIEF_MODES: Record<BriefModeId, BriefMode> = {
  standard: {
    id: 'standard',
    label: 'Standard',
    framing: '',
    sectionOrder: ['talkingPoints', 'risks', 'opportunities', 'overview'],
    sectionInstructions: {},
    budgetShares: { overview: 0.25, talkingPoints: 0.4, risks: 0.175, opportunities: 0.175 },
  },
  executive: {
    id: 'executive',
    label: 'Executive',
    framing:
      'Write for a busy executive reader: lead with the commercial takeaway, keep every section tight, and prefer the few strongest points over exhaustive coverage.',
    sectionOrder: ['overview', 'opportunities', 'risks', 'talkingPoints'],
    sectionInstructions: {
      overview: 'Open with the commercial takeaway in the first sentence.',
      opportunities: 'Lead with the opening most likely to start a conversation.',
      risks: 'Name only the most material watch-out, if one is supported.',
      talkingPoints: 'Keep to the three strongest points.',
    },
    budgetShares: { overview: 0.3, talkingPoints: 0.3, risks: 0.15, opportunities: 0.25 },
  },
  'risk-forward': {
    id: 'risk-forward',
    label: 'Risk-forward',
    framing:
      'Write for a rep who needs the watch-outs before the pitch: surface risks plainly and early, and ground every claim as carefully as ever — framing changes emphasis, never the evidence bar.',
    sectionOrder: ['risks', 'overview', 'talkingPoints', 'opportunities'],
    sectionInstructions: {
      risks: 'Be specific about the supporting evidence; do not soften a supported watch-out.',
      overview: 'Acknowledge any material watch-out the risks section names.',
      talkingPoints: 'Where a point depends on a risk not materialising, say so.',
      opportunities: 'Prefer openings that reduce the named risks.',
    },
    budgetShares: { overview: 0.2, talkingPoints: 0.3, risks: 0.35, opportunities: 0.15 },
  },
};

export const DEFAULT_BRIEF_MODE: BriefModeId = 'standard';

export function getBriefMode(id: BriefModeId): BriefMode {
  return BRIEF_MODES[id];
}

/* ------------------------------------------------------------------ */
/* The mode stamp on generated briefs                                  */
/* ------------------------------------------------------------------ */

/**
 * Generation metadata recorded on a newly generated brief.
 * Deliberately NOT BriefSchema fields: stored briefs are plain
 * JSON and are not re-validated on read, so the stamp rides
 * the payload exactly as the schemaVersion stamp does, with
 * no schema change and no migration.
 */
export interface BriefModeStamp {
  mode: BriefModeId;
  modeTableVersion: number;
}

/** Record the producing mode + table version on a brief object. */
export function stampBriefMode<T extends Brief>(brief: T, mode: BriefModeId): T & BriefModeStamp {
  return Object.assign(brief, { mode, modeTableVersion: MODE_TABLE_VERSION });
}

/**
 * The mode a brief was produced with, or null for a legacy
 * (pre-modes) brief carrying no stamp — or a stamp naming a
 * mode this table does not know.
 */
export function briefModeOf(brief: Brief): BriefModeId | null {
  const mode = (brief as Partial<BriefModeStamp>).mode;
  return mode !== undefined && mode in BRIEF_MODES ? mode : null;
}

/** The mode-table version a brief was produced under, or null. */
export function briefModeTableVersionOf(brief: Brief): number | null {
  const version = (brief as Partial<BriefModeStamp>).modeTableVersion;
  return typeof version === 'number' ? version : null;
}

/**
 * The mode a token estimate should be computed for (inc-043):
 * when a brief exists, ITS stored mode governs (a legacy brief
 * estimates as standard, its effective mode); when no brief
 * exists yet, the mode selected for the next generation is
 * the honest figure.
 */
export function estimateModeFor(brief: Brief | null, selected: BriefModeId): BriefModeId {
  return brief ? (briefModeOf(brief) ?? DEFAULT_BRIEF_MODE) : selected;
}
