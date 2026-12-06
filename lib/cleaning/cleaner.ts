import type { CleaningConfig } from "@/lib/types";

const HEADER_FOOTER_POSITIONS = [0, 1, -2, -1];

function comparableLine(line: string): string {
  return line.toLocaleLowerCase().replace(/\d+/g, "#").replace(/\s+/g, " ").trim();
}

function findRepeatedPageLines(pages: string[]): Set<string> {
  const occurrences = new Map<string, number>();

  for (const page of pages) {
    const lines = page.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const candidates = new Set(
      HEADER_FOOTER_POSITIONS
        .map((position) => lines.at(position))
        .filter((line): line is string => Boolean(line))
        .map(comparableLine),
    );
    for (const line of candidates) occurrences.set(line, (occurrences.get(line) ?? 0) + 1);
  }

  return new Set(
    [...occurrences].filter(([, count]) => count / pages.length > 0.4).map(([line]) => line),
  );
}

export function cleanText(
  input: string,
  config: CleaningConfig,
  pages?: string[],
): string {
  const repeatedLines =
    config.removeHeaders && pages && pages.length > 1
      ? findRepeatedPageLines(pages)
      : new Set<string>();

  let text = input
    .normalize("NFKC")
    .replace(/[“”„]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/[–—]/g, "-")
    .replace(/\r\n?/g, "\n");

  if (config.dehyphenate) {
    text = text.replace(/([a-zA-Z])-\s*\n\s*([a-zA-Z])/g, "$1$2");
  }

  if (repeatedLines.size) {
    text = text
      .split("\n")
      .filter((line) => !repeatedLines.has(comparableLine(line)))
      .join("\n");
  }

  if (config.removeUrls) {
    text = text.replace(/\b(?:https?:\/\/|www\.)\S+/gi, "");
  }
  if (config.scrubPii) {
    text = text
      .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[EMAIL]")
      .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "[IP]");
    text = text.replace(/\b(?:\+?\d[\d\s().-]{7,}\d)\b/g, "[PHONE]");
  }

  return text
    .split("\n")
    .filter((line) => !/^\s*(?:page\s+)?\d+\s*$/i.test(line))
    .filter((line) => line.trim().length >= 3 || !line.trim())
    .join("\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
