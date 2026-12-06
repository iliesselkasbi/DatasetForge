import { createChunks } from "@/lib/chunking/chunker";
import { cleanText } from "@/lib/cleaning/cleaner";
import { removeDuplicateChunks } from "@/lib/cleaning/dedup";
import { extractNotes } from "@/lib/parsers/notes";
import { makeOfflineRows } from "@/lib/synthesizers/heuristic";
import type {
  CleaningConfig,
  ChunkConfig,
  PipelineRequest,
  PipelineResponse,
  PipelineResult,
  SourceFile,
  TextChunk,
} from "@/lib/types";

interface RawSource extends SourceFile {
  pages: string[];
}

const sources: RawSource[] = [];
let currentChunks: TextChunk[] = [];
let jobQueue = Promise.resolve();

function post(message: PipelineResponse): void {
  self.postMessage(message, "*");
}

async function readFile(file: File, requestId: number): Promise<RawSource> {
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const name = file.name;
  const lowerName = name.toLocaleLowerCase();
  if (lowerName.endsWith(".pdf") || lowerName.endsWith(".epub")) {
    throw new Error("PDF and EPUB extraction must run on the main thread.");
  }
  post({ requestId, type: "progress", message: `Reading ${name}` });
  const pages = [await extractNotes(file)];
  if (!pages.some((page) => page.trim())) {
    throw new Error("This file did not contain extractable text.");
  }

  return {
    id,
    name,
    kind: "notes",
    characterCount: pages.reduce((total, page) => total + page.length, 0),
    chunkCount: 0,
    pages,
  };
}

function rebuild(
  cleaning: CleaningConfig,
  chunking: ChunkConfig,
  errors: string[] = [],
): PipelineResult {
  const cleanedSources = sources.map((source) => ({
    id: source.id,
    name: source.name,
    cleanedText: cleanText(source.pages.join("\n\n"), cleaning, source.pages),
  }));
  const allChunks = createChunks(cleanedSources, chunking);
  const deduplicated = cleaning.deduplicate
    ? removeDuplicateChunks(allChunks)
    : { chunks: allChunks, removed: 0 };
  currentChunks = deduplicated.chunks;
  const chunksBySource = new Map<string, number>();
  for (const chunk of deduplicated.chunks) {
    chunksBySource.set(chunk.sourceId, (chunksBySource.get(chunk.sourceId) ?? 0) + 1);
  }

  return {
    sources: sources.map((source) => ({
      id: source.id,
      name: source.name,
      kind: source.kind,
      pageCount: source.pageCount,
      characterCount: source.characterCount,
      chunkCount: chunksBySource.get(source.id) ?? 0,
    })),
    chunks: deduplicated.chunks,
    duplicatesRemoved: deduplicated.removed,
    errors,
  };
}

async function handle(request: PipelineRequest): Promise<void> {
  if (request.type === "offline-rows") {
    post({
      requestId: request.requestId,
      type: "rows",
      rows: makeOfflineRows(currentChunks, request.format),
    });
    return;
  }

  const errors: string[] = [];
  if (request.type === "process-files") {
    for (const file of request.files) {
      try {
        sources.push(await readFile(file, request.requestId));
      } catch (error) {
        errors.push(`${file.name}: ${error instanceof Error ? error.message : "Could not read this file."}`);
      }
    }
  } else if (request.type === "add-extracted") {
    if (!request.pages.some((page) => page.trim())) {
      throw new Error(`${request.name} did not contain extractable text.`);
    }
    sources.push({
      id: request.id,
      name: request.name,
      kind: request.kind,
      pageCount: request.pageCount,
      characterCount: request.pages.reduce((total, page) => total + page.length, 0),
      chunkCount: 0,
      pages: request.pages,
    });
  } else if (request.type === "add-text") {
    sources.push({
      id: request.id,
      name: request.name,
      kind: "notes",
      characterCount: request.text.length,
      chunkCount: 0,
      pages: [request.text],
    });
  } else if (request.type === "remove-source" && request.sourceId) {
    const index = sources.findIndex((source) => source.id === request.sourceId);
    if (index >= 0) sources.splice(index, 1);
  }

  const result = rebuild(request.cleaning, request.chunking, errors);
  post({ requestId: request.requestId, type: "result", result });
}

self.addEventListener("message", (event: MessageEvent<PipelineRequest>) => {
  jobQueue = jobQueue
    .then(() => handle(event.data))
    .catch((error: unknown) => {
      post({
        requestId: event.data.requestId,
        type: "error",
        message: error instanceof Error ? error.message : "The local processing pipeline failed.",
      });
    });
});
