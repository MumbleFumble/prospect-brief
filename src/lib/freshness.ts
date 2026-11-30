import type { SignalSnapshot } from './accounts';
import type { Brief } from './brief';
import type { HiringSignals } from './hiring';
import type { Detection, NewsItem } from './types';

/**
 * Brief freshness (v1.0 step 3a, inc-044): every full
 * generation records the SIGNAL SET it was built from, and a
 * pure check can later say whether a brief is stale against a
 * fresh signal snapshot.
 *
 * Governing rules (round-3 plan, non-negotiable):
 * - Stale = the signal SET differs — never timestamps. A
 *   re-check at a later time with an identical set is NOT
 *   stale; a same-instant check with a different set IS.
 * - Staleness clears only on a full regenerate (which
 *   re-records the set from its own inputs). Per-section and
 *   batch regenerate do NOT re-read the full signal set and
 *   must leave the record untouched.
 *
 * The signal set's identity notions are ALIGNED with
 * watch.ts diffSnapshots (not invented anew): detections are
 * identified by NAME (a set), news items by LINK (a set),
 * hiring by its shape — board, total open-role count, and
 * department names (compared lowercased there, so lowercased
 * here). diffSnapshots' hiring DELTA threshold is an
 * event-noise choice, not identity, so the set records the
 * exact total. Top-role titles are excluded, as in
 * diffSnapshots: they churn without changing the shape.
 *
 * The record follows the inc-041 mode-stamp pattern: metadata
 * on the stored-JSON payload, NOT a BriefSchema field — no
 * schemaVersion change, the model is never asked for it, and
 * legacy briefs without the record read as freshness-unknown.
 */

/** The signal-bearing inputs, as generation receives them / a snapshot carries them. */
export interface SignalInputs {
  detections: Detection[];
  news: NewsItem[];
  hiring: HiringSignals | null;
}

/** Canonical, order-insensitive reduction of a signal input set. */
export interface SignalSet {
  /** Sorted unique detection names. */
  detections: string[];
  /** Sorted unique news links. */
  news: string[];
  /** Hiring shape, or null when no board was read. */
  hiring: { board: string; totalRoles: number; departments: string[] } | null;
}

export interface BriefFreshness {
  signalSet: SignalSet;
  /** Stable ID of the canonical set (FNV-1a over its JSON). */
  signalId: string;
}

interface BriefFreshnessStamp {
  freshness?: BriefFreshness;
}

function sortedUnique(values: string[]): string[] {
  return [...new Set(values)].sort();
}

/** Reduce generation inputs (or a SignalSnapshot) to the canonical signal set. */
export function signalSetOf(inputs: SignalInputs): SignalSet {
  return {
    detections: sortedUnique(inputs.detections.map((d) => d.name)),
    news: sortedUnique(inputs.news.map((n) => n.link)),
    hiring: inputs.hiring
      ? {
          board: inputs.hiring.board,
          totalRoles: inputs.hiring.totalRoles,
          departments: sortedUnique(inputs.hiring.departments.map((d) => d.name.toLowerCase())),
        }
      : null,
  };
}

/** Stable ID for a canonical signal set. An identity string, not a security hash. */
export function signalSetId(set: SignalSet): string {
  const json = JSON.stringify(set);
  let hash = 0x811c9dc5;
  for (let i = 0; i < json.length; i++) {
    hash ^= json.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `sig-${(hash >>> 0).toString(16).padStart(8, '0')}`;
}

/** The freshness record for a set of generation inputs. */
export function freshnessRecordOf(inputs: SignalInputs): BriefFreshness {
  const signalSet = signalSetOf(inputs);
  return { signalSet, signalId: signalSetId(signalSet) };
}

/** Stamp the freshness record onto a produced brief (mode-stamp pattern). */
export function stampBriefFreshness(brief: Brief, inputs: SignalInputs): Brief {
  return Object.assign(brief, { freshness: freshnessRecordOf(inputs) } satisfies BriefFreshnessStamp);
}

/**
 * The brief's freshness record, or null when the brief has
 * none (a legacy brief) or it is malformed — freshness-unknown.
 */
export function briefFreshnessOf(brief: Brief): BriefFreshness | null {
  const record = (brief as Partial<BriefFreshnessStamp>).freshness;
  if (
    !record ||
    typeof record.signalId !== 'string' ||
    !record.signalSet ||
    !Array.isArray(record.signalSet.detections) ||
    !Array.isArray(record.signalSet.news)
  ) {
    return null;
  }
  return record;
}

export type FreshnessVerdict = 'fresh' | 'stale' | 'unknown';

/**
 * The stale check — SET DIFFERENCE ONLY. Timestamps are never
 * consulted (the inputs carry none into the comparison: a
 * SignalSnapshot's takenAt is simply not read). A legacy
 * brief with no record is 'unknown' — neither fresh nor stale.
 */
export function freshnessVerdict(brief: Brief, current: SignalInputs): FreshnessVerdict {
  const record = briefFreshnessOf(brief);
  if (!record) return 'unknown';
  return signalSetId(signalSetOf(current)) === record.signalId ? 'fresh' : 'stale';
}

/** Boolean convenience: true only for a recorded brief whose set has changed. */
export function isStale(brief: Brief, current: SignalInputs): boolean {
  return freshnessVerdict(brief, current) === 'stale';
}

/**
 * The stale-selection seam (inc-045): exactly the accounts
 * whose brief's verdict against their LATEST snapshot is
 * 'stale'. Fresh, unknown (legacy or malformed record), an
 * account with no snapshot, and an account with no brief are
 * all excluded. "Latest" mirrors accounts.ts latestSnapshot:
 * the last element of snapshots[] (append order). Pure — the
 * AccountsView regenerate-all-stale control and its tests
 * both consume this.
 */
export function staleAccounts<
  T extends { brief: Brief | null; snapshots: readonly SignalSnapshot[] },
>(accounts: readonly T[]): T[] {
  return accounts.filter((account) => {
    if (!account.brief) return false;
    const latest =
      account.snapshots.length > 0 ? account.snapshots[account.snapshots.length - 1] : null;
    if (!latest) return false;
    return freshnessVerdict(account.brief, latest) === 'stale';
  });
}
