export type DatasetFormat = "pretraining" | "alpaca" | "sharegpt";

/** File type of an export download. */
export type ExportFileType = "jsonl" | "json" | "csv";

/** How alpaca/sharegpt rows are produced: offline templates or BYOK AI. */
export type SynthesisMode = "offline" | "ai";

/**
 * Train/validation/test split settings as persisted in a session:
 * ratios as fractions summing to ~1 (default 0.9 / 0.05 / 0.05),
 * shuffled deterministically by `seed`. Maps onto lib/export/splits.ts
 * SplitOptions as `{ seed, ratios: { train, validation, test }, threshold }`.
 */
export interface SplitConfig {
  train: number;
  validation: number;
  test: number;
  seed: number;
  /** Near-duplicate cluster Jaccard threshold; see SplitOptions. */
  threshold?: number;
}

export type ExtractionMethod = "text" | "ocr";

/** How one page/chapter of a source was extracted. Page is 1-based. */
export interface PageProvenance {
  page: number;
  method: ExtractionMethod;
  /** Tesseract mean confidence 0-100; only for OCR pages. */
  ocrConfidence?: number;
}

/** Where a chunk came from. Page span is exact: blocks are tagged per page. */
export interface ChunkProvenance {
  sourceId: string;
  sourceName: string;
  pageStart?: number;
  pageEnd?: number;
  extractionMethods: ExtractionMethod[];
  /** Lowest OCR confidence among OCR pages in the span, if any. */
  ocrConfidence?: number;
}

export interface SourcePreview {
  raw: string;
  cleaned: string;
  truncated: boolean;
}

export interface SourceFile {
  id: string;
  name: string;
  kind: "pdf" | "epub" | "notes";
  pageCount?: number;
  characterCount: number;
  chunkCount: number;
  ocrPageCount?: number;
  preview?: SourcePreview;
}

/**
 * A source with its extracted raw pages — the unit the pipeline worker
 * holds in memory and the unit persisted to IndexedDB (see
 * lib/storage/db.ts). `preview` is derived during rebuild and is stripped
 * before persisting; `chunkCount`/`ocrPageCount` are likewise recomputed
 * on every rebuild, so persisted values are informational only.
 */
export type PersistedSource = SourceFile & {
  pages: string[];
  pageProvenance?: PageProvenance[];
};

export type PiiType =
  | "email" | "phone" | "ssn" | "credit_card" | "ip" | "iban" | "api_key" | "dob";

/** One PII detection. No redaction happens without a listed finding. */
export interface PiiFinding {
  id: string;
  type: PiiType;
  /** Offsets into the cleaned-page text the detector ran on. */
  start: number;
  end: number;
  text: string;
  /** +/-40 chars of surrounding context for the review UI. */
  context: string;
  confidence: number;
  detector: string;
  sourceId?: string;
  sourceName?: string;
  page?: number;
  accepted: boolean;
}

export interface ChunkQuality {
  /** 0-1 composite; deterministic and explainable (see lib/quality/score.ts). */
  score: number;
  reasons: string[];
}

export interface SourceQuality {
  sourceId: string;
  sourceName: string;
  kind: SourceFile["kind"];
  pagesExtracted: number;
  ocrPages: number;
  charactersIn: number;
  charactersCleaned: number;
  headerFooterLinesRemoved: number;
  piiRedactions: number;
  piiFound: number;
  piiRejected: number;
  meanQualityScore: number;
  lowQualityChunks: number;
  chunksBeforeDedup: number;
  chunksProduced: number;
  duplicatesRemoved: number;
  chunksDroppedBelowMin: number;
  tokensDroppedBelowMin: number;
}

export interface QualityTotals extends Omit<SourceQuality, "sourceId" | "sourceName" | "kind"> {
  sources: number;
}

export interface QualityReport {
  sources: SourceQuality[];
  totals: QualityTotals;
  /** 10 buckets, bucket i = chunks with score in [i/10, (i+1)/10). */
  scoreHistogram: number[];
}

export interface CleaningConfig {
  removeHeaders: boolean;
  removeUrls: boolean;
  dehyphenate: boolean;
  deduplicate: boolean;
  scrubPii: boolean;
  /** Near-duplicate Jaccard threshold (default 0.5, see EVALS.md sweep). */
  dedupThreshold?: number;
  /** PII finding ids the user rejected in review; those spans stay unredacted. */
  rejectedPiiIds?: string[];
}

export interface ChunkConfig {
  targetTokens: number;
  overlapTokens: number;
  minTokens: number;
}

export interface TextChunk {
  id: string;
  sourceId: string;
  sourceName: string;
  text: string;
  tokenCount: number;
  provenance: ChunkProvenance;
  quality?: ChunkQuality;
}

export interface PipelineResult {
  sources: SourceFile[];
  chunks: TextChunk[];
  duplicatesRemoved: number;
  quality: QualityReport;
  piiFindings: PiiFinding[];
  errors: string[];
}

export type PipelineRequest =
  | {
      requestId: number;
      type: "process-files";
      files: File[];
      cleaning: CleaningConfig;
      chunking: ChunkConfig;
    }
  | {
      requestId: number;
      type: "add-extracted";
      id: string;
      name: string;
      kind: "pdf" | "epub";
      pages: string[];
      pageCount: number;
      pageProvenance?: PageProvenance[];
      cleaning: CleaningConfig;
      chunking: ChunkConfig;
    }
  | {
      requestId: number;
      type: "add-text";
      id: string;
      name: string;
      text: string;
      cleaning: CleaningConfig;
      chunking: ChunkConfig;
    }
  | {
      requestId: number;
      type: "configure" | "remove-source";
      sourceId?: string;
      cleaning: CleaningConfig;
      chunking: ChunkConfig;
    }
  | {
      requestId: number;
      type: "offline-rows";
      format: Exclude<DatasetFormat, "pretraining">;
    }
  | {
      requestId: number;
      /** Deep copy of the worker's raw sources, for persistence. */
      type: "snapshot";
    }
  | {
      requestId: number;
      /** Replace all worker sources with `sources` and rebuild. */
      type: "restore";
      sources: PersistedSource[];
      cleaning: CleaningConfig;
      chunking: ChunkConfig;
    };

export type PipelineResponse =
  | { type: "ready" }
  | { requestId: number; type: "progress"; message: string }
  | { requestId: number; type: "result"; result: PipelineResult }
  | { requestId: number; type: "rows"; rows: DatasetRow[] }
  | { requestId: number; type: "snapshot"; sources: PersistedSource[] }
  | { requestId: number; type: "error"; message: string };

export interface DatasetRow {
  id: string;
  source: string;
  tokenCount: number;
  provenance?: ChunkProvenance;
  qualityScore?: number;
  qualityReasons?: string[];
  text?: string;
  instruction?: string;
  input?: string;
  output?: string;
  conversations?: Array<{ from: "human" | "gpt"; value: string }>;
}

export type ProviderName =
  | "google"
  | "groq"
  | "openrouter"
  | "openai"
  | "anthropic"
  | "custom";

export interface ProviderConfig {
  provider: ProviderName;
  model: string;
  apiKey: string;
  baseUrl?: string;
}
