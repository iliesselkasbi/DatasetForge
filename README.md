# DatasetForge

DatasetForge turns PDF, EPUB, Markdown, plain-text, and Word documents into datasets for language-model training. PDF/EPUB and DOCX parsing, text cleanup, personal-data scrubbing, token-aware chunking, deduplication, offline row generation, and dataset export happen in a browser Web Worker. Processing has no app-imposed file-size or page-count limit. The synthesis endpoint receives only batches of up to three extracted chunks; raw files and full books are never uploaded.

### Run locally

```bash
npm install
npm run dev
```

No environment variables or server-side API keys are required for local processing, offline heading-to-instruction generation, or dataset export. To use AI synthesis, select a provider in the studio and supply your own API key. Keys are sent in request headers to the synthesis endpoint and are not logged or persisted by the server. Saving a key is optional and stores it in this browser's `localStorage`; use **Clear saved keys** to remove saved values.

Custom OpenAI-compatible endpoints can be configured in the studio. A local Ollama URL such as `http://localhost:11434/v1` works when DatasetForge is running on the same machine as Ollama.

### Deploy to Vercel

Import the repository into Vercel and deploy with the default Next.js settings. No database or environment secrets are required. The `postinstall` script copies the PDF.js worker into `public/` during dependency installation. Users provide their own provider keys if they choose AI synthesis; offline processing requires no key.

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
