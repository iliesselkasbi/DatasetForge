export type DatasetFormat = "pretraining" | "alpaca" | "sharegpt";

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
}

export interface CleaningConfig {
  removeHeaders: boolean;
  removeUrls: boolean;
  dehyphenate: boolean;
  deduplicate: boolean;
  scrubPii: boolean;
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
}

export interface PipelineResult {
  sources: SourceFile[];
  chunks: TextChunk[];
  duplicatesRemoved: number;
  quality: QualityReport;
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
    };

export type PipelineResponse =
  | { type: "ready" }
  | { requestId: number; type: "progress"; message: string }
  | { requestId: number; type: "result"; result: PipelineResult }
  | { requestId: number; type: "rows"; rows: DatasetRow[] }
  | { requestId: number; type: "error"; message: string };

export interface DatasetRow {
  id: string;
  source: string;
  tokenCount: number;
  provenance?: ChunkProvenance;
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
