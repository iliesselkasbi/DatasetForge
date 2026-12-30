# DatasetForge

**Turn sensitive documents into training data you can trust — without uploading them.**

<!-- TODO(Soam): replace with the production URL after deploying to Vercel. -->
**Live demo:** _deploy pending — run locally below, or click **Try the sample document** on the home screen._

![DatasetForge landing page](docs/landing.jpg)

DatasetForge extracts, OCRs, cleans, deduplicates, and PII-scrubs PDFs, EPUBs, Word docs, Markdown, and notes **entirely in your browser**, then shows you exactly where every dataset row came from. It is built for researchers, legal-aid workers, journalists, and small teams who want a fine-tuning or RAG dataset from documents that must not leave their machine — and for indie ML tinkerers who want Alpaca/ShareGPT/pretraining JSONL without writing a Python pipeline.

It is **not** a RAG chat app, a training platform, or a cloud document service. There are no accounts and no uploads: extraction, cleaning, chunking, dedup, quality scoring, and export run in a Web Worker on your device. The only network calls are (a) the first OCR run downloading the Tesseract.js engine + English language data (your document is never sent), and (b) optional AI synthesis, which receives batches of up to three extracted chunks with your own API key — raw files and full books are never uploaded.

## What it does

- **Extraction + OCR:** PDF/EPUB/DOCX/MD/TXT parsing; scanned or image-only PDF pages fall back to local Tesseract.js OCR (printed English, not handwriting), loaded lazily only when a page needs it.
- **Cleaning:** header/footer removal, de-hyphenation, URL stripping, exact + near-duplicate removal (MinHash/LSH).
- **PII scrubbing with human review:** validated detectors (email, phone, SSN, credit card, IP, IBAN, API keys, DOB-in-context) list every finding with context; you accept/reject each redaction before export. **Person names and addresses are not detected** — the review panel says so, and they need manual checking.
- **Quality report + provenance:** every run reports pages extracted/OCR'd, characters in vs. after cleaning, redactions, duplicates, and dropped chunks. Each chunk carries source file, exact page span, extraction method, OCR confidence, and an explainable quality score — shown in the table and exported as `metadata`.
- **Export preview:** see the exact file content (byte-exact Raw view) before downloading, for Pretraining / Alpaca / ShareGPT in JSONL, JSON, or CSV.
- **Train/validation/test splits:** seeded, reproducible splits with a near-duplicate leakage guard — near-dupe clusters never straddle splits, because that inflates evals. Download a Hugging Face–ready zip (`data/train.jsonl`, `data/validation.jsonl`, `data/test.jsonl`, plus a generated dataset card `README.md` with sources, cleaning config, PII summary, quality stats, split seed/sizes, limitations, and a license placeholder you must fill in).
- **Session persistence:** work is saved in your browser's IndexedDB so a refresh doesn't nuke it; resume or start fresh on return, and **Clear saved data** wipes it. Nothing is stored on a server.
- **Synthesis (optional):** offline heading-to-instruction rows locally, or AI synthesis with your own provider key (sent in request headers, never logged or persisted server-side; saving a key is opt-in `localStorage`).

![Dataset view with quality report, provenance, and quality badges](docs/dataset.jpg)

![PII review: every redaction listed for accept/reject](docs/pii-review.jpg)

![Export preview: exact output file before downloading](docs/export-preview.jpg)

## Measured quality

Every number below is reproduced by `npm run eval`; full methodology, corpus sizes, and limits in [EVALS.md](EVALS.md).

| Capability | Measured | Corpus |
|---|---|---|
| PII detection (validated detectors + review UI) | precision 1.00 / recall 1.00 (baseline regexes: 0.27 / 0.27) | 320 labeled spans, 40 synthetic docs, hard negatives included |
| Near-dedup (MinHash/LSH, 3-word shingles, Jaccard 0.50) | pairwise precision 1.00 / recall 0.54 (F1 0.70) | 240 chunks, 40 planted clusters |
| Chunk quality scoring | clean prose 0.89–0.98, planted garbage 0.12–0.51 | 12 chunks |
| Scanned-PDF OCR (local Tesseract.js) | CER 0.0% on a clean synthetic scan, 95% confidence surfaced per chunk | 2-page image-only PDF, headless Chromium |
| Dedup runtime | 5,000 chunks in ~0.6s | Node, synthetic |

