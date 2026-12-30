import { describe, expect, it } from "vitest";
import {
  buildExportPreview,
  formatBytes,
  formatDataset,
} from "@/lib/export/formatters";
import type { DatasetFormat, DatasetRow } from "@/lib/types";

function makeRows(count: number): DatasetRow[] {
  return Array.from({ length: count }, (_, i) => ({
    id: String(i),
    source: "doc.pdf",
    text: `Chunk ${i} with "quotes" and <tags> & symbols`,
    instruction: `Question ${i}?`,
    input: "",
    output: `Answer ${i}`,
    conversations: [
      { from: "human" as const, value: `Question ${i}?` },
      { from: "gpt" as const, value: `Answer ${i}` },
    ],
    tokenCount: 10,
    qualityScore: 0.9,
    provenance: {
      sourceId: "doc",
      sourceName: "doc.pdf",
      pageStart: i + 1,
      pageEnd: i + 1,
      extractionMethods: ["text" as const],
    },
  }));
}

const formats: DatasetFormat[] = ["pretraining", "alpaca", "sharegpt"];
const extensions = ["jsonl", "json", "csv"] as const;

describe("export preview matches download serialization", () => {
  it.each(formats)("raw preview is exact prefix for %s jsonl/csv", (format) => {
    const rows = makeRows(8);
    for (const extension of ["jsonl", "csv"] as const) {
      const preview = buildExportPreview(rows, format, extension, 5);
      const download = formatDataset(rows, format, extension);
      expect(download.startsWith(preview.raw)).toBe(true);
      expect(preview.raw).toBe(formatDataset(rows.slice(0, 5), format, extension));
    }
  });

  it.each(formats)("json preview contains the same first records for %s", (format) => {
    const rows = makeRows(8);
    const preview = buildExportPreview(rows, format, "json", 5);
    const downloadRecords = JSON.parse(formatDataset(rows, format, "json"));
    expect(JSON.parse(preview.raw)).toEqual(downloadRecords.slice(0, 5));
    // Pretty is a readable rendering, not the exact bytes.
    expect(preview.pretty).not.toBe(preview.raw);
    expect(preview.pretty).toContain("Readable rendering");
    expect(preview.pretty).toContain("Use Raw for the exact download bytes");
  });

  it("pretty renders the same records field-by-field for every extension", () => {
    const rows = makeRows(3);
    for (const extension of extensions) {
      const preview = buildExportPreview(rows, "alpaca", extension, 5);
      expect(preview.pretty).toContain("--- record 1 of 3 shown ---");
      expect(preview.pretty).toContain("instruction: Question 0?");
      expect(preview.pretty).toContain("output: Answer 0");
      expect(preview.pretty).toContain("input: (empty)");
      expect(preview.pretty).toContain("metadata.source: doc.pdf");
      expect(preview.pretty).toContain("metadata.quality_score: 0.9");
      // Raw stays the exact serialization regardless of pretty semantics.
      expect(preview.raw).toBe(formatDataset(rows, "alpaca", extension));
    }
  });

  it("pretty shows real line breaks in long text; raw keeps escaped \\n", () => {
    const rows = makeRows(1);
    rows[0] = {
      ...rows[0],
      text: "First line of the chunk.\nSecond line, with more detail.\n\nNew paragraph here.",
    };
    const preview = buildExportPreview(rows, "pretraining", "jsonl", 5);
    // Pretty: verbatim block with actual newlines, no literal \n escapes.
    expect(preview.pretty).toContain(
      "text:\nFirst line of the chunk.\nSecond line, with more detail.\n\nNew paragraph here.",
    );
    expect(preview.pretty).not.toContain("\\n");
    // Raw: byte-exact JSONL, newline escaped inside the JSON string.
    expect(preview.raw).toContain("First line of the chunk.\\nSecond line");
    expect(JSON.parse(preview.raw).text).toBe(rows[0].text);
    expect(
      formatDataset(rows, "pretraining", "jsonl").startsWith(preview.raw),
    ).toBe(true);
  });

  it("pretty flattens sharegpt conversations with dotted paths", () => {
    const preview = buildExportPreview(makeRows(1), "sharegpt", "jsonl", 5);
    expect(preview.pretty).toContain("conversations[0].from: human");
    expect(preview.pretty).toContain("conversations[1].value: Answer 0");
  });

  it("reflects row edits and PII-style redactions verbatim", () => {
    const rows = makeRows(2);
    rows[0] = { ...rows[0], text: "Contact [EMAIL] or [PHONE]" };
    const preview = buildExportPreview(rows, "pretraining", "jsonl");
    expect(preview.raw).toContain("[EMAIL]");
    expect(preview.raw).toContain("[PHONE]");
  });
});

describe("export preview truncation and metadata", () => {
  it("caps shown rows and reports truncation", () => {
    const preview = buildExportPreview(makeRows(42), "pretraining", "jsonl", 5);
    expect(preview.rowCount).toBe(42);
    expect(preview.shownRows).toBe(5);
    expect(preview.truncated).toBe(true);
    expect(preview.raw.split("\n")).toHaveLength(5);
    expect(preview.filename).toBe("datasetforge-export.jsonl");
  });

  it("does not truncate when rows fit", () => {
    const preview = buildExportPreview(makeRows(2), "sharegpt", "json", 5);
    expect(preview.truncated).toBe(false);
    expect(preview.shownRows).toBe(2);
  });

  it("handles empty datasets for every extension", () => {
    for (const extension of extensions) {
      const preview = buildExportPreview([], "pretraining", extension);
      expect(preview.rowCount).toBe(0);
      expect(preview.shownRows).toBe(0);
      expect(preview.truncated).toBe(false);
      expect(preview.raw).toBe("");
    }
  });
});

describe("export preview size estimate", () => {
  it("is exact for small datasets", () => {
    const rows = makeRows(10);
    for (const extension of extensions) {
      const preview = buildExportPreview(rows, "pretraining", extension);
      expect(preview.sizeIsEstimate).toBe(false);
      expect(preview.estimatedBytes).toBe(
        new TextEncoder().encode(formatDataset(rows, "pretraining", extension)).length,
      );
    }
  });

  it("samples large datasets and stays close for uniform rows", () => {
    const rows = makeRows(5000);
    for (const extension of extensions) {
      const preview = buildExportPreview(rows, "pretraining", extension);
      const exact = new TextEncoder().encode(
        formatDataset(rows, "pretraining", extension),
      ).length;
      expect(preview.sizeIsEstimate).toBe(true);
      expect(Math.abs(preview.estimatedBytes - exact) / exact).toBeLessThan(0.05);
      // Preview display stays capped regardless of dataset size.
      expect(preview.shownRows).toBe(5);
    }
  });

  it("formats byte sizes", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2048)).toBe("2.0 KB");
    expect(formatBytes(3 * 1024 * 1024)).toBe("3.00 MB");
  });
});
