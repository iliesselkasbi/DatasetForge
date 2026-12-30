import type { DatasetFormat, DatasetRow } from "@/lib/types";

function metadataFor(row: DatasetRow): Record<string, unknown> {
  if (!row.provenance && row.qualityScore === undefined) return {};
  const { sourceName, pageStart, pageEnd, extractionMethods, ocrConfidence } =
    row.provenance ?? { sourceName: row.source, extractionMethods: [] as string[] };
  return {
    metadata: {
      source: sourceName,
      ...(pageStart !== undefined ? { page_start: pageStart, page_end: pageEnd } : {}),
      extraction: extractionMethods,
      ...(ocrConfidence !== undefined ? { ocr_confidence: ocrConfidence } : {}),
      ...(row.qualityScore !== undefined ? { quality_score: row.qualityScore } : {}),
    },
  };
}

function rowForExport(row: DatasetRow, format: DatasetFormat): Record<string, unknown> {
  // Core format shapes stay intact; provenance rides along as `metadata`
  // (JSON/JSONL). CSV keeps its original columns.
  if (format === "pretraining") return { text: row.text ?? "", ...metadataFor(row) };
  if (format === "sharegpt") {
    return {
      conversations: row.conversations ?? [
        { from: "human", value: row.instruction ?? "" },
        { from: "gpt", value: row.output ?? "" },
      ],
      ...metadataFor(row),
    };
  }
  return {
    instruction: row.instruction ?? "",
    input: row.input ?? "",
    output: row.output ?? "",
    ...metadataFor(row),
  };
}

export function formatDataset(
  rows: DatasetRow[],
  format: DatasetFormat,
  extension: "jsonl" | "json" | "csv",
): string {
  const records = rows.map((row) => rowForExport(row, format));
  if (extension === "json") return JSON.stringify(records, null, 2);
  if (extension === "jsonl") return records.map((record) => JSON.stringify(record)).join("\n");

  const columns = format === "pretraining"
    ? ["text"]
    : format === "sharegpt" ? ["conversations"] : ["instruction", "input", "output"];
  const escape = (value: unknown) =>
    `"${String(typeof value === "string" ? value : JSON.stringify(value) ?? "").replace(/"/g, '""')}"`;
  return [
    columns.join(","),
    ...records.map((record) => columns.map((column) => escape(record[column])).join(",")),
  ].join("\n");
}
