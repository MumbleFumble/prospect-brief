import { defineBackground } from 'wxt/utils/define-background';
import { collectDomSignals, collectMainWorldSignals } from '../lib/collectors';
import { detectTech } from '../detection/engine';
import { GoogleNewsRssProvider, companyQueryFor } from '../lib/news';
import { fetchHiringSignals } from '../lib/hiring';
import { listSavedBriefs, saveBrief } from '../lib/saved';
import {
  applySnapshot,
  latestSnapshot,
  listAccounts,
  migrateSavedBriefsIfNeeded,
  putAccount,
  upsertAccount,
  type SignalSnapshot,
} from '../lib/accounts';
import { diffSnapshots, pendingWatchEvents } from '../lib/watch';
import {
  batchModeFor,
  batchProgress,
  classifyBatchGeneration,
  clearBatchState,
  createBatchState,
  getBatchState,
  runBatchQueue,
  setBatchState,
  signalsFromHtml,
  type BatchState,
} from '../lib/batch';
import { generateBrief, generateBriefWithSignals, type SalvageDeps } from '../lib/brief';
import { createInFlightRegistry, generationKey } from '../lib/in-flight';
import {
  clearInFlightRun,
  reconcileInFlightRuns,
  startInFlightRun,
} from '../lib/in-flight-runs';
import { DEFAULT_BRIEF_MODE, briefModeOf, type BriefModeId } from '../lib/modes';
import {
  regenerateAllSections,
  regenerateBriefSection,
  runSectionRegeneration,
  validateSectionResponse,
} from '../lib/regenerate';
import { runBatchRegeneration } from '../lib/batch-regenerate';
import { diffAgainstSavedBrief } from '../lib/diff';
import { type RunOutcome } from '../lib/run-outcome';
import { getLatestBatchSummary, listRunsForDomain, recordRun } from '../lib/runs';
import { generateOutreach } from '../lib/outreach';
import { generateSequence } from '../lib/sequences';
import {
  getActiveProvider,
  getProviderKey,
  getProviderModel,
} from '../lib/provider-settings';
import { missingKeyError, type ProviderId } from '../lib/providers';
import { getSettings, type SellerProfile } from '../lib/settings';
import { domainFor, getCachedBrief, setCachedBrief, clearCachedBrief } from '../lib/cache';
import type { Brief } from '../lib/brief';
import type { HiringSignals } from '../lib/hiring';
import type { Detection } from '../lib/types';
import type {
  BriefResponse,
  OutreachResponse,
  SequenceResponse,
  CollectRequest,
  CollectResponse,
  NewsItem,
  PageSignals,
} from '../lib/types';

import { RESTRICTED_RE, BLOCKED_HOSTS_RE, friendlyCollectError } from '../lib/errors';

/** Latest main-frame response headers per tab, captured via webRequest. */
const headersByTab = new Map<number, Record<string, string>>();

function startHeaderCapture(): void {
  const listener = (
    details: chrome.webRequest.OnHeadersReceivedDetails,
  ): chrome.webRequest.BlockingResponse | undefined => {
    const headers: Record<string, string> = {};
    for (const h of details.responseHeaders ?? []) {
      if (h.name && h.value) headers[h.name.toLowerCase()] = h.value;
    }
    headersByTab.set(details.tabId, headers);
    return undefined;
  };
  chrome.webRequest.onHeadersReceived.addListener(
    listener,
    { urls: ['<all_urls>'], types: ['main_frame'] },
    ['responseHeaders'],
  );
  // Avoid unbounded growth.
  chrome.tabs.onRemoved.addListener((tabId) => headersByTab.delete(tabId));
}

/**
 * Run both collectors in the tab, then run tech detection over the
 * signals plus any captured response headers.
 */
