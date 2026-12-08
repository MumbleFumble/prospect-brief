import { describe, expect, it } from 'vitest';
import { validateSectionResponse } from './regenerate';
import { salvageSections, type SectionValidator } from './salvage';

const validate: SectionValidator = (section, candidate) => {
  const v = validateSectionResponse(section, JSON.stringify(candidate));
  return v.valid && v.value ? { valid: true, value: v.value } : { valid: false };
};

const FULL = {
  overview: 'Acme sells widgets.',
  overviewRefs: [0],
  overviewStackRefs: [],
  overviewBasis: 'site',
  talkingPoints: [{ point: 'Ask about widgets.', sourceRefs: [0], stackRefs: [], basis: 'news' }],
  risks: [{ point: 'Churn risk.', sourceRefs: [0], stackRefs: [], basis: 'inference' }],
  opportunities: [{ point: 'Expansion opening.', sourceRefs: [0], stackRefs: [], basis: 'news' }],
};

describe('salvageSections (opt-003)', () => {
  it('a fully valid response keeps every section and misses none', () => {
    const { kept, missing } = salvageSections(JSON.stringify(FULL), validate);
    expect(missing).toEqual([]);
    expect(kept.overview).toMatchObject({ overview: 'Acme sells widgets.' });
    expect(kept.talkingPoints).toEqual(FULL.talkingPoints);
    expect(kept.risks).toEqual(FULL.risks);
    expect(kept.opportunities).toEqual(FULL.opportunities);
  });

  it('truncated mid-risks: the complete sections are kept, only risks is missing', () => {
    const text = JSON.stringify(FULL);
    const cut = text.slice(0, text.indexOf('Churn') + 2); // mid risks array, unclosed
    const { kept, missing } = salvageSections(cut, validate);
    expect(missing).toEqual(['risks', 'opportunities']);
    expect(kept.overview).toMatchObject({ overview: 'Acme sells widgets.', overviewRefs: [0] });
    expect(kept.talkingPoints).toEqual(FULL.talkingPoints);
    expect(kept.risks).toBeUndefined();
  });

  it('truncated mid-overview: nothing is salvageable', () => {
    const text = JSON.stringify(FULL);
    const cut = text.slice(0, text.indexOf('widgets') + 2);
    const { kept, missing } = salvageSections(cut, validate);
    expect(Object.keys(kept)).toEqual([]);
    expect(missing).toEqual(['overview', 'talkingPoints', 'risks', 'opportunities']);
  });

  it('a present-but-incomplete overview sub-key poisons only the overview', () => {
    // overview text complete, overviewRefs array cut.
    const cut = '{"overview":"Acme sells widgets.","overviewRefs":[0,';
    const { kept, missing } = salvageSections(cut, validate);
    expect(missing).toContain('overview');
    expect(kept.overview).toBeUndefined();
  });

  it('parsed-but-invalid: one malformed section is missing, the rest are kept verbatim', () => {
    const broken = {
      ...FULL,
      risks: [{ point: 'Churn risk.', sourceRefs: 'not-an-array' }],
    };
    const { kept, missing } = salvageSections(JSON.stringify(broken), validate);
    expect(missing).toEqual(['risks']);
    expect(kept.talkingPoints).toEqual(FULL.talkingPoints);
    expect(kept.opportunities).toEqual(FULL.opportunities);
    expect(kept.overview).toMatchObject({ overview: 'Acme sells widgets.' });
  });

  it('garbage text salvages nothing', () => {
    const { kept, missing } = salvageSections('this is not json at all', validate);
    expect(Object.keys(kept)).toEqual([]);
    expect(missing).toHaveLength(4);
  });

  it('braces and key-like text inside string values do not fool the span scan', () => {
    const tricky = {
      ...FULL,
      overview: 'Acme "risks": [not a key] and {braces} everywhere.',
      talkingPoints: [
        { point: 'Point with "opportunities": in text.', sourceRefs: [0], stackRefs: [], basis: 'news' },
      ],
    };
    const text = JSON.stringify(tricky);
    const cut = text.slice(0, text.indexOf('Expansion') + 3); // cut inside opportunities
    const { kept, missing } = salvageSections(cut, validate);
    expect(missing).toEqual(['opportunities']);
    expect(kept.overview).toMatchObject({ overview: tricky.overview });
    expect(kept.talkingPoints).toEqual(tricky.talkingPoints);
    expect(kept.risks).toEqual(FULL.risks);
  });
});
