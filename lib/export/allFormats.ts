import JSZip from "jszip";
import { formatDataset, type ExportExtension } from "@/lib/export/formatters";
import { splitRows, type SplitName } from "@/lib/export/splits";
import { makeOfflineRows } from "@/lib/synthesizers/heuristic";
import type { DatasetFormat, DatasetRow, TextChunk } from "@/lib/types";

export const ALL_FORMATS: DatasetFormat[] = ["pretraining", "alpaca", "sharegpt"];

export const FORMAT_META: Record<DatasetFormat, { label: string; blurb: string }> = {
  pretraining: {
    label: "Pretraining",
    blurb: "Plain text chunks for continued pretraining / domain adaptation.",
  },
  alpaca: {
    label: "Alpaca",
    blurb: "Instruction / input / output rows for instruction fine-tuning.",
  },
  sharegpt: {
    label: "ShareGPT",
    blurb: "Human/GPT conversation turns for chat fine-tuning.",
  },
};

export type RowsByFormat = Record<DatasetFormat, DatasetRow[]>;

export const emptyRowsByFormat = (): RowsByFormat => ({
  pretraining: [],
  alpaca: [],
  sharegpt: [],
});

/**
 * One processing run → every format at once. Offline derivation is a pure
 * function of the chunks, so all three row sets are built together on the
 * main thread: no re-upload, no re-extraction, no worker round-trip when
 * the user switches format. AI synthesis (BYOK) is deliberately NOT run
 * here — it replaces only the selected format, on demand.
 */
export function deriveAllFormats(chunks: TextChunk[]): RowsByFormat {
  return {
    pretraining: makeOfflineRows(chunks, "pretraining"),
    alpaca: makeOfflineRows(chunks, "alpaca"),
    sharegpt: makeOfflineRows(chunks, "sharegpt"),
  };
}

export interface AllFormatsZipInput {
  rowsByFormat: RowsByFormat;
  extension: ExportExtension;
  /** When set, each format folder contains train/validation/test files. */
  splits?: {
    seed: number;
    ratios: { train: number; validation: number; test: number };
    threshold: number;
  };
}

/**
 * Zip with every format from the single upload:
 *   pretraining.<ext> / alpaca.<ext> / sharegpt.<ext>
 * or, with splits enabled:
 *   pretraining/train.<ext> … alpaca/train.<ext> … sharegpt/train.<ext>
 * Empty formats/splits are omitted rather than written as empty files.
 * Serialization reuses formatDataset(), so zip contents are byte-identical
 * to the per-format downloads and previews.
 */
export async function buildAllFormatsZipBytes(
  input: AllFormatsZipInput,
): Promise<Uint8Array> {
  const zip = new JSZip();
  for (const format of ALL_FORMATS) {
    const rows = input.rowsByFormat[format];
    if (!rows.length) continue;
    if (input.splits) {
      const result = splitRows(rows, input.splits);
      for (const name of ["train", "validation", "test"] as SplitName[]) {
        const split = result[name];
        if (!split.length) continue;
        zip.file(
          `${format}/${name}.${input.extension}`,
          formatDataset(split, format, input.extension) + "\n",
        );
      }
    } else {
      zip.file(
        `${format}.${input.extension}`,
        formatDataset(rows, format, input.extension) + "\n",
      );
    }
  }
  return zip.generateAsync({ type: "uint8array" });
}

export async function buildAllFormatsZip(
  input: AllFormatsZipInput,
): Promise<Blob> {
  const bytes = await buildAllFormatsZipBytes(input);
  return new Blob([bytes as BlobPart], { type: "application/zip" });
}