async function collectSignals(tabId: number): Promise<CollectResponse> {
  const tab = await chrome.tabs.get(tabId);
  const url = tab.url ?? tab.pendingUrl ?? '';
  let hostname = '';
  try {
    hostname = new URL(url).hostname;
  } catch {
    /* ignore */
  }
  if (!url || RESTRICTED_RE.test(url) || BLOCKED_HOSTS_RE.test(hostname)) {
    return {
      ok: false,
      error: friendlyCollectError('blocked', url),
    };
  }

  try {
    // Start the isolated collector; it waits up to 2s for main-world data.
    const isolated = chrome.scripting.executeScript({
      target: { tabId },
      world: 'ISOLATED',
      func: collectDomSignals,
    });

    // Give the listener a tick to attach, then run the main-world collector.
    await new Promise((r) => setTimeout(r, 50));
    await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: collectMainWorldSignals,
    });

    const [injection] = await isolated;
    const signals = injection.result as PageSignals | undefined;
    if (!signals) throw new Error('Signal collection returned nothing.');

    const headers = headersByTab.get(tabId) ?? {};
    const detections = detectTech(signals, headers);

    // News and hiring fetches are best-effort and run in parallel;
    // a failure in either shouldn't block the brief.
    const query = companyQueryFor(signals.dom.url, signals.dom.title, signals.dom.ogTags);
    const [newsResult, hiring] = await Promise.all([
      new GoogleNewsRssProvider().fetchNews(query, 5).catch((e) => {
        console.warn('News fetch failed:', e);
        return [] as NewsItem[];
      }),
      fetchHiringSignals(signals).catch((e) => {
        console.warn('Hiring fetch failed:', e);
        return null;
      }),
    ]);
    const news: NewsItem[] = newsResult;

    // Include a cached brief if we have a fresh one for this domain.
    const domain = domainFor(signals.dom.url);
    const cached = await getCachedBrief(domain).catch(() => null);

    return {
      ok: true,
      signals,
      detections,
      news,
      hiring,
      ...(cached ? { cachedBrief: cached.brief, cachedAt: cached.cachedAt } : {}),
    };
  } catch (e) {
    const raw = e instanceof Error ? e.message : String(e);
    return { ok: false, error: friendlyCollectError(raw, url) };
  }
}

/** Latest collection result per tab, populated during onClicked (activeTab valid). */
const pendingByTab = new Map<number, Promise<CollectResponse>>();

/* ------------------------------------------------------------------ */
/* Batch research (v0.3 element 2)                                     */
/*                                                                     */
/* The queue lives in chrome.storage.local so it survives the MV3      */
/* service worker being killed; a 1-minute alarm resumes processing   */
/* when the heartbeat goes stale.                                      */
/* ------------------------------------------------------------------ */

let batchRunning = false;
const BATCH_ALARM = 'batch-resume';

/**
 * Handler-level in-flight dedupe for the single-brief
 * generation messages (opt-002). Its own instance, separate
 * from the library registry: a duplicate message joins the
 * whole handler task (generation + persistence), while the
 * library registry dedupes the paid call itself for direct
 * library callers. Entries clear on settle, success or
 * failure, and nothing outlives this worker.
 */
const handlerInFlight = createInFlightRegistry();

/**
 * Salvage deps for full generations (opt-003): the real
 * per-section regenerate path and section validator from
 * regenerate.ts, injected into generateBrief /
 * generateBriefWithSignals (brief.ts cannot import
 * regenerate.ts — it imports brief.ts). The section regen
 * adapter takes the generation's mode as the requested mode;
 * the salvage base is stamped with that same mode, so the
 * per-section mode governance sees a match.
 */
const SALVAGE_DEPS: SalvageDeps = {
  // The adapter forwards the mode AND the provider brief.ts
  // passes in (ak-002): the salvage completion runs on the
  // same provider as the generation it completes.
  regenerateSection: (apiKey, model, existing, section, signals, detections, news, seller, hiring, mode, provider) =>
    regenerateBriefSection(apiKey, model, existing, section, signals, detections, news, seller, hiring, mode, provider),
  validateSection: (section, raw) => {
    const v = validateSectionResponse(section, raw);
    return { valid: v.valid, value: v.value ?? undefined };
  },
};

