import { createChunksWithStats } from "@/lib/chunking/chunker";
import { cleanTextWithStats } from "@/lib/cleaning/cleaner";
import { buildQualityReport, scoreHistogram } from "@/lib/quality/report";
import { scoreChunk } from "@/lib/quality/score";
import { removeDuplicateChunks } from "@/lib/cleaning/dedup";
import { extractNotes } from "@/lib/parsers/notes";
import { makeOfflineRows } from "@/lib/synthesizers/heuristic";
import { clonePersistedSource, parsePersistedSource } from "@/lib/storage/db";
import type {
  CleaningConfig,
  SourceQuality,
  ChunkConfig,
  PersistedSource,
  PipelineRequest,
  PipelineResponse,
  PipelineResult,
  PiiFinding,
  TextChunk,
} from "@/lib/types";

const PREVIEW_LIMIT = 4000;

function preview(raw: string, cleaned: string) {
  return {
    raw: raw.slice(0, PREVIEW_LIMIT),
    cleaned: cleaned.slice(0, PREVIEW_LIMIT),
    truncated: raw.length > PREVIEW_LIMIT || cleaned.length > PREVIEW_LIMIT,
  };
}

const sources: PersistedSource[] = [];
let currentChunks: TextChunk[] = [];
let jobQueue = Promise.resolve();

function post(message: PipelineResponse): void {
  // DedicatedWorkerGlobalScope.postMessage takes (message, transfer?) —
  // the Window-style "*" targetOrigin throws "Overload resolution failed"
  // and silently kills every reply.
  self.postMessage(message);
}

async function readFile(file: File, requestId: number): Promise<PersistedSource> {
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
  // Clean per page so blocks keep exact page provenance. Repeated
  // header/footer detection still sees all raw pages of the source.
  const prepared = sources.map((source) => {
    let piiRedactions = 0;
    let headerFooterLinesRemoved = 0;
    const piiFindings: PiiFinding[] = [];
    const pages = source.pages.map((rawPage, index) => {
      const result = cleanTextWithStats(rawPage, cleaning, source.pages, {
        sourceId: source.id,
        sourceName: source.name,
        page: source.pageProvenance?.[index]?.page ?? index + 1,
      });
      piiRedactions += result.piiRedactions;
      piiFindings.push(...result.piiFindings);
      headerFooterLinesRemoved += result.headerFooterLinesRemoved;
      const provenance = source.pageProvenance?.[index];
      return {
        page: provenance?.page ?? index + 1,
        text: result.text,
        method: provenance?.method ?? ("text" as const),
        ocrConfidence: provenance?.ocrConfidence,
      };
    });
    const cleanedText = pages.map((page) => page.text).filter(Boolean).join("\n\n");
    return { source, pages, cleanedText, piiRedactions, headerFooterLinesRemoved, piiFindings };
  });

  const { chunks: allChunks, droppedBySource } = createChunksWithStats(
    prepared.map(({ source, pages, cleanedText }) => ({
      id: source.id,
      name: source.name,
      cleanedText,
      pages,
    })),
    chunking,
  );
  const deduplicated = cleaning.deduplicate
    ? removeDuplicateChunks(allChunks, { threshold: cleaning.dedupThreshold })
    : { chunks: allChunks, removed: 0 };
  for (const chunk of deduplicated.chunks) {
    chunk.quality = scoreChunk(chunk.text, chunk.provenance.ocrConfidence);
  }
  currentChunks = deduplicated.chunks;

  const countBySource = (chunks: TextChunk[]) => {
    const counts = new Map<string, number>();
    for (const chunk of chunks) counts.set(chunk.sourceId, (counts.get(chunk.sourceId) ?? 0) + 1);
    return counts;
  };
  const beforeBySource = countBySource(allChunks);
  const chunksBySource = countBySource(deduplicated.chunks);

  const qualitySources: SourceQuality[] = prepared.map(
    ({ source, pages, cleanedText, piiRedactions, headerFooterLinesRemoved, piiFindings }) => {
      const before = beforeBySource.get(source.id) ?? 0;
      const produced = chunksBySource.get(source.id) ?? 0;
      const dropped = droppedBySource.get(source.id) ?? { chunks: 0, tokens: 0 };
      return {
        sourceId: source.id,
        sourceName: source.name,
        kind: source.kind,
        pagesExtracted: source.pages.length,
        ocrPages: pages.filter((page) => page.method === "ocr").length,
        charactersIn: source.pages.reduce((total, page) => total + page.length, 0),
        charactersCleaned: cleanedText.length,
        headerFooterLinesRemoved,
        piiRedactions,
        piiFound: piiFindings.length,
        piiRejected: piiFindings.filter((finding) => !finding.accepted).length,
        meanQualityScore: (() => {
          const own = deduplicated.chunks.filter((chunk) => chunk.sourceId === source.id);
          return own.length
            ? own.reduce((sum, chunk) => sum + (chunk.quality?.score ?? 0), 0) / own.length
            : 0;
        })(),
        lowQualityChunks: deduplicated.chunks.filter(
          (chunk) => chunk.sourceId === source.id && (chunk.quality?.score ?? 1) < 0.4,
        ).length,
        chunksBeforeDedup: before,
        chunksProduced: produced,
        duplicatesRemoved: before - produced,
        chunksDroppedBelowMin: dropped.chunks,
        tokensDroppedBelowMin: dropped.tokens,
      };
    },
  );

  const warnings = [...errors];
  for (const source of sources) {
    if ((chunksBySource.get(source.id) ?? 0) === 0) {
      warnings.push(
        `${source.name}: produced 0 chunks. Its text may have been removed by cleaning rules, ` +
          "or it is below the minimum chunk size — try lowering Min tokens or disabling header/footer removal.",
      );
    }
  }

  return {
    sources: prepared.map(({ source, pages, cleanedText }) => ({
      id: source.id,
      name: source.name,
      kind: source.kind,
      pageCount: source.pageCount,
      characterCount: source.characterCount,
      chunkCount: chunksBySource.get(source.id) ?? 0,
      ocrPageCount: pages.filter((page) => page.method === "ocr").length,
      preview: preview(source.pages.join("\n\n"), cleanedText),
    })),
    chunks: deduplicated.chunks,
    duplicatesRemoved: deduplicated.removed,
    quality: {
      ...buildQualityReport(qualitySources),
      scoreHistogram: scoreHistogram(
        deduplicated.chunks.map((chunk) => chunk.quality?.score ?? 0),
      ),
    },
    piiFindings: prepared.flatMap((entry) => entry.piiFindings).slice(0, 2000),
    errors: warnings,
  };
}

