# DatasetForge

DatasetForge turns PDF, EPUB, Markdown, plain-text, and Word documents into datasets for language-model training. PDF/EPUB and DOCX parsing, text cleanup, personal-data scrubbing, token-aware chunking, deduplication, offline row generation, and dataset export happen in a browser Web Worker. Processing has no app-imposed file-size or page-count limit (measured envelope in [EVALS.md](EVALS.md)). The synthesis endpoint receives only batches of up to three extracted chunks; raw files and full books are never uploaded.

### Run locally

```bash
npm install
npm run dev
```

No environment variables or server-side API keys are required for local processing, offline heading-to-instruction generation, or dataset export. To use AI synthesis, select a provider in the studio and supply your own API key. Keys are sent in request headers to the synthesis endpoint and are not logged or persisted by the server. Saving a key is optional and stores it in this browser's `localStorage`; use **Clear saved keys** to remove saved values.

Custom OpenAI-compatible endpoints can be configured in the studio. A local Ollama URL such as `http://localhost:11434/v1` works when DatasetForge is running on the same machine as Ollama.

### Deploy to Vercel

Import the repository into Vercel and deploy with the default Next.js settings. No database or environment secrets are required. Users provide their own provider keys if they choose AI synthesis; offline processing requires no key.

### Build checks

```bash
npm run typecheck
npm run build
```

## Development

```bash
npm ci
npm run dev
npm test
```

Custom model endpoints are disabled by default to prevent server-side request forgery. When self-hosting for your own use, set `ALLOW_CUSTOM_BASE_URL=true`.

Scanned or image-only PDF pages (no extractable text) fall back to local OCR with Tesseract.js, loaded lazily on first use; the document itself is never uploaded, though the first OCR run downloads the OCR engine and English language data. OCR handles printed text, not handwriting.

Every run produces a **quality report** (pages extracted/OCR'd, characters in vs. after cleaning, header/footer lines removed, PII redactions, chunks produced, duplicates removed, and chunks dropped below the minimum size) with a per-source breakdown, plus a raw-vs-cleaned text preview per source. Each chunk carries **provenance** — source file, exact page span, extraction method (text or OCR), and OCR confidence — shown in the dataset table and exported as `metadata` in JSON/JSONL. No file handy? **Try the sample document** on the home screen runs a bundled sample through the real pipeline.

### Measured quality (Phase 1 evals)

Full methodology, corpus sizes, and limits in [EVALS.md](EVALS.md); reproduce with `npm run eval`.

| Capability | Measured | Corpus |
|---|---|---|
| PII detection (validated detectors + review UI) | precision 1.00 / recall 1.00 (baseline regexes: 0.27 / 0.27) | 320 labeled spans, 40 synthetic docs, hard negatives included |
| Near-dedup (MinHash/LSH, 3-word shingles, Jaccard 0.50) | pairwise precision 1.00 / recall 0.54 | 240 chunks, 40 planted clusters |
| Chunk quality scoring | clean prose 0.89-0.98, planted garbage 0.12-0.51 | 12 chunks |
| Scanned-PDF OCR (local Tesseract.js) | CER 0.0% on clean synthetic scan, 95% confidence surfaced per chunk | 2-page image-only PDF, headless Chromium |
| Dedup runtime | 5,000 chunks in ~0.6s | Node, synthetic |

Synthetic corpora prove the mechanisms and catch regressions; they do not prove the same numbers on real documents. Known limitations: person names and addresses are **not** detected (the PII review panel lists every structured redaction for accept/reject, and says names need manual checking); OCR is English printed text only, not handwriting; two-column PDFs and tables extract imperfectly; monospace blocks can collapse line breaks.