/**
 * The active provider's generation config (ak-002): the
 * provider selected in settings, ITS stored key and ITS
 * model (override else adapter default) — never another
 * provider's. The seller profile still comes from the
 * existing settings.
 */
async function generationConfig(): Promise<{
  provider: ProviderId;
  apiKey: string;
  model: string;
  sellerProfile: SellerProfile;
}> {
  const provider = await getActiveProvider();
  const { sellerProfile } = await getSettings();
  return {
    provider,
    apiKey: await getProviderKey(provider),
    model: await getProviderModel(provider),
    sellerProfile,
  };
}

/** Fetch a domain's HTML and build partial signals + detections + news + hiring. */
async function collectFromHtml(domain: string) {
  const res = await fetch(`https://${domain}/`, { redirect: 'follow' });
  if (!res.ok) throw new Error(`Fetch failed: HTTP ${res.status}`);
  const headers: Record<string, string> = {};
  res.headers.forEach((v, k) => {
    headers[k] = v;
  });
  const html = await res.text();

  const signals = signalsFromHtml(domain, html);
  const detections = detectTech(signals, headers);
  const company = companyQueryFor(signals.dom.url, signals.dom.title, signals.dom.ogTags);

  const provider = new GoogleNewsRssProvider();
  const news = await provider.fetchNews(company).catch(() => [] as NewsItem[]);
  const hiring = await fetchHiringSignals(signals).catch(() => null);
  return { signals, detections, company, news, hiring };
}

/**
 * Research one domain from fetched HTML and store the account + brief.
 * Returns the run outcome classified from the generation's real
 * signals (v0.4 step 3): a max_tokens generation still stores its
 * brief, but comes back partial — never a silent success.
 */
async function researchDomain(domain: string, mode?: BriefModeId): Promise<RunOutcome> {
  const { provider, apiKey, model, sellerProfile } = await generationConfig();
  if (!apiKey) throw missingKeyError(provider);

  const { signals, detections, company, news, hiring } = await collectFromHtml(domain);

  const generation = await generateBriefWithSignals(
    apiKey,
    model,
    signals,
    detections,
    news,
    sellerProfile,
    hiring,
    mode,
    SALVAGE_DEPS,
    provider,
  );
  const brief = generation.brief;
  const outcome = classifyBatchGeneration(generation, news.length, detections.length);

  await setCachedBrief({ domain, brief, signals, detections, news, hiring }).catch(() => {});
  await saveBrief({
    company,
    domain,
    url: signals.dom.url,
    brief,
    detections,
    news,
    hiring,
  }).catch(() => {});
  await upsertAccount(
    domain,
    company,
    signals.dom.url,
    (account) =>
      applySnapshot(
        account,
        {
          takenAt: Date.now(),
          detections,
          news,
          hiring,
          detectionQuality: 'partial',
        },
        brief,
      ),
    Date.now(),
  );
  return outcome;
}

/**
 * The production wiring for the resumable queue engine (batch.ts,
 * v0.4 step 5): durable state in chrome.storage, run history in the
 * IndexedDB runs store, research via researchDomain.
 */
async function processBatch(): Promise<void> {
  if (batchRunning) return;
  batchRunning = true;
  try {
    await runBatchQueue({
      loadState: getBatchState,
      saveState: setBatchState,
      clearState: clearBatchState,
      // Per-domain modes ride in the persisted batch state
      // (inc-045, regenerate-all-stale); read per item so a
      // resumed processor keeps them.
      research: async (domain) => {
        const state = await getBatchState().catch(() => null);
        return researchDomain(domain, batchModeFor(state, domain));
      },
      record: (domain, outcome, finishedAt, batchId) =>
        recordRun(domain, outcome, finishedAt, batchId),
      findRecordedOutcome: async (batchId, domain) => {
        const runs = await listRunsForDomain(domain);
        const match = runs.find((r) => r.batchId === batchId);
        return match ? { outcome: match.outcome, finishedAt: match.finishedAt } : null;
      },
      now: Date.now,
      onQueueEmpty: () => chrome.alarms.clear(BATCH_ALARM).catch(() => false),
    });
  } finally {
    batchRunning = false;
  }
}

