import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import {
  ALL_FORMATS, buildAllFormatsZipBytes, deriveAllFormats,
} from "@/lib/export/allFormats";
import { buildExportPreview, formatDataset } from "@/lib/export/formatters";
import type { TextChunk } from "@/lib/types";

const chunks: TextChunk[] = [
  {
    id: "c1", sourceId: "s1", sourceName: "guide.pdf", provenance: { sourceId: "s1", sourceName: "guide.pdf", extractionMethods: ["text"] },
    text: "# Getting Started\nProvenance matters because datasets fail quietly and reviewers need traceability back to source pages.",
    tokenCount: 20,
  },
  {
    id: "c2", sourceId: "s1", sourceName: "guide.pdf", provenance: { sourceId: "s1", sourceName: "guide.pdf", extractionMethods: ["text"] },
    text: "# Cleaning Rules\nHeaders repeat on every page and pollute training data unless they are removed before chunking begins.",
    tokenCount: 20,
  },
];

describe("all formats from one upload", () => {
  it("derives pretraining, alpaca and sharegpt from the same chunks at once", () => {
    const all = deriveAllFormats(chunks);
    expect(all.pretraining).toHaveLength(2);
    expect(all.pretraining[0].text).toContain("Getting Started");
    expect(all.alpaca.length).toBeGreaterThan(0);
    expect(all.alpaca[0].instruction).toContain("Getting Started");
    expect(all.sharegpt.length).toBe(all.alpaca.length);
    expect(all.sharegpt[0].conversations?.[0].from).toBe("human");
    expect(all.sharegpt[0].conversations?.[1].value).toBe(all.alpaca[0].output);
  });

  it("re-deriving after chunks change regenerates every format (invalidation)", () => {
    const before = deriveAllFormats(chunks);
    const after = deriveAllFormats(chunks.slice(0, 1));
    for (const format of ALL_FORMATS) {
      expect(after[format].length).toBeLessThan(before[format].length);
    }
  });

  it("editing one format's rows does not mutate the others", () => {
    const all = deriveAllFormats(chunks);
    const edited = { ...all, alpaca: all.alpaca.map((r) => ({ ...r, output: "EDITED" })) };
    expect(edited.alpaca[0].output).toBe("EDITED");
    expect(edited.sharegpt[0].conversations?.[1].value).not.toBe("EDITED");
    expect(edited.pretraining[0].text).not.toContain("EDITED");
  });

  it("zip contains all three formats, byte-identical to per-format downloads", async () => {
    const all = deriveAllFormats(chunks);
    const bytes = await buildAllFormatsZipBytes({ rowsByFormat: all, extension: "jsonl" });
    const zip = await JSZip.loadAsync(bytes);
    expect(Object.keys(zip.files).sort()).toEqual(
      ["alpaca.jsonl", "pretraining.jsonl", "sharegpt.jsonl"],
    );
    for (const format of ALL_FORMATS) {
      const content = await zip.file(`${format}.jsonl`)!.async("string");
      expect(content).toBe(formatDataset(all[format], format, "jsonl") + "\n");
      // Preview raw is a byte-prefix of what the zip/download contains.
      const preview = buildExportPreview(all[format], format, "jsonl");
      expect(content.startsWith(preview.raw)).toBe(true);
    }
  });

  it("zip with splits puts train/validation/test under each format", async () => {
    const many: TextChunk[] = Array.from({ length: 30 }, (_, i) => ({
      id: `c${i}`, sourceId: "s1", sourceName: "guide.pdf", provenance: { sourceId: "s1", sourceName: "guide.pdf", extractionMethods: ["text"] as const },
      text: `# Topic ${i}\nUnique body number ${i} with enough distinct words alpha${i} beta${i} gamma${i} to form a section row.`,
      tokenCount: 20,
    }));
    const all = deriveAllFormats(many);
    const bytes = await buildAllFormatsZipBytes({
      rowsByFormat: all, extension: "jsonl",
      splits: { seed: 42, ratios: { train: 0.8, validation: 0.1, test: 0.1 }, threshold: 0.5 },
    });
    const zip = await JSZip.loadAsync(bytes);
    const names = Object.keys(zip.files);
    for (const format of ALL_FORMATS) {
      expect(names).toContain(`${format}/train.jsonl`);
    }
    const total = await Promise.all(
      names.filter((n) => n.startsWith("pretraining/") && n.endsWith(".jsonl"))
        .map(async (n) => (await zip.file(n)!.async("string")).trim().split("\n").length),
    );
    expect(total.reduce((a, b) => a + b, 0)).toBe(all.pretraining.length);
  });

  it("omits empty formats instead of writing empty files", async () => {
    const bytes = await buildAllFormatsZipBytes({
      rowsByFormat: { pretraining: deriveAllFormats(chunks).pretraining, alpaca: [], sharegpt: [] },
      extension: "csv",
    });
    const zip = await JSZip.loadAsync(bytes);
    expect(Object.keys(zip.files)).toEqual(["pretraining.csv"]);
  });
});
