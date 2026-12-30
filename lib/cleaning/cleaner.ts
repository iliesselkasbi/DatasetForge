import { applyRedactions, detectPii } from "@/lib/pii/detectors";
import type { CleaningConfig, PiiFinding } from "@/lib/types";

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
    [...occurrences].filter(([, count]) => count >= 2 && count / pages.length > 0.4).map(([line]) => line),
  );
}

export interface CleanResult {
  text: string;
  piiRedactions: number;
  headerFooterLinesRemoved: number;
  /** Every PII detection; accepted ones were redacted, rejected kept. */
  piiFindings: PiiFinding[];
}

export interface CleanOptions {
  sourceId?: string;
  sourceName?: string;
  page?: number;
}

export function cleanText(
  input: string,
  config: CleaningConfig,
  pages?: string[],
): string {
  return cleanTextWithStats(input, config, pages).text;
}

export function cleanTextWithStats(
  input: string,
  config: CleaningConfig,
  pages?: string[],
  options: CleanOptions = {},
): CleanResult {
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

  let headerFooterLinesRemoved = 0;
  if (repeatedLines.size) {
    const kept: string[] = [];
    for (const line of text.split("\n")) {
      if (repeatedLines.has(comparableLine(line))) headerFooterLinesRemoved += 1;
      else kept.push(line);
    }
    text = kept.join("\n");
  }

  if (config.removeUrls) {
    text = text.replace(/\b(?:https?:\/\/|www\.)\S+/gi, "");
  }
  // PII v2: validated detectors (lib/pii). Findings are always listed;
  // only accepted ones redact, so the review UI can undo any span.
  let piiFindings: PiiFinding[] = [];
  if (config.scrubPii) {
    piiFindings = detectPii(text, {
      sourceId: options.sourceId,
      sourceName: options.sourceName,
      page: options.page,
      rejectedIds: config.rejectedPiiIds,
    });
    text = applyRedactions(text, piiFindings);
  }
  const piiRedactions = piiFindings.filter((finding) => finding.accepted).length;

  const cleaned = text
    .split("\n")
    .filter((line) => !/^\s*(?:page\s+)?\d+\s*$/i.test(line))
    .filter((line) => line.trim().length >= 3 || !line.trim())
    .join("\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { text: cleaned, piiRedactions, headerFooterLinesRemoved, piiFindings };
}
