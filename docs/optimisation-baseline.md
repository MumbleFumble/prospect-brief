# Optimisation baseline — Prospect Brief

Recorded at opt-001 (branch `opt`, cut from tag `v1.0-rc` = b6a9ace, Nov 30, 2026).
This is a measurement record, not a target list. Re-measure with the same
methods before claiming any optimisation moved a number.

## (a) Input-token counts — fixed prompt snapshots

Method: the project's own estimator, `estimateTokens` in `src/lib/brief.ts`
(`Math.ceil(chars / 4)`), applied to the committed golden fixtures — the
exact bytes the guard (`src/lib/prompt-guard.test.ts`) pins. Fixture inputs:
the fixed SIGNALS / DETECTIONS / NEWS / SELLER / HIRING objects from
`prompt-snapshots.test.ts`. No paid generations were made.

Full-generation prompt (with seller):

| Mode | Chars | Est. input tokens |
| --- | ---: | ---: |
| standard | 3,424 | 856 |
| executive | 3,918 | 980 |
| risk-forward | 3,980 | 995 |
| standard (no seller) | 2,883 | 721 |

Per-section regenerate prompt (with seller), est. input tokens
(chars in parentheses):

| Mode | overview | talkingPoints | risks | opportunities |
| --- | ---: | ---: | ---: | ---: |
| standard | 492 (1,966) | 543 (2,171) | 592 (2,366) | 611 (2,443) |
| executive | 548 (2,192) | 594 (2,376) | 649 (2,595) | 668 (2,671) |
| risk-forward | 557 (2,225) | 608 (2,429) | 662 (2,645) | 672 (2,687) |

Notes: the batch-regenerate path builds from the same per-section builder
(inc-042), so the section table covers it. Mode framing/additions cost
~55–125 est. tokens over standard depending on path and section. Output
budgets are separate and unchanged: BRIEF_MAX_OUTPUT_TOKENS 4096,
BRIEF_MAX_TOTAL_TOKENS 8192 (inc-021).

## (b) WXT build bytes per entrypoint

Method: `npm run build` at b6a9ace, file sizes under `.output/chrome-mv3`
(bytes on disk; chunk hashes in filenames vary per build).

| Entrypoint / asset | Bytes |
| --- | ---: |
| background.js (service worker) | 149,035 |
| sidepanel chunk (chunks/sidepanel-*.js) | 151,371 |
| sidepanel CSS (assets/sidepanel-*.css) | 2,114 |
| sidepanel.html | 485 |
| options chunk (chunks/options-*.js) | 3,318 |
| options CSS (assets/options-*.css) | 441 |
| options.html | 418 |
| shared jsx-runtime chunk (sidepanel + options) | 220,871 |
| manifest.json | 825 |
| icons (16/32/48/128) | 17,110 |
| **Total on disk** | **545,968** |

## (c) Runs-store rates

**Not derivable in this environment.** The runs store is IndexedDB in the
user's browser; no stored run records exist in the repo or this sandbox,
and no rate is invented here.

What the stored data WOULD support, from `RunRecord.outcome.reason`
(`src/lib/runs.ts`, recorded per finished batch item since inc-010):

- Truncation (max_tokens) rate — derivable in principle: records with
  reason `max-tokens` ÷ all records.
- Structured-output parse-failure rate — derivable in principle: records
  with reason `schema-invalid` ÷ all records.
- Retry rate — **not derivable from stored runs, even in principle**: a
  generation that retries internally (invalid response, inc-008/031) and
  then succeeds records a single run with its final outcome; no attempt
  count is stored anywhere. Deriving it would need new instrumentation,
  which is a behaviour change and out of opt-001's scope.

To fill these in: export or inspect the runs store from a live profile
(MAX_RUNS 500 retained), then compute the two derivable rates over the
records present.
