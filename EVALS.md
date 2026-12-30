# DatasetForge evals

Every quality number in the README comes from here. Reproduce with:

```bash
npm run eval   # writes evals/results.json
```

Corpora are synthetic and generated deterministically in `evals/corpus.ts`
(seeded RNG, labeled by construction). Synthetic numbers do **not**
transfer automatically to real documents — they catch regressions and
compare design choices. Corpus limits are stated next to each number.

## PII detection

Corpus: 40 synthetic case-note documents, 320 labeled spans (40 each of
email, phone, SSN, credit card, IP, IBAN, API key, date of birth), plus
2 hard negatives per document (dates, ISBNs, order numbers, dollar
amounts, invalid SSNs/cards/IPs/IBANs, invalid phone shapes). Person
names appear in the documents but are **not labeled or detected** —
names/addresses are a documented limitation (regex cannot do NER
honestly); the review UI says so.

Exact-span matching, per type and overall:

| Detector | Precision | Recall | F1 | TP | FP | FN |
|---|---|---|---|---|---|---|
| Baseline: old 3 regexes (email/IP/phone-shape) | 0.27 | 0.27 | 0.27 | 87 | 238 | 233 |
| **v2: validated detectors (`lib/pii/`)** | **1.00** | **1.00** | **1.00** | 320 | 0 | 0 |

Baseline phone precision was 0.07: the old pattern ate dates, ISBNs,
cards, and order numbers. v2 candidates come from regexes but acceptance
comes from validation — libphonenumber `isValid()`, SSA area/group/serial
rules, Luhn, IBAN mod-97, IP octet ranges, DOB only in explicit context.

Read the perfect score correctly: the corpus is synthetic and the
detectors were built against the same entity shapes. It proves the
validation gates work and hard negatives are rejected; it does not prove
1.00 on real case files. Real-world recall will be lower (unusual
formats, OCR errors, names/addresses undetected by design).

## Near-duplicate detection

Corpus: 240 chunks — 40 planted clusters (exact dupe + 5%/10%/20%
token-edit near-dupes) plus 40 same-topic hard negatives. Pairwise
precision/recall against planted clusters, sweeping shingle size and
Jaccard threshold (full table in `evals/results.json`):

| Config | Precision | Recall | F1 |
|---|---|---|---|
| Old default: 5-word shingles, threshold 0.85 | 1.00 | 0.16 | 0.27 |
| **New default: 3-word shingles, threshold 0.50** | **1.00** | **0.54** | **0.70** |
| Best on this corpus: 3-word, threshold 0.30 | 1.00 | 0.88 | 0.94 |

Why: a 10% token edit destroys most 5-word shingles, so Jaccard at
threshold 0.85 almost never fires. The default stops at 0.50 rather than
the corpus-optimal 0.30 because the hard negatives here are random
word-soup; real prose shares phrases across distinct chunks, so 0.30
would over-merge. The threshold is exposed in Cleaning Rules.

Runtime (sandbox, Node): 1,000 chunks ≈ 0.1s, 5,000 chunks ≈ 0.6s.

## Chunk quality scoring

Deterministic signals (dictionary-word ratio, alpha ratio, symbol
density, repeated-line ratio, line/word length, English trigram rate,
OCR-confidence cap) with reason codes. On 6 clean prose vs 6 planted
garbage chunks (symbol soup, repeated boilerplate, leetspeak OCR noise,
fragmented lines, non-English, copyright boilerplate): clean scored
0.89–0.98, garbage 0.12–0.51, separation 11/12 at the 0.7/0.4 lines.
The miss is Spanish prose at 0.51 — the scorer is English-biased by
design and says so via the `NON_ENGLISH_OR_GARBAGE` reason.

## Extraction cleaning

Synthetic 4-page document with repeated header/footer and page numbers:
header/footer removed on all pages, CER 0.00 vs ground-truth body text.
This is a text-level check of the cleaner only; PDF layout extraction
(two-column, tables, monospace) has known flaws listed in the README
limitations and is not yet corpus-measured.

## OCR

Verified end-to-end in headless Chromium (production build, real file
upload): a 2-page image-only PDF (rendered text at 200 DPI, no text
layer, 1,584 chars ground truth) produced 1 chunk with Origin
`pp.1-2 · OCR 95%`, quality report showing 2/2 pages OCR'd, in ~10s
including first-run engine download. Extracted text was
character-identical to ground truth (**CER 0.0%**) — a clean synthetic
scan, so treat this as best case, not a degradation curve. Skew/noise/
low-DPI variants remain unmeasured.

## Pipeline perf envelope

Synthetic books (450 words/page, chunk + dedup, Node in sandbox):
10 pages ≈ 50ms, 100 pages ≈ 0.4s. Browser numbers will differ; the
point is the pipeline is not the bottleneck at book scale. The old
"no app-imposed limit" claim remains about limits, not measured
memory ceilings — a 500-page browser run is still unmeasured.

## What is not measured yet

- Real-document PII/extraction accuracy (needs a labeled real corpus)
- PDF layout cases: two-column reading order, tables, monospace blocks
- OCR degradation curve (DPI/skew/noise) beyond the clean-scan check above
- 500-page browser memory ceiling
- Name/address detection (not implemented; see PII section)
