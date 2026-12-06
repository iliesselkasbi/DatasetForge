import { encodingForModel } from "js-tiktoken";
import type { ChunkConfig, SourceFile, TextChunk } from "@/lib/types";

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

export function createChunks(
  sources: Array<Pick<SourceFile, "id" | "name"> & { cleanedText: string }>,
  config: ChunkConfig,
): TextChunk[] {
  const output: TextChunk[] = [];

  for (const source of sources) {
    const blocks = splitIntoBlocks(source.cleanedText);
    const expanded = blocks.flatMap((block) =>
      countTokens(block) > config.targetTokens
        ? splitOversized(block, config.targetTokens)
        : [block],
    );
    let current: string[] = [];

    const flush = () => {
      if (!current.length) return;
      const text = current.join("\n\n").trim();
      const tokenCount = countTokens(text);
      if (tokenCount >= config.minTokens) {
        output.push({
          id: `${source.id}-${output.length}`,
          sourceId: source.id,
          sourceName: source.name,
          text,
          tokenCount,
        });
      }
      current = [];
    };

    for (const block of expanded) {
      const combined = [...current, block].join("\n\n");
      if (current.length && countTokens(combined) > config.targetTokens) {
        const previous = current.join("\n\n");
        flush();
        if (config.overlapTokens > 0) {
          const paragraphs = previous.split(/\n\n/);
          const overlap: string[] = [];
          for (let i = paragraphs.length - 1; i >= 0; i -= 1) {
            const candidate = [paragraphs[i], ...overlap].join("\n\n");
            if (countTokens(candidate) > config.overlapTokens) break;
            overlap.unshift(paragraphs[i]);
          }
          current = overlap;
        }
      }
      current.push(block);
    }
    flush();
  }

  return output;
}