async function handle(request: PipelineRequest): Promise<void> {
  if (request.type === "snapshot") {
    // Deep copy: the caller persists this; later worker mutations
    // (remove-source, restore) must not alias into the saved record.
    post({
      requestId: request.requestId,
      type: "snapshot",
      sources: sources.map(clonePersistedSource),
    });
    return;
  }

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
      pageProvenance: request.pageProvenance,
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
  } else if (request.type === "restore") {
    // Validate before replacing anything: a malformed saved session must
    // not wipe sources the user currently has loaded.
    const restored: PersistedSource[] = [];
    const seenIds = new Set<string>();
    for (const entry of request.sources) {
      const source = parsePersistedSource(entry);
      if (source === null || seenIds.has(source.id)) {
        throw new Error(
          "Cannot restore the saved session: its source data is malformed. " +
            "Your currently loaded sources were left unchanged.",
        );
      }
      seenIds.add(source.id);
      restored.push({
        ...source,
        // Derived fields are recomputed by rebuild; don't trust stored ones.
        characterCount: source.pages.reduce((total, page) => total + page.length, 0),
        chunkCount: 0,
        ocrPageCount: undefined,
      });
    }
    sources.length = 0;
    sources.push(...restored);
  } else if (request.type === "remove-source" && request.sourceId) {
    const index = sources.findIndex((source) => source.id === request.sourceId);
    if (index >= 0) sources.splice(index, 1);
  }

  post({ requestId: request.requestId, type: "progress", message: "Processing sources…" });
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

// Ready handshake: main thread waits for this before sending jobs.
post({ type: "ready" });
