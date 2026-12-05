export type DatasetFormat = "pretraining" | "alpaca" | "sharegpt";

export interface SourceFile {
  id: string;
  name: string;
  kind: "pdf" | "notes";
  rawText: string;
  cleanedText: string;
  pageCount?: number;
  pages?: string[];
}

export interface CleaningConfig {
  removeHeaders: boolean;
  removeUrls: boolean;
  scrubPii: boolean;
}

export interface ChunkConfig {
  targetTokens: number;
  overlapTokens: number;
  minTokens: number;
}

export interface TextChunk {
  id: string;
  sourceName: string;
  text: string;
  tokenCount: number;
}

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