async function startBatch(
  domains: string[],
  modes?: Record<string, BriefModeId>,
): Promise<BatchState> {
  const existing = await getBatchState();
  if (existing && batchProgress(existing).active) {
    throw new Error('A batch is already running. Cancel it before starting another.');
  }
  const state = createBatchState(domains, Date.now(), modes);
  await setBatchState(state);
  await chrome.alarms.create(BATCH_ALARM, { periodInMinutes: 1 });
  void processBatch();
  return state;
}

/* ------------------------------------------------------------------ */
/* Watch & re-engage (v0.3 element 5)                                  */
/*                                                                     */
/* Every 6 hours, watched accounts are re-fetched and diffed against   */
/* their last snapshot (deterministic — no model call). Changes are     */
/* stored as pending events and surfaced via the icon badge + Today.   */
/* Local-only: checks run only while Chrome is open.                   */
/* ------------------------------------------------------------------ */

const WATCH_ALARM = 'watch-check';
const WATCH_PERIOD_MINUTES = 360;

async function updateWatchBadge(): Promise<void> {
  const accounts = await listAccounts().catch(() => []);
  const total = accounts.reduce((sum, a) => sum + pendingWatchEvents(a).length, 0);
  await chrome.action.setBadgeText({ text: total > 0 ? String(total) : '' }).catch(() => {});
  if (total > 0) {
    await chrome.action.setBadgeBackgroundColor({ color: '#b45309' }).catch(() => {});
  }
}

async function runWatchChecks(): Promise<void> {
  const accounts = await listAccounts();
  for (const account of accounts) {
    if (!account.watched) continue;
    const prev = latestSnapshot(account);
    if (!prev) continue;
    try {
      const { detections, news, hiring } = await collectFromHtml(account.domain);
      const next: SignalSnapshot = {
        takenAt: Date.now(),
        detections,
        news,
        hiring,
        detectionQuality: 'partial',
      };
      const events = diffSnapshots(prev, next);
      if (events.length > 0) {
        const withSnapshot = applySnapshot(account, next);
        await putAccount({
          ...withSnapshot,
          watchEvents: [...pendingWatchEvents(account), ...events],
          lastWatchCheckAt: Date.now(),
        });
      } else {
        await putAccount({ ...account, lastWatchCheckAt: Date.now() });
      }
    } catch (e) {
      console.warn(`Watch check failed for ${account.domain}:`, e);
    }
  }
  await updateWatchBadge();
}

