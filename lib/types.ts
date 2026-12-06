export type DatasetFormat = "pretraining" | "alpaca" | "sharegpt";

export interface SourceFile {
  id: string;
  name: string;
  kind: "pdf" | "epub" | "notes";
  pageCount?: number;
  characterCount: number;
  chunkCount: number;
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
}

export interface PipelineResult {
  sources: SourceFile[];
  chunks: TextChunk[];
  duplicatesRemoved: number;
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
  | { requestId: number; type: "progress"; message: string }
  | { requestId: number; type: "result"; result: PipelineResult }
  | { requestId: number; type: "rows"; rows: DatasetRow[] }
  | { requestId: number; type: "error"; message: string };

export interface DatasetRow {
  id: string;
  source: string;
  tokenCount: number;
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
