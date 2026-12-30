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

export type ExportExtension = "jsonl" | "json" | "csv";

export interface ExportPreview {
  filename: string;
  format: DatasetFormat;
  extension: ExportExtension;
  /** Total rows the download will contain (export uses all rows, not filters). */
  rowCount: number;
  /** Rows actually rendered in the preview. */
  shownRows: number;
  truncated: boolean;
  /** Exact serialization of the shown rows — a byte-prefix of the download
   *  for jsonl/csv; for json, the shown records inside the array brackets. */
  raw: string;
  /**
   * Human-readable rendering of the same shown records: field-by-field,
   * with real line breaks inside long text values instead of escaped
   * `\n`. This is a reading view, NOT the download bytes — it is labeled
   * as such in-band; `raw` is the exact serialization.
   */
  pretty: string;
  /** Exact byte size when cheap to compute, otherwise sampled estimate. */
  estimatedBytes: number;
  sizeIsEstimate: boolean;
}

const SIZE_SAMPLE_ROWS = 100;
const encoder = new TextEncoder();

/** Strings longer than this (or containing line breaks) render as blocks. */
const PRETTY_BLOCK_MIN_LENGTH = 120;

/**
 * Readable rendering of one export record: `key: value` lines with nested
 * objects/arrays flattened to dotted paths. Long or multi-line string
 * values are shown verbatim under their key so embedded line breaks are
 * real line breaks, not literal `\n` escapes as in the JSON bytes.
 */
function renderRecordPretty(record: Record<string, unknown>): string {
  const lines: string[] = [];
  const visit = (path: string, value: unknown) => {
    if (typeof value === "string") {
      if (!value) lines.push(`${path}: (empty)`);
      else if (value.includes("\n") || value.length > PRETTY_BLOCK_MIN_LENGTH) {
        lines.push(`${path}:`, value);
      } else lines.push(`${path}: ${value}`);
    } else if (Array.isArray(value)) {
      if (!value.length) lines.push(`${path}: (empty list)`);
      value.forEach((item, index) => visit(`${path}[${index}]`, item));
    } else if (value && typeof value === "object") {
      const entries = Object.entries(value);
      if (!entries.length) lines.push(`${path}: (empty)`);
      for (const [key, nested] of entries) visit(path ? `${path}.${key}` : key, nested);
    } else {
      lines.push(`${path}: ${String(value)}`);
    }
  };
  visit("", record);
  return lines.join("\n");
}

function byteLength(text: string): number {
  return encoder.encode(text).length;
}

/**
 * Build a preview of exactly what `formatDataset(rows, format, extension)`
 * (the download) will contain, serializing only the first `limit` rows for
 * display and sampling at most SIZE_SAMPLE_ROWS rows for the size estimate,
 * so previewing a huge dataset stays cheap.
 */
export function buildExportPreview(
  rows: DatasetRow[],
  format: DatasetFormat,
  extension: ExportExtension,
  limit = 5,
): ExportPreview {
  const shown = rows.slice(0, Math.max(0, limit));
  const truncated = rows.length > shown.length;

  // Raw: reuse the real serializer on the shown slice. For jsonl/csv that is
  // a byte-exact prefix of the full download; for json it is the same array
  // with only the shown records (closing bracket added by the serializer).
  const raw = shown.length ? formatDataset(shown, format, extension) : "";

  // Pretty: readable field-by-field rendering with real line breaks in
  // long text values. Labeled in-band so it can never be mistaken for
  // the exact download bytes (that is `raw`).
  const pretty = shown.length
    ? [
        "Readable rendering — line breaks shown as-is; this is not the exact file content. Use Raw for the exact download bytes.",
        ...shown.map(
          (row, index) =>
            `--- record ${index + 1} of ${shown.length} shown ---\n` +
            renderRecordPretty(rowForExport(row, format)),
        ),
      ].join("\n\n")
    : "";

  let estimatedBytes = 0;
  let sizeIsEstimate = false;
  if (rows.length > 0) {
    if (rows.length <= SIZE_SAMPLE_ROWS) {
      estimatedBytes = byteLength(formatDataset(rows, format, extension));
    } else {
      sizeIsEstimate = true;
      const sample = rows.slice(0, SIZE_SAMPLE_ROWS);
      const sampleBytes = byteLength(formatDataset(sample, format, extension));
      // Header/bracket overhead is inside sampleBytes; scale the per-row
      // share and add back a small fixed overhead approximation.
      const overhead = extension === "json" ? 2 : extension === "csv"
        ? byteLength(formatDataset([], format, extension)) + 1
        : 0;
      const perRow = Math.max(0, sampleBytes - overhead) / sample.length;
      estimatedBytes = Math.round(overhead + perRow * rows.length);
    }
  } else if (extension === "csv") {
    estimatedBytes = byteLength(formatDataset([], format, extension));
  } else if (extension === "json") {
    estimatedBytes = byteLength(formatDataset([], format, extension));
  }

  return {
    filename: `datasetforge-export.${extension}`,
    format,
    extension,
    rowCount: rows.length,
    shownRows: shown.length,
    truncated,
    raw,
    pretty,
    estimatedBytes,
    sizeIsEstimate,
  };
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
