import { describe, expect, it, vi } from "vitest";
import { PendingRequests } from "@/lib/worker/pending";
import { countTokens, createChunks } from "@/lib/chunking/chunker";
import { removeDuplicateChunks } from "@/lib/cleaning/dedup";
import { summarize } from "@/lib/synthesizers/results";
import { cleanText } from "@/lib/cleaning/cleaner";
import { pageNeedsOcr } from "@/lib/parsers/ocr";

const source = (cleanedText: string) => [{ id: "a", name: "a.txt", cleanedText }];

describe("createChunks", () => {
  it("splits long text into chunks near the target size", () => {
    const text = "This is a plain test sentence. ".repeat(200);
    const chunks = createChunks(source(text), { targetTokens: 100, overlapTokens: 0, minTokens: 1 });
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) expect(countTokens(chunk.text)).toBeLessThanOrEqual(100);
  });

  it("never silently drops a whole small document below the minimum", () => {
    const chunks = createChunks(source("Tiny but real document."), {
      targetTokens: 512,
      overlapTokens: 64,
      minTokens: 40,
    });
    expect(chunks).toHaveLength(1);
    expect(chunks[0].text).toContain("Tiny but real");
  });

  it("still drops a below-minimum tail fragment of a large document", () => {
    const block = "This is a plain test sentence. ".repeat(14);
    const text = `${block}\n\n${block}\n\nTiny tail.`;
    const chunks = createChunks(source(text), { targetTokens: 100, overlapTokens: 0, minTokens: 20 });
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.at(-1)?.text).not.toContain("Tiny tail");
  });
});

describe("removeDuplicateChunks", () => {
  it("ignores case and spacing differences", () => {
    const result = removeDuplicateChunks([{ text: "The quick brown fox" }, { text: "the  QUICK brown fox " }]);
    expect(result.removed).toBe(1);
  });

  it("keeps different text", () => {
    expect(removeDuplicateChunks([{ text: "alpha beta" }, { text: "gamma delta" }]).removed).toBe(0);
  });
});

describe("summarize", () => {
  it("keeps successes and reports rate limits", () => {
    const result = summarize<number>([
      { status: "fulfilled", value: 1 },
      { status: "rejected", reason: { lastError: { statusCode: 429 } } },
    ]);
    expect(result).toEqual({ values: [1], failed: 1, status: 429 });
  });
});

describe("cleanText header/footer removal", () => {
  const cleaning = {
    removeHeaders: true,
    removeUrls: false,
    dehyphenate: true,
    deduplicate: true,
    scrubPii: false,
  };

  it("does not wipe a short 2-page document (regression)", () => {
    const pages = [
      "Chapter One\nShort notes about cells.",
      "Chapter Two\nMore brief notes here.",
    ];
    const cleaned = cleanText(pages.join("\n\n"), cleaning, pages);
    expect(cleaned).toContain("Short notes about cells");
    expect(cleaned).toContain("More brief notes here");
    expect(cleaned).toContain("Chapter One");
  });

  it("still removes a header repeated on both pages", () => {
    const pages = [
      "Biology Notes\nCells divide by mitosis in stages.\nPage 1",
      "Biology Notes\nDNA replicates before division begins.\nPage 2",
    ];
    const cleaned = cleanText(pages.join("\n\n"), cleaning, pages);
    expect(cleaned).not.toContain("Biology Notes");
    expect(cleaned).toContain("Cells divide");
    expect(cleaned).toContain("DNA replicates");
  });
});

describe("pageNeedsOcr", () => {
  it("routes empty and near-empty pages to OCR", () => {
    expect(pageNeedsOcr("")).toBe(true);
    expect(pageNeedsOcr("  \n 12 ")).toBe(true);
  });

  it("keeps pages with real extractable text off OCR", () => {
    expect(pageNeedsOcr("This page has plenty of extractable printed text.")).toBe(false);
  });
});

import { createChunksWithStats } from "@/lib/chunking/chunker";
import { cleanTextWithStats } from "@/lib/cleaning/cleaner";
import { buildQualityReport } from "@/lib/quality/report";
import { formatDataset } from "@/lib/export/formatters";
import { SAMPLE_PAGES, SAMPLE_PAGE_PROVENANCE } from "@/lib/sample";
import type { SourceQuality } from "@/lib/types";

describe("chunk provenance", () => {
  it("tags chunks with exact page spans and OCR method/confidence", () => {
    const page = (label: string) => `${label} ` + "Detailed explanatory sentence about the topic. ".repeat(12);
    const { chunks } = createChunksWithStats(
      [{
        id: "doc",
        name: "doc.pdf",
        cleanedText: "",
        pages: [
          { page: 1, text: page("Alpha"), method: "text" },
          { page: 2, text: page("Beta"), method: "ocr", ocrConfidence: 87 },
          { page: 3, text: page("Gamma"), method: "text" },
        ],
      }],
      { targetTokens: 90, overlapTokens: 0, minTokens: 10 },
    );
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks[0].provenance.pageStart).toBe(1);
    const ocrChunk = chunks.find((chunk) => chunk.provenance.extractionMethods.includes("ocr"));
    expect(ocrChunk).toBeDefined();
    expect(ocrChunk?.provenance.ocrConfidence).toBe(87);
    expect(ocrChunk?.provenance.pageStart).toBeLessThanOrEqual(2);
    expect(ocrChunk?.provenance.pageEnd).toBeGreaterThanOrEqual(2);
    expect(chunks.at(-1)?.provenance.pageEnd).toBe(3);
  });

  it("reports dropped below-minimum fragments per source", () => {
    const block = "This is a plain test sentence. ".repeat(14);
    const { droppedBySource } = createChunksWithStats(
      source(`${block}\n\n${block}\n\nTiny tail.`),
      { targetTokens: 100, overlapTokens: 0, minTokens: 20 },
    );
    expect(droppedBySource.get("a")?.chunks).toBe(1);
    expect(droppedBySource.get("a")?.tokens).toBeGreaterThan(0);
  });
});