Synthetic corpora prove the mechanisms and catch regressions; they do not prove the same numbers on real documents. The perfect PII score means the validation gates (libphonenumber `isValid()`, SSA ranges, Luhn, IBAN mod-97) reject hard negatives — not that real case files score 1.00.

## Architecture

```mermaid
flowchart LR
  subgraph Browser["Your browser (nothing uploads)"]
    UI["Next.js UI<br/>landing · review · export preview"]
    MW["Main thread<br/>PDF/EPUB extraction (pdf.js)"]
    OCR["OCR worker<br/>Tesseract.js, lazy-loaded"]
    PW["Pipeline Web Worker<br/>clean · PII · chunk · dedup · quality"]
    IDB[("IndexedDB<br/>session persistence")]
    UI --> MW
    MW -->|"scanned pages only"| OCR
    MW --> PW
    OCR --> PW
    PW -->|"chunks + provenance + quality report"| UI
    UI <--> IDB
  end
  UI -.->|"optional, BYOK: ≤3 chunks/batch"| API["/api/synthesize<br/>your provider key"]
```

The pipeline worker owns source state and rebuilds deterministically from extracted pages + config, which is what makes PII accept/reject, cleaning-rule changes, and session restore exact rather than approximate. Worker requests have a ready-handshake and inactivity timeout with respawn, so a dead worker surfaces an error instead of hanging the UI.

## The debugging story

DatasetForge originally appeared to do nothing on a 2-page PDF. Three silent failures were stacked: (1) header/footer detection treated a line appearing once on 2 pages as "repeated" (>40% threshold) and deleted the entire short document; (2) chunks below the 40-token minimum were dropped with no UI feedback; (3) the worker replied with `self.postMessage(message, "*")` — Window syntax — so **every** worker reply threw, and with no request timeout the UI hung forever. Each was reproduced, root-caused, fixed, and regression-tested; the quality report, provenance, export preview, and worker handshake/timeout exist so this class of failure can never be silent again.

## Quickstart

```bash
npm ci
npm run dev        # http://localhost:3000
npm test           # unit + eval tests
npm run eval       # reproduce the quality numbers (writes evals/results.json)
npm run typecheck
npm run build
```

No environment variables or server-side API keys are required (see [.env.example](.env.example)). Custom OpenAI-compatible endpoints (e.g. local Ollama at `http://localhost:11434/v1`) are disabled by default to prevent SSRF; when self-hosting for your own use, set `ALLOW_CUSTOM_BASE_URL=true`. Do not enable it on a public deployment.

## Deploy to Vercel

1. Push this repo to GitHub.
2. In [Vercel](https://vercel.com/new), **Add New → Project** and import the repository.
3. Keep the default Next.js settings (framework preset: Next.js; build command `npm run build`; no root-directory change). Add **no** environment variables — none are required, and `ALLOW_CUSTOM_BASE_URL` must stay unset in production.
4. Deploy, then open the production URL and run the smoke checklist: sample document → quality report → Scrub PII → review/reject a finding → Preview output (Raw) → download; upload a scanned PDF and confirm OCR progress + `OCR xx%` origin; refresh mid-session and confirm the resume prompt; clear saved data and confirm a fresh start.
5. Optionally add a custom domain in Project → Settings → Domains, then update the Live demo link at the top of this README.

## Limitations (honest list)

- Person names and addresses are **not** detected; structured PII only, with human review.
- OCR is English printed text only — not handwriting, not other languages (yet).
- Two-column PDFs and tables extract imperfectly; monospace blocks can collapse line breaks.
- First OCR run downloads engine + language data from the Tesseract.js CDN defaults; "offline" is precise only after first load/OCR use.
- Eval numbers are synthetic-corpus measurements with stated limits, not real-world guarantees.
- Very large books are bounded by browser memory; the measured envelope is in [EVALS.md](EVALS.md).
