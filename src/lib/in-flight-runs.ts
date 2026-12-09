import type { BriefModeId } from './modes';
import type { ProviderId } from './providers';
import type { BriefSectionKey } from './regenerate';

/**
 * In-flight run persistence (opt-004): generation runs in
 * the MV3 background context, which the browser may kill
 * mid-call. A run record is written to chrome.storage.local
 * BEFORE the API call goes out and cleared on every
 * completion/failure path (the opt-002 registries' exit
 * discipline, persisted). On reconcile, a record whose join
 * key is present in the live handler registry is genuinely
 * in progress; a record with no live run behind it was left
 * behind by a dead context and is surfaced as interrupted.
 * Liveness is the registry — the run's own evidence — not a
 * wall-clock guess.
 *
 * The record carries the provider ID only — never the key
 * (ak-001 hygiene). Recovery NEVER issues a paid call: this
 * module imports no generation code and performs no fetch;
 * reconcile is bookkeeping + display data only, and any
 * regeneration afterwards is the user's own action through
 * the normal paths.
 */
export interface InFlightRunRecord {
  runId: string;
  /** The opt-002 join key (generationKey) for this run. */
  key: string;
  kind: 'full' | 'section' | 'all-sections';
  domain: string;
  section?: BriefSectionKey;
  mode: BriefModeId;
  provider: ProviderId;
  startedAt: number;
}

const STORAGE_KEY = 'inFlightRuns';

type RunMap = Record<string, InFlightRunRecord>;

async function readRunMap(): Promise<RunMap> {
  const stored = await chrome.storage.local.get([STORAGE_KEY]);
  const raw = stored[STORAGE_KEY];
  if (!raw || typeof raw !== 'object') return {};
  return raw as RunMap;
}

async function writeRunMap(map: RunMap): Promise<void> {
  if (Object.keys(map).length > 0) {
    await chrome.storage.local.set({ [STORAGE_KEY]: map });
  } else {
    await chrome.storage.local.remove([STORAGE_KEY]);
  }
}

/** Persist a run record. Called BEFORE the run's API call. */
export async function startInFlightRun(
  record: Omit<InFlightRunRecord, 'runId' | 'startedAt'> & Partial<Pick<InFlightRunRecord, 'runId' | 'startedAt'>>,
): Promise<InFlightRunRecord> {
  const full: InFlightRunRecord = {
    ...record,
    runId: record.runId ?? crypto.randomUUID(),
    startedAt: record.startedAt ?? Date.now(),
  };
  const map = await readRunMap();
  map[full.key] = full;
  await writeRunMap(map);
  return full;
}

/** Clear a run's record — every completion/failure path. */
export async function clearInFlightRun(key: string): Promise<void> {
  const map = await readRunMap();
  if (!(key in map)) return;
  delete map[key];
  await writeRunMap(map);
}

/** All persisted run records. */
export async function listInFlightRuns(): Promise<InFlightRunRecord[]> {
  return Object.values(await readRunMap());
}

export interface ReconciledRuns {
  inProgress: InFlightRunRecord[];
  interrupted: InFlightRunRecord[];
}

/**
 * Reconcile persisted records against live liveness
 * evidence: `isLive(joinKey)` answers from the background's
 * handler registry. Live records stay persisted (their own
 * completion path clears them). Interrupted records are
 * REMOVED from storage as they are surfaced, so each one is
 * reported exactly once. No API call is made here — ever.
 */
export async function reconcileInFlightRuns(
  isLive: (key: string) => boolean,
): Promise<ReconciledRuns> {
  const map = await readRunMap();
  const inProgress: InFlightRunRecord[] = [];
  const interrupted: InFlightRunRecord[] = [];
  for (const record of Object.values(map)) {
    if (isLive(record.key)) {
      inProgress.push(record);
    } else {
      interrupted.push(record);
      delete map[record.key];
    }
  }
  if (interrupted.length > 0) await writeRunMap(map);
  return { inProgress, interrupted };
}
