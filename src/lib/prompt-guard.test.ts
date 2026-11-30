import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildPrompt } from './brief';
import type { HiringSignals } from './hiring';
import { BRIEF_MODES, type BriefModeId } from './modes';
import { BATCH_SECTION_ORDER, buildSectionPrompt, type BriefSectionKey } from './regenerate';
import type { SellerProfile } from './settings';
import type { Detection, NewsItem, PageSignals } from './types';

/**
 * Golden-prompt GUARD (opt-001): the optimisation pass must
 * never silently change a generated prompt's bytes. The
 * snapshot tests (prompt-snapshots.test.ts, inc-041/042) pin
 * each fixture; this guard pins the MATRIX: every shipped
 * mode × every generation path has a committed fixture, the
 * fixture directories contain exactly the expected files,
 * and every built prompt is byte-identical to its fixture.
 * If a mode is added to the table without fixtures, or a
 * fixture is added/removed, this fails. The batch regenerate
 * path builds from the same per-section builder (pinned in
 * regenerate.test.ts, inc-042), so its coverage here is the
 * section matrix over BATCH_SECTION_ORDER.
 *
 * Fixture inputs are the same fixed objects as
 * prompt-snapshots.test.ts. To change a prompt deliberately,
 * update fixtures via that file's named procedure
 * (UPDATE_PROMPT_SNAPSHOTS=1) and review the diff.
 */

const SIGNALS: PageSignals = {
  dom: {
    url: 'https://acme.example/',
    title: 'Acme — Payments infrastructure',
    metaDescription: 'Acme builds payments infrastructure for marketplaces.',
    generator: null,
    visibleText: 'Acme helps marketplaces move money. Pricing, docs and a status page.',
    ogTags: {},
    scriptSrcs: [],
    linkHrefs: [],
    cookieNames: [],
  },
  mainWorld: null,
  collectedAt: 0,
};

const DETECTIONS: Detection[] = [
  { name: 'React', category: 'Frontend', confidence: 'high', evidence: ['script src /assets/react.js'] },
  { name: 'Stripe', category: 'Payments', confidence: 'high', evidence: ['js.stripe.com'] },
];

const NEWS: NewsItem[] = [
  { title: 'Acme raises $100M Series C', link: 'https://news.example/1', source: 'TechDaily', pubDate: '2026-11-01T00:00:00Z' },
  { title: 'Acme expands into Europe', link: 'https://news.example/2', source: null, pubDate: null },
];

const SELLER: SellerProfile = {
  whatYouSell: 'Usage-based billing software',
  idealCustomer: 'Fintechs processing over $10M a year',
  valueProps: ['Cuts billing ops time', 'Handles marketplace splits'],
  competitors: [],
};

const HIRING: HiringSignals = {
  board: 'greenhouse',
  boardToken: 'acme',
  totalRoles: 12,
  departments: [
    { name: 'Engineering', count: 7 },
    { name: 'Sales', count: 3 },
  ],
  topRoles: [
    { title: 'Senior Backend Engineer', department: 'Engineering', location: 'Remote', url: 'https://jobs.example/1' },
    { title: 'Account Executive', department: 'Sales', location: null, url: 'https://jobs.example/2' },
  ],
};

const MODES = Object.keys(BRIEF_MODES) as BriefModeId[];
const SECTIONS: BriefSectionKey[] = ['overview', 'talkingPoints', 'risks', 'opportunities'];
const promptsDir = fileURLToPath(new URL('./__fixtures__/prompts', import.meta.url));
const sectionDir = fileURLToPath(new URL('./__fixtures__/section-prompts', import.meta.url));

describe('golden-prompt guard (opt-001)', () => {
  it('the fixture directories contain exactly the expected files', () => {
    expect(readdirSync(promptsDir).sort()).toEqual(
      [
        'executive--with-seller.txt',
        'risk-forward--with-seller.txt',
        'standard--no-seller.txt',
        'standard--with-seller.txt',
      ].sort(),
    );
    expect(readdirSync(sectionDir).sort()).toEqual(
      MODES.flatMap((m) => SECTIONS.map((s) => `${m}--${s}.txt`)).sort(),
    );
  });

  it('every shipped mode has a full-generation fixture and builds byte-identically', () => {
    for (const mode of MODES) {
      const fixture = readFileSync(`${promptsDir}/${mode}--with-seller.txt`, 'utf8');
      expect(buildPrompt(SIGNALS, DETECTIONS, NEWS, SELLER, HIRING, mode)).toBe(fixture);
    }
  });

  it('every mode × section builds byte-identically to its fixture (per-section + batch paths)', () => {
    for (const mode of MODES) {
      for (const section of SECTIONS) {
        const fixture = readFileSync(`${sectionDir}/${mode}--${section}.txt`, 'utf8');
        expect(buildSectionPrompt(section, SIGNALS, DETECTIONS, NEWS, SELLER, HIRING, mode)).toBe(
          fixture,
        );
      }
    }
    // The batch path runs exactly these sections through the
    // same builder (inc-042), so the matrix covers it.
    expect([...BATCH_SECTION_ORDER].sort()).toEqual([...SECTIONS].sort());
  });
});
