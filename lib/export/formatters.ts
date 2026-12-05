import type { DatasetFormat, DatasetRow } from "@/lib/types";

function rowForExport(row: DatasetRow, format: DatasetFormat): Record<string, unknown> {
  if (format === "pretraining") return { text: row.text ?? "" };
  if (format === "sharegpt") {
    return {
      conversations: row.conversations ?? [
        { from: "human", value: row.instruction ?? "" },
        { from: "gpt", value: row.output ?? "" },
      ],
    };
  }
  return {
    instruction: row.instruction ?? "",
    input: row.input ?? "",
    output: row.output ?? "",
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
