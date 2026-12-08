import type { BriefSectionKey } from './regenerate';

/**
 * Partial-output salvage (opt-003): when a full-brief
 * generation's output fails validation — truncated at
 * max_tokens or a structured-output parse failure — the
 * sections that DID arrive complete and individually valid
 * are kept verbatim, and only the missing/invalid sections
 * are regenerated. Salvaged values are the model's own
 * returned JSON, unedited.
 *
 * This module is pure text/object surgery. Section validity
 * is decided by an injected validator (the per-section
 * validator from regenerate.ts, supplied by the caller in
 * brief.ts), so the section schemas have exactly one home.
 *
 * Completeness rules (conservative — a section is kept only
 * when it is provably whole):
 * - If the whole text parses as a JSON object, every present
 *   key is complete by construction; a section whose defining
 *   key is present and whose assembled value validates is
 *   kept; an absent defining key falls to the section schema
 *   exactly as the full validator would treat it (item
 *   sections carry schema defaults; the overview has none).
 * - If the whole text does NOT parse (truncation), top-level
 *   values are recovered by a string-aware balanced-span
 *   scan. A section is kept only if its defining key is
 *   present with a COMPLETE span, every other present key of
 *   the section is also complete, and the assembled value
 *   validates. A key cut mid-value poisons only its own
 *   section; keys absent from truncated text are treated as
 *   cut, never as defaulted.
 */

export const SALVAGE_SECTION_ORDER: BriefSectionKey[] = [
  'overview',
  'talkingPoints',
  'risks',
  'opportunities',
];

const OVERVIEW_KEYS = ['overview', 'overviewRefs', 'overviewStackRefs', 'overviewBasis'] as const;
const ITEM_FIELD: Record<Exclude<BriefSectionKey, 'overview'>, string> = {
  talkingPoints: 'talkingPoints',
  risks: 'risks',
  opportunities: 'opportunities',
};
const ALL_KEYS = [...OVERVIEW_KEYS, 'talkingPoints', 'risks', 'opportunities'];

export interface SectionValidator {
  (section: BriefSectionKey, candidate: Record<string, unknown>): {
    valid: boolean;
    /** The section-shaped object with schema defaults applied, when valid. */
    value?: Record<string, unknown>;
  };
}

export interface SalvageResult {
  /** Kept section values, in the shape the brief carries them (overview group object; item arrays). */
  kept: Partial<Record<BriefSectionKey, unknown>>;
  /** Sections that must be regenerated, in SALVAGE_SECTION_ORDER. */
  missing: BriefSectionKey[];
}

function stripFences(raw: string): string {
  return raw
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();
}

interface Span {
  complete: boolean;
  value?: unknown;
}

/**
 * Recover top-level key values from possibly-truncated JSON
 * object text. Single pass: track string state and depth;
 * at depth 1, a string token equal to a known key followed
 * by ':' records a value start; each value's span is then
 * extracted with a balanced, string-aware scan.
 */
function extractTopLevel(text: string): Map<string, Span> {
  const spans = new Map<string, Span>();
  const valueStarts = new Map<string, number>();
  let depth = 0;
  let inString = false;
  let escaped = false;
  let stringStart = -1;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') {
        inString = false;
        if (depth === 1 && stringStart >= 0) {
          let key: unknown;
          try {
            key = JSON.parse(text.slice(stringStart, i + 1));
          } catch {
            key = undefined;
          }
          if (typeof key === 'string' && ALL_KEYS.includes(key)) {
            let j = i + 1;
            while (j < text.length && /\s/.test(text[j])) j++;
            if (text[j] === ':') {
              j++;
              while (j < text.length && /\s/.test(text[j])) j++;
              if (!valueStarts.has(key)) valueStarts.set(key, j);
            }
          }
        }
        stringStart = -1;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      stringStart = i;
    } else if (ch === '{' || ch === '[') {
      depth++;
    } else if (ch === '}' || ch === ']') {
      depth--;
    }
  }
  for (const [key, start] of valueStarts) {
    spans.set(key, extractValue(text, start));
  }
  return spans;
}

/** Extract one balanced value starting at `start`; complete only if its span closes. */
function extractValue(text: string, start: number): Span {
  if (start >= text.length) return { complete: false };
  const first = text[start];
  let end = -1;
  if (first === '"') {
    let escaped = false;
    for (let i = start + 1; i < text.length; i++) {
      const ch = text[i];
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') {
        end = i + 1;
        break;
      }
    }
    if (end < 0) return { complete: false };
  } else if (first === '{' || first === '[') {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '{' || ch === '[') depth++;
      else if (ch === '}' || ch === ']') {
        depth--;
        if (depth === 0) {
          end = i + 1;
          break;
        }
      }
    }
    if (end < 0) return { complete: false };
  } else {
    // Scalar (number/true/false/null): runs to the next ',' or '}'.
    let i = start;
    while (i < text.length && text[i] !== ',' && text[i] !== '}') i++;
    if (i >= text.length) return { complete: false };
    end = i;
  }
  try {
    return { complete: true, value: JSON.parse(text.slice(start, end)) };
  } catch {
    return { complete: false };
  }
}

export function salvageSections(text: string, validateSection: SectionValidator): SalvageResult {
  const cleaned = stripFences(text);
  let parsed: Record<string, unknown> | null = null;
  try {
    const whole: unknown = JSON.parse(cleaned);
    if (whole !== null && typeof whole === 'object' && !Array.isArray(whole)) {
      parsed = whole as Record<string, unknown>;
    }
  } catch {
    parsed = null;
  }
  const spans = parsed ? null : extractTopLevel(cleaned);

  const present = (key: string): { found: boolean; complete: boolean; value?: unknown } => {
    if (parsed) {
      return key in parsed
        ? { found: true, complete: true, value: parsed[key] }
        : { found: false, complete: true };
    }
    const span = spans?.get(key);
    if (!span) return { found: false, complete: true };
    return { found: true, complete: span.complete, value: span.value };
  };

  const kept: Partial<Record<BriefSectionKey, unknown>> = {};
  const missing: BriefSectionKey[] = [];

  for (const section of SALVAGE_SECTION_ORDER) {
    if (section === 'overview') {
      const candidate: Record<string, unknown> = {};
      let usable = true;
      for (const key of OVERVIEW_KEYS) {
        const p = present(key);
        if (p.found && !p.complete) usable = false;
        if (p.found && p.complete) candidate[key] = p.value;
      }
      if (!present('overview').found) usable = false;
      if (usable) {
        const v = validateSection('overview', candidate);
        if (v.valid && v.value) {
          kept.overview = v.value;
          continue;
        }
      }
      missing.push('overview');
      continue;
    }
    const field = ITEM_FIELD[section];
    const p = present(field);
    if (p.found && !p.complete) {
      missing.push(section);
      continue;
    }
    // Absent key: the candidate is empty and the section
    // schema decides (item sections default to []), exactly
    // as on the whole-parse path; on the truncated path an
    // absent DEFINING key was handled above by `found` —
    // here absence in truncated text means the array never
    // arrived, so only the parsed path may default it.
    if (!p.found && !parsed) {
      missing.push(section);
      continue;
    }
    const candidate: Record<string, unknown> = p.found ? { [field]: p.value } : {};
    const v = validateSection(section, candidate);
    if (v.valid && v.value) {
      kept[section] = v.value[field];
    } else {
      missing.push(section);
    }
  }
  return { kept, missing };
}
