import type { DatasetFormat, DatasetRow, TextChunk } from "@/lib/types";
import { countTokens } from "@/lib/chunking/chunker";

export function makeOfflineRows(
  chunks: TextChunk[],
  format: DatasetFormat,
): DatasetRow[] {
  return chunks.flatMap((chunk) => {
    if (format === "pretraining") {
      return [{
        id: chunk.id,
        source: chunk.sourceName,
        text: chunk.text,
        tokenCount: chunk.tokenCount,
        provenance: chunk.provenance,
        qualityScore: chunk.quality?.score,
        qualityReasons: chunk.quality?.reasons,
      }];
    }

    const sections = chunk.text.split(/(?=^#{1,3}\s+)/m);
    const rows: DatasetRow[] = [];
    for (const section of sections) {
      const match = section.match(/^(#{1,3})\s+(.+)\s*\n([\s\S]*)$/);
      const body = match?.[3]?.trim() ?? "";
      const title = match?.[2]?.trim();
      if (!title || body.length < 20) continue;

      const instruction = `Explain ${title} based on ${chunk.sourceName}`;
      const row: DatasetRow = {
        id: `${chunk.id}-${rows.length}`,
        source: chunk.sourceName,
        instruction,
        input: "",
        output: body,
        tokenCount: countTokens(body),
        provenance: chunk.provenance,
        qualityScore: chunk.quality?.score,
        qualityReasons: chunk.quality?.reasons,
      };
      if (format === "sharegpt") {
        row.conversations = [
          { from: "human", value: instruction },
          { from: "gpt", value: body },
        ];
      }
      rows.push(row);
    }

    for (const match of chunk.text.matchAll(/(?:^|\n)Q(?:uestion)?:\s*(.+)\nA(?:nswer)?:\s*([\s\S]*?)(?=\n(?:Q(?:uestion)?:|$))/gi)) {
      const instruction = match[1].trim();
      const output = match[2].trim();
      if (!instruction || !output) continue;
      const row: DatasetRow = {
        id: `${chunk.id}-qa-${rows.length}`,
        source: chunk.sourceName,
        instruction,
        input: "",
        output,
        tokenCount: countTokens(`${instruction} ${output}`),
        provenance: chunk.provenance,
        qualityScore: chunk.quality?.score,
        qualityReasons: chunk.quality?.reasons,
      };
      if (format === "sharegpt") {
        row.conversations = [
          { from: "human", value: instruction },
          { from: "gpt", value: output },
        ];
      }
      rows.push(row);
    }
    return rows;
  });
}
