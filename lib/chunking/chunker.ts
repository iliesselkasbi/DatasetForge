import { encodingForModel } from "js-tiktoken";
import type {
  ChunkConfig,
  ChunkProvenance,
  ExtractionMethod,
  SourceFile,
  TextChunk,
} from "@/lib/types";

const tokenizer = encodingForModel("gpt-4o");

export function countTokens(text: string): number {
  return tokenizer.encode(text).length;
}

function splitOversized(text: string, target: number): string[] {
  if (/^```[\s\S]*^```\s*$/m.test(text)) return [text];
  const sentences = text.match(/[^.!?]+[.!?]+["')\]]*|[^.!?]+$/g) ?? [text];
  const parts: string[] = [];
  let current = "";

  for (const sentence of sentences) {
    const candidate = current ? `${current} ${sentence.trim()}` : sentence.trim();
    if (current && countTokens(candidate) > target) {
      parts.push(current);
      current = sentence.trim();
      continue;
    }

    if (!current && countTokens(candidate) > target) {
      let remainder = candidate;
      while (countTokens(remainder) > target) {
        let low = 1;
        let high = remainder.length;
        while (low < high) {
          const middle = Math.ceil((low + high) / 2);
          if (countTokens(remainder.slice(0, middle)) <= target) low = middle;
          else high = middle - 1;
        }
        let boundary = remainder.lastIndexOf(" ", low);
        if (boundary < Math.floor(low * 0.6)) boundary = low;
        parts.push(remainder.slice(0, boundary).trim());
        remainder = remainder.slice(boundary).trim();
      }
      current = remainder;
    } else {
      current = candidate;
    }
  }
  if (current) parts.push(current);
  return parts;
}

function splitIntoBlocks(text: string): string[] {
  const blocks: string[] = [];
  let buffer: string[] = [];
  let inCodeFence = false;

  for (const line of text.split("\n")) {
    if (line.trimStart().startsWith("```")) inCodeFence = !inCodeFence;
    if (!inCodeFence && /^#{1,6}\s/.test(line) && buffer.length) {
      blocks.push(buffer.join("\n").trim());
      buffer = [];
    }
    if (!inCodeFence && !line.trim() && buffer.length && buffer.at(-1)?.trim()) {
      blocks.push(buffer.join("\n").trim());
      buffer = [];
      continue;
    }
    buffer.push(line);
  }
  if (buffer.length) blocks.push(buffer.join("\n").trim());
  return blocks.filter(Boolean);
}

/** One cleaned page/chapter with its extraction provenance. */
export interface ChunkSourcePage {
  page: number;
  text: string;
  method: ExtractionMethod;
  ocrConfidence?: number;
}

export interface ChunkSource extends Pick<SourceFile, "id" | "name"> {
  /** Cleaned text for the whole source (used when pages are not supplied). */
  cleanedText: string;
  /**
   * Cleaned pages, when available. Blocks are tagged with the page they came
   * from, so chunk page spans are exact rather than estimated after joining.
   */
  pages?: ChunkSourcePage[];
}

interface Block {
  text: string;
  pageStart?: number;
  pageEnd?: number;
  methods: ExtractionMethod[];
  ocrConfidences: number[];
}

export interface ChunkingResult {
  chunks: TextChunk[];
  /** Per-source dropped tail fragments below minTokens. */
  droppedBySource: Map<string, { chunks: number; tokens: number }>;
}

function provenanceFor(
  source: ChunkSource,
  blocks: Block[],
): ChunkProvenance {
  const starts = blocks.map((b) => b.pageStart).filter((p): p is number => p !== undefined);
  const ends = blocks.map((b) => b.pageEnd).filter((p): p is number => p !== undefined);
  const methods = [...new Set(blocks.flatMap((b) => b.methods))];
  const confidences = blocks.flatMap((b) => b.ocrConfidences);
  return {
    sourceId: source.id,
    sourceName: source.name,
    ...(starts.length ? { pageStart: Math.min(...starts), pageEnd: Math.max(...ends) } : {}),
    extractionMethods: methods.length ? methods : ["text"],
    ...(confidences.length ? { ocrConfidence: Math.min(...confidences) } : {}),
  };
}

export function createChunksWithStats(
  sources: ChunkSource[],
  config: ChunkConfig,
): ChunkingResult {
  const output: TextChunk[] = [];
  const droppedBySource = new Map<string, { chunks: number; tokens: number }>();

  for (const source of sources) {
    const pageTexts: Array<{ page?: number; text: string; method: ExtractionMethod; ocrConfidence?: number }> =
      source.pages?.length
        ? source.pages
        : [{ text: source.cleanedText, method: "text" as const }];
    const blocks: Block[] = pageTexts.flatMap((page) =>
      splitIntoBlocks(page.text).map((text) => ({
        text,
        pageStart: page.page,
        pageEnd: page.page,
        methods: [page.method],
        ocrConfidences:
          page.method === "ocr" && page.ocrConfidence !== undefined
            ? [page.ocrConfidence]
            : [],
      })),
    );
    const expanded = blocks.flatMap((block) =>
      countTokens(block.text) > config.targetTokens
        ? splitOversized(block.text, config.targetTokens).map((text) => ({ ...block, text }))
        : [block],
    );
    let current: Block[] = [];
    const chunksBeforeSource = output.length;

    const flush = (allowBelowMin = false) => {
      if (!current.length) return;
      const text = current.map((b) => b.text).join("\n\n").trim();
      const tokenCount = countTokens(text);
      if (text && (allowBelowMin || tokenCount >= config.minTokens)) {
        output.push({
          id: `${source.id}-${output.length}`,
          sourceId: source.id,
          sourceName: source.name,
          text,
          tokenCount,
          provenance: provenanceFor(source, current),
        });
      } else if (text) {
        const dropped = droppedBySource.get(source.id) ?? { chunks: 0, tokens: 0 };
        dropped.chunks += 1;
        dropped.tokens += tokenCount;
        droppedBySource.set(source.id, dropped);
      }
      current = [];
    };

    for (const block of expanded) {
      const combined = [...current, block].map((b) => b.text).join("\n\n");
      if (current.length && countTokens(combined) > config.targetTokens) {
        const previous = current;
        flush();
        if (config.overlapTokens > 0) {
          const overlap: Block[] = [];
          for (let i = previous.length - 1; i >= 0; i -= 1) {
            const candidate = [previous[i], ...overlap];
            if (countTokens(candidate.map((b) => b.text).join("\n\n")) > config.overlapTokens) break;
            overlap.unshift(previous[i]);
          }
          current = overlap;
        }
      }
      current.push(block);
    }
    // A non-empty source must never silently vanish just because the whole
    // document is smaller than minTokens. Tail fragments of larger sources
    // (which already produced chunks) still respect minTokens.
    flush(output.length === chunksBeforeSource);
  }

  return { chunks: output, droppedBySource };
}

export function createChunks(sources: ChunkSource[], config: ChunkConfig): TextChunk[] {
  return createChunksWithStats(sources, config).chunks;
}