describe("quality report", () => {
  it("aggregates per-source stats into totals", () => {
    const base: SourceQuality = {
      sourceId: "a", sourceName: "a.pdf", kind: "pdf", pagesExtracted: 3, ocrPages: 1,
      charactersIn: 1000, charactersCleaned: 800, headerFooterLinesRemoved: 6,
      piiRedactions: 2, piiFound: 3, piiRejected: 1, meanQualityScore: 0.8, lowQualityChunks: 0, chunksBeforeDedup: 5, chunksProduced: 4,
      duplicatesRemoved: 1, chunksDroppedBelowMin: 1, tokensDroppedBelowMin: 12,
    };
    const report = buildQualityReport([base, { ...base, sourceId: "b", sourceName: "b.pdf" }]);
    expect(report.totals.sources).toBe(2);
    expect(report.totals.pagesExtracted).toBe(6);
    expect(report.totals.ocrPages).toBe(2);
    expect(report.totals.charactersIn).toBe(2000);
    expect(report.totals.chunksProduced).toBe(8);
    expect(report.totals.duplicatesRemoved).toBe(2);
    expect(report.totals.piiRedactions).toBe(4);
  });

  it("counts PII redactions and removed header lines", () => {
    const pages = [
      "Field Guide\nContact jane@example.com or (415) 555-0132 for access.\nDraft",
      "Field Guide\nThe mirror lives at 192.168.10.24 for the team.\nDraft",
    ];
    const result = cleanTextWithStats(pages.join("\n\n"), {
      removeHeaders: true, removeUrls: false, dehyphenate: true,
      deduplicate: true, scrubPii: true,
    }, pages);
    expect(result.piiRedactions).toBe(3);
    expect(result.headerFooterLinesRemoved).toBeGreaterThanOrEqual(2);
    expect(result.text).toContain("[EMAIL]");
    expect(result.text).not.toContain("jane@example.com");
  });
});

describe("sample document", () => {
  it("flows through cleaning/chunking/dedup into multiple provenanced chunks", () => {
    const cleaning = {
      removeHeaders: true, removeUrls: false, dehyphenate: true,
      deduplicate: true, scrubPii: true,
    };
    let pii = 0;
    const pages = SAMPLE_PAGES.map((raw, index) => {
      const result = cleanTextWithStats(raw, cleaning, SAMPLE_PAGES);
      pii += result.piiRedactions;
      return {
        page: SAMPLE_PAGE_PROVENANCE[index].page,
        text: result.text,
        method: SAMPLE_PAGE_PROVENANCE[index].method,
      };
    });
    const { chunks } = createChunksWithStats(
      [{ id: "sample", name: "sample.pdf", cleanedText: pages.map((p) => p.text).join("\n\n"), pages }],
      { targetTokens: 512, overlapTokens: 64, minTokens: 40 },
    );
    const deduped = removeDuplicateChunks(chunks);
    expect(deduped.chunks.length).toBeGreaterThanOrEqual(2);
    expect(pii).toBeGreaterThanOrEqual(3);
    expect(deduped.chunks[0].provenance.pageStart).toBe(1);
    expect(deduped.chunks.at(-1)?.provenance.pageEnd).toBe(3);
    const allText = deduped.chunks.map((chunk) => chunk.text).join("\n");
    expect(allText).not.toContain("field-guide@example.com");
    expect(allText).not.toContain("Internal draft");
  });
});

describe("export provenance metadata", () => {
  it("adds metadata to JSONL without breaking the core shape", () => {
    const out = formatDataset([{
      id: "1", source: "doc.pdf", text: "hello", tokenCount: 1,
      provenance: {
        sourceId: "doc", sourceName: "doc.pdf", pageStart: 2, pageEnd: 3,
        extractionMethods: ["ocr"], ocrConfidence: 91,
      },
    }], "pretraining", "jsonl");
    const record = JSON.parse(out);
    expect(record.text).toBe("hello");
    expect(record.metadata).toEqual({
      source: "doc.pdf", page_start: 2, page_end: 3,
      extraction: ["ocr"], ocr_confidence: 91,
    });
  });
});

describe("PendingRequests (worker timeout)", () => {
  it("rejects and fires onTimeout when the worker never replies", async () => {
    vi.useFakeTimers();
    const onTimeout = vi.fn();
    const pending = new PendingRequests<string>(1000, onTimeout);
    const reply = pending.add(1);
    const assertion = expect(reply).rejects.toThrow(/did not respond/);
    await vi.advanceTimersByTimeAsync(1001);
    await assertion;
    expect(onTimeout).toHaveBeenCalledWith(1);
    expect(pending.size).toBe(0);
    vi.useRealTimers();
  });

  it("progress touch extends the deadline; resolve clears it", async () => {
    vi.useFakeTimers();
    const pending = new PendingRequests<string>(1000, vi.fn());
    const reply = pending.add(2);
    await vi.advanceTimersByTimeAsync(900);
    pending.touch(2);
    await vi.advanceTimersByTimeAsync(900);
    expect(pending.resolve(2, "done")).toBe(true);
    await expect(reply).resolves.toBe("done");
    await vi.advanceTimersByTimeAsync(5000);
    expect(pending.size).toBe(0);
    vi.useRealTimers();
  });
});