export default defineBackground(() => {
  startHeaderCapture();

  // One-time migration of v0.2 saved briefs into the account store.
  migrateSavedBriefsIfNeeded(listSavedBriefs).catch((e) =>
    console.warn('Account migration failed:', e),
  );

  // Collect signals DURING the click gesture (activeTab is granted here),
  // then open the side panel. The panel picks up the result via COLLECT_SIGNALS.
  chrome.action.onClicked.addListener((tab) => {
    if (!tab.id) return;
    pendingByTab.set(tab.id, collectSignals(tab.id));
    chrome.sidePanel.open({ tabId: tab.id }).catch(() => {});
  });

  /**
   * Persist a freshly generated brief (inc-032 extraction from
   * the GENERATE_BRIEF handler, behaviour unchanged): cache it
   * per domain, append it to saved history, and upsert the
   * account record with a fresh snapshot — each best-effort.
   * Shared by GENERATE_BRIEF and REGENERATE_SECTION so a
   * regenerated section persists through exactly the same flow.
   */
  async function persistGeneratedBrief(entry: {
    domain: string;
    company: string;
    url: string;
    brief: Brief;
    signals: PageSignals;
    detections: Detection[];
    news: NewsItem[];
    hiring: HiringSignals | null;
  }): Promise<void> {
    await setCachedBrief({
      domain: entry.domain,
      brief: entry.brief,
      signals: entry.signals,
      detections: entry.detections,
      news: entry.news,
      hiring: entry.hiring,
    }).catch((e) => console.warn('Cache write failed:', e));
    await saveBrief({
      company: entry.company,
      domain: entry.domain,
      url: entry.url,
      brief: entry.brief,
      detections: entry.detections,
      news: entry.news,
      hiring: entry.hiring,
    }).catch((e) => console.warn('Save failed:', e));
    await upsertAccount(
      entry.domain,
      entry.company,
      entry.url,
      (account) =>
        applySnapshot(
          account,
          {
            takenAt: Date.now(),
            detections: entry.detections,
            news: entry.news,
            hiring: entry.hiring,
            detectionQuality: 'full',
          },
          entry.brief,
        ),
      Date.now(),
    ).catch((e) => console.warn('Account upsert failed:', e));
  }

  chrome.runtime.onMessage.addListener((msg: CollectRequest, _sender, sendResponse) => {
    if (msg.type === 'COLLECT_SIGNALS') {
      const pending = pendingByTab.get(msg.tabId);
      if (pending) {
        pending.then(sendResponse);
        pendingByTab.delete(msg.tabId);
      } else {
        // Fallback: try collecting directly (may fail without activeTab).
        collectSignals(msg.tabId).then(sendResponse);
      }
      return true;
    }
    if (msg.type === 'GENERATE_BRIEF') {
      // In-flight dedupe (opt-002): a duplicate message for
      // the same account + mode joins the running generation
      // (one API call, one persist) — this is also what makes
      // a panel reopened mid-generation await the in-flight
      // brief instead of paying for a second generation.
      // The provider joins the key (ak-002): a duplicate for a
      // DIFFERENT provider never joins this generation.
      (async () => {
        const cfg = await generationConfig();
        const key = generationKey.full(domainFor(msg.signals.dom.url), msg.mode ?? DEFAULT_BRIEF_MODE, cfg.provider);
        return handlerInFlight.run(
          key,
          async (): Promise<BriefResponse> => {
        // Persist the in-flight run record BEFORE the API
        // call (opt-004); cleared on every exit path below.
        await startInFlightRun({
          key,
          kind: 'full',
          domain: domainFor(msg.signals.dom.url),
          mode: msg.mode ?? DEFAULT_BRIEF_MODE,
          provider: cfg.provider,
        }).catch(() => {});
        try {
          const brief = await generateBrief(
            cfg.apiKey,
            cfg.model,
            msg.signals,
            msg.detections,
            msg.news,
            cfg.sellerProfile,
            msg.hiring,
            msg.mode,
            SALVAGE_DEPS,
            cfg.provider,
          );
          // Cache the completed brief per domain (best-effort).
          const domain = domainFor(msg.signals.dom.url);
          // Capture the diff against the previously saved brief
          // BEFORE the save below replaces that domain's entry
          // (v0.6 step 2); afterwards the old brief is gone.
          const changes = await diffAgainstSavedBrief(domain, brief, listSavedBriefs).catch(
            () => null,
          );
          const company = companyQueryFor(
            msg.signals.dom.url,
            msg.signals.dom.title,
            msg.signals.dom.ogTags,
          );
          await persistGeneratedBrief({
            domain,
            company,
            url: msg.signals.dom.url,
            brief,
            signals: msg.signals,
            detections: msg.detections,
            news: msg.news,
            hiring: msg.hiring,
          });
            return { ok: true, brief, changes };
          } catch (e) {
            return { ok: false, error: e instanceof Error ? e.message : String(e) };
          } finally {
            await clearInFlightRun(key).catch(() => {});
          }
          },
        );
      })().then(sendResponse);
      return true;
    }
    if (msg.type === 'REGENERATE_SECTION') {
      // In-flight dedupe (opt-002): a duplicate message joins
      // the running regeneration — one API call, one persist.
      // The orchestration receives the ACTIVE provider's
      // config (ak-002): its getSettings resolves to that
      // provider's key/model, and its regenerate adapter
      // appends the provider to every section call.
      (async () => {
        const cfg = await generationConfig();
        const key = generationKey.section(
          domainFor(msg.signals.dom.url),
          msg.section,
          briefModeOf(msg.brief) ?? DEFAULT_BRIEF_MODE,
          cfg.provider,
        );
        return handlerInFlight.run(key, async () => {
          await startInFlightRun({
            key,
            kind: 'section',
            domain: domainFor(msg.signals.dom.url),
            section: msg.section,
            mode: briefModeOf(msg.brief) ?? DEFAULT_BRIEF_MODE,
            provider: cfg.provider,
          }).catch(() => {});
          try {
            return await runSectionRegeneration(msg, {
              getSettings: async () => ({
                apiKey: cfg.apiKey,
                model: cfg.model,
                sellerProfile: cfg.sellerProfile,
              }),
              regenerate: (apiKey, model, existing, section, signals, detections, news, seller, hiring, mode) =>
                regenerateBriefSection(apiKey, model, existing, section, signals, detections, news, seller, hiring, mode, cfg.provider),
              listSaved: listSavedBriefs,
              persist: persistGeneratedBrief,
            });
          } finally {
            await clearInFlightRun(key).catch(() => {});
          }
        });
      })().then(sendResponse);
      return true;
    }
    if (msg.type === 'REGENERATE_ALL_SECTIONS') {
      (async () => {
        const cfg = await generationConfig();
        const key = generationKey.allSections(
          domainFor(msg.signals.dom.url),
          briefModeOf(msg.brief) ?? DEFAULT_BRIEF_MODE,
          cfg.provider,
        );
        return handlerInFlight.run(key, async () => {
          await startInFlightRun({
            key,
            kind: 'all-sections',
            domain: domainFor(msg.signals.dom.url),
            mode: briefModeOf(msg.brief) ?? DEFAULT_BRIEF_MODE,
            provider: cfg.provider,
          }).catch(() => {});
          try {
            return await runBatchRegeneration(msg, {
              getSettings: async () => ({
                apiKey: cfg.apiKey,
                model: cfg.model,
                sellerProfile: cfg.sellerProfile,
              }),
              regenerateAll: (apiKey, model, existing, signals, detections, news, seller, hiring, mode) =>
                regenerateAllSections(apiKey, model, existing, signals, detections, news, seller, hiring, mode, cfg.provider),
              listSaved: listSavedBriefs,
              persist: persistGeneratedBrief,
            });
          } finally {
            await clearInFlightRun(key).catch(() => {});
          }
        });
      })().then(sendResponse);
      return true;
    }
    if (msg.type === 'GENERATE_OUTREACH') {
      (async (): Promise<OutreachResponse> => {
        try {
          const { apiKey, model, sellerProfile } = await getSettings();
          const draft = await generateOutreach(
            apiKey,
            model,
            msg.company,
            msg.brief,
            msg.detections,
            msg.news,
            msg.hiring,
            sellerProfile,
          );
          return { ok: true, draft };
        } catch (e) {
          return { ok: false, error: e instanceof Error ? e.message : String(e) };
        }
      })().then(sendResponse);
      return true;
    }
    if (msg.type === 'GENERATE_SEQUENCE') {
      (async (): Promise<SequenceResponse> => {
        try {
          const { apiKey, model, sellerProfile } = await getSettings();
          const sequence = await generateSequence(
            apiKey,
            model,
            msg.company,
            msg.persona,
            msg.brief,
            msg.detections,
            msg.news,
            msg.hiring,
            sellerProfile,
          );
          return { ok: true, sequence };
        } catch (e) {
          return { ok: false, error: e instanceof Error ? e.message : String(e) };
        }
      })().then(sendResponse);
      return true;
    }
    if (msg.type === 'CLEAR_CACHE') {
      clearCachedBrief(domainFor(msg.url)).then(() => sendResponse({ ok: true }));
      return true;
    }
    if (msg.type === 'START_BATCH') {
      startBatch(msg.domains, msg.modes)
        .then((state) => sendResponse({ ok: true, state }))
        .catch((e) =>
          sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) }),
        );
      return true;
    }
    if (msg.type === 'GET_IN_FLIGHT_RUNS') {
      // Reconcile (opt-004): persisted run records against
      // THIS worker's live registry — the run's own liveness
      // evidence. A record with no live run behind it was
      // left by a dead context and is surfaced (once) as
      // interrupted. Recovery issues no API call.
      reconcileInFlightRuns((key) => handlerInFlight.inFlight(key))
        .then((runs) => sendResponse(runs))
        .catch(() => sendResponse({ inProgress: [], interrupted: [] }));
      return true;
    }
    if (msg.type === 'GET_BATCH_STATE') {
      getBatchState().then((state) => sendResponse({ ok: true, state }));
      return true;
    }
    if (msg.type === 'GET_RUN_SUMMARY') {
      getLatestBatchSummary()
        .then((summary) => sendResponse({ ok: true, summary }))
        .catch(() => sendResponse({ ok: true, summary: null }));
      return true;
    }
    if (msg.type === 'RETRY_BATCH') {
      (async () => {
        const summary = await getLatestBatchSummary().catch(() => null);
        const domains = summary?.retryDomains ?? [];
        if (domains.length === 0) {
          sendResponse({ ok: false, error: 'Nothing to retry — the last batch had no partial or failed domains.' });
          return;
        }
        try {
          // A retry is also a full generation: keep each
          // domain's CURRENT stored mode (inc-045), so retrying
          // a failed regenerate-all-stale item cannot silently
          // change its mode either.
          const accounts = await listAccounts().catch(() => []);
          const modes: Record<string, BriefModeId> = {};
          for (const domain of domains) {
            const account = accounts.find((a) => a.domain === domain);
            if (account?.brief) modes[domain] = briefModeOf(account.brief) ?? DEFAULT_BRIEF_MODE;
          }
          const state = await startBatch(domains, modes);
          sendResponse({ ok: true, state });
        } catch (e) {
          sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) });
        }
      })();
      return true;
    }
    if (msg.type === 'REFRESH_WATCH_BADGE') {
      updateWatchBadge().then(() => sendResponse({ ok: true }));
      return true;
    }
    if (msg.type === 'CANCEL_BATCH') {
      (async () => {
        const state = await getBatchState();
        if (state) {
          for (const item of state.items) {
            if (item.status === 'queued') item.status = 'cancelled';
          }
          state.heartbeat = Date.now();
          await setBatchState(state);
          // Let the queue engine drain and remove the now-unresumable
          // state (a no-op while a live processor owns the batch).
          void processBatch();
        }
        sendResponse({ ok: true });
      })();
      return true;
    }
    return false;
  });

  // Ensure the watch schedule exists, and show any pending badge.
  void (async () => {
    const existing = await chrome.alarms.get(WATCH_ALARM).catch(() => undefined);
    if (!existing) {
      await chrome.alarms
        .create(WATCH_ALARM, { periodInMinutes: WATCH_PERIOD_MINUTES })
        .catch(() => {});
    }
    await updateWatchBadge();
  })();

  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === WATCH_ALARM) {
      void runWatchChecks();
      return;
    }
    if (alarm.name !== BATCH_ALARM) return;
    void (async () => {
      const state = await getBatchState();
      if (!state) return;
      const progress = batchProgress(state);
      if (!progress.active) {
        await chrome.alarms.clear(BATCH_ALARM).catch(() => false);
        return;
      }
      if (!batchRunning && Date.now() - state.heartbeat > 90_000) void processBatch();
    })();
  });
});
