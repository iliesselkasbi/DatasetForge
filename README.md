This is a [Next.js](https://nextjs.org) project bootstrapped with [`create-next-app`](https://nextjs.org/docs/app/api-reference/cli/create-next-app).

## Getting Started

First, run the development server:

```bash
npm run dev
# or
yarn dev
# or
pnpm dev
# or
bun dev
```

Open [http://localhost:3000](http://localhost:3000) with your browser to see the result.

You can start editing the page by modifying `app/page.tsx`. The page auto-updates as you edit the file.

This project uses [`next/font`](https://nextjs.org/docs/app/building-your-application/optimizing/fonts) to automatically optimize and load [Geist](https://vercel.com/font), a new font family for Vercel.

## Learn More

To learn more about Next.js, take a look at the following resources:

- [Next.js Documentation](https://nextjs.org/docs) - learn about Next.js features and API.
- [Learn Next.js](https://nextjs.org/learn) - an interactive Next.js tutorial.

You can check out [the Next.js GitHub repository](https://github.com/vercel/next.js) - your feedback and contributions are welcome!

## Deploy on Vercel

The easiest way to deploy your Next.js app is to use the [Vercel Platform](https://vercel.com/new?utm_medium=default-template&filter=next.js&utm_source=create-next-app&utm_campaign=create-next-app-readme) from the creators of Next.js.

Check out our [Next.js deployment documentation](https://nextjs.org/docs/app/building-your-application/deploying) for more details.

## DatasetForge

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
