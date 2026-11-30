import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildPrompt } from './brief';
import type { HiringSignals } from './hiring';
import type { BriefModeId } from './modes';
import { buildSectionPrompt, type BriefSectionKey } from './regenerate';
import type { SellerProfile } from './settings';
import type { Detection, NewsItem, PageSignals } from './types';

/**
 * Golden prompt snapshots (inc-041): the exact full-generation
 * prompt per shipped mode, pinned as committed fixtures under
 * __fixtures__/prompts/. The two `standard` fixtures were
 * captured from the PRE-modes buildPrompt (inc-041's stated
 * capture method) — they are the byte-identity proof for the
 * standard mode; the non-standard fixtures were first written
 * by the update procedure below and reviewed in the commit.
 *
 * UPDATE PROCEDURE (explicit and named — snapshots never
 * regenerate silently): run
 *   UPDATE_PROMPT_SNAPSHOTS=1 npx vitest run src/lib/prompt-snapshots.test.ts
 * then review the fixture diff in git before committing.
 * Without the flag this test only compares.
 */
const UPDATE = process.env.UPDATE_PROMPT_SNAPSHOTS === '1';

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

const CASES: Array<{
  name: string;
  mode: BriefModeId;
  seller: SellerProfile | null;
  hiring: HiringSignals | null;
}> = [
  { name: 'standard--with-seller', mode: 'standard', seller: SELLER, hiring: HIRING },
  { name: 'standard--no-seller', mode: 'standard', seller: null, hiring: null },
  { name: 'executive--with-seller', mode: 'executive', seller: SELLER, hiring: HIRING },
  { name: 'risk-forward--with-seller', mode: 'risk-forward', seller: SELLER, hiring: HIRING },
];

describe('golden prompt snapshots (full-generation path, per mode)', () => {
  for (const c of CASES) {
    it(`${c.name}: built prompt matches the committed snapshot`, () => {
      const path = fileURLToPath(new URL(`./__fixtures__/prompts/${c.name}.txt`, import.meta.url));
      const prompt = buildPrompt(SIGNALS, DETECTIONS, NEWS, c.seller, c.hiring, c.mode);
      if (UPDATE) {
        writeFileSync(path, prompt);
      }
      expect(existsSync(path)).toBe(true);
      expect(readFileSync(path, 'utf8')).toBe(prompt);
    });
  }

  it('section prompts per mode × section match the committed snapshots (inc-042)', () => {
    // The four `standard` section fixtures were captured from
    // the PRE-modes buildSectionPrompt (inc-042's stated
    // capture method) — the byte-identity proof for standard
    // on the per-section path. The non-standard fixtures were
    // first written by the UPDATE_PROMPT_SNAPSHOTS procedure
    // named in this file's header and reviewed in the commit.
    const modes: BriefModeId[] = ['standard', 'executive', 'risk-forward'];
    const sections: BriefSectionKey[] = ['overview', 'talkingPoints', 'risks', 'opportunities'];
    for (const mode of modes) {
      for (const section of sections) {
        const path = fileURLToPath(
          new URL(`./__fixtures__/section-prompts/${mode}--${section}.txt`, import.meta.url),
        );
        const prompt = buildSectionPrompt(section, SIGNALS, DETECTIONS, NEWS, SELLER, HIRING, mode);
        if (UPDATE) {
          writeFileSync(path, prompt);
        }
        expect(existsSync(path)).toBe(true);
        expect(readFileSync(path, 'utf8')).toBe(prompt);
      }
    }
  });

  it('non-standard modes actually differ from standard (framing + order)', () => {
    const standard = buildPrompt(SIGNALS, DETECTIONS, NEWS, SELLER, HIRING, 'standard');
    for (const mode of ['executive', 'risk-forward'] as const) {
      const p = buildPrompt(SIGNALS, DETECTIONS, NEWS, SELLER, HIRING, mode);
      expect(p).not.toBe(standard);
      expect(p).toContain('FRAMING\n');
    }
    // Executive presents the overview rule before the risks
    // rule; risk-forward presents risks first of all.
    const exec = buildPrompt(SIGNALS, DETECTIONS, NEWS, SELLER, HIRING, 'executive');
    expect(exec.indexOf('The overview may only cite')).toBeLessThan(exec.indexOf('- RISKS:'));
    const risk = buildPrompt(SIGNALS, DETECTIONS, NEWS, SELLER, HIRING, 'risk-forward');
    expect(risk.indexOf('- RISKS:')).toBeLessThan(risk.indexOf('- GROUNDING:'));
  });
});
