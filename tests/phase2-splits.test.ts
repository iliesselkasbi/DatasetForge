import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import {
  buildDatasetCardFile,
  buildDatasetZipBytes,
  generateDatasetCard,
  type DatasetCardInput,
} from "@/lib/export/card";
import { clusterNearDuplicates, mulberry32, splitRows } from "@/lib/export/splits";
import type { DatasetRow } from "@/lib/types";

/** Row whose text shares no 3-word shingle with any other fixture row. */
function uniqueRow(id: number, source = "a.pdf"): DatasetRow {
  const text = Array.from({ length: 30 }, (_, j) => `tok${id}x${j}`).join(" ");
  return { id: `row-${id}`, source, text, tokenCount: 30 };
}

function uniqueRows(count: number, sources = ["a.pdf"]): DatasetRow[] {
  return Array.from({ length: count }, (_, i) =>
    uniqueRow(i, sources[i % sources.length]),
  );
}

/** Long base text plus a variant with two words changed (Jaccard >> 0.5). */
function nearDupePair(pair: number, source = "a.pdf"): DatasetRow[] {
  const words = Array.from({ length: 60 }, (_, j) => `pair${pair}word${j}`);
  const variant = [...words];
  variant[10] = `pair${pair}changedA`;
  variant[40] = `pair${pair}changedB`;
  return [
    { id: `dupe-${pair}-a`, source, text: words.join(" "), tokenCount: 60 },
    { id: `dupe-${pair}-b`, source, text: variant.join(" "), tokenCount: 60 },
  ];
}

describe("mulberry32", () => {
  it("is deterministic per seed and stays in [0, 1)", () => {
    const a = mulberry32(42);
    const b = mulberry32(42);
    const sequenceA = Array.from({ length: 100 }, () => a());
    expect(sequenceA).toEqual(Array.from({ length: 100 }, () => b()));
    expect(sequenceA.every((value) => value >= 0 && value < 1)).toBe(true);
    expect(mulberry32(43)()).not.toBe(sequenceA[0]);
  });
});

describe("splitRows determinism and ratios", () => {
  it("same seed reproduces the identical assignment", () => {
    const rows = uniqueRows(200, ["a.pdf", "b.pdf"]);
    const first = splitRows(rows, { seed: 7 });
    const second = splitRows(rows, { seed: 7 });
    expect(second.assignment).toEqual(first.assignment);
    expect(second.counts).toEqual(first.counts);
    expect(second.train.map((r) => r.id)).toEqual(first.train.map((r) => r.id));
  });

  it("a different seed produces a different assignment", () => {
    const rows = uniqueRows(200, ["a.pdf", "b.pdf"]);
    const a = splitRows(rows, { seed: 7 });
    const b = splitRows(rows, { seed: 8 });
    // With 200 singleton clusters, identical assignments across seeds are
    // effectively impossible; this fixture is probabilistically safe.
    expect(b.assignment).not.toEqual(a.assignment);
  });

  it("hits 90/5/5 exactly on 200 singleton rows, stratified by source", () => {
    const rows = uniqueRows(200, ["a.pdf", "b.pdf"]);
    const result = splitRows(rows, { seed: 42 });
    expect(result.clusterCount).toBe(200);
    expect(result.counts).toEqual({ train: 180, validation: 10, test: 10 });
    // Each source contributes proportionally to every split.
    for (const split of [result.train, result.validation, result.test]) {
      const fromA = split.filter((r) => r.source === "a.pdf").length;
      expect(fromA).toBe(split.length / 2);
    }
    // Every row assigned exactly once; order preserved within splits.
    const all = [...result.train, ...result.validation, ...result.test];
    expect(new Set(all.map((r) => r.id)).size).toBe(200);
    const trainIds = result.train.map((r) => Number(r.id.slice(4)));
    expect(trainIds).toEqual([...trainIds].sort((x, y) => x - y));
  });

  it("approximates custom ratios and normalizes unnormalized input", () => {
    const rows = uniqueRows(200);
    const result = splitRows(rows, { seed: 1, ratios: { train: 8, validation: 1, test: 1 } });
    expect(result.ratios.train).toBeCloseTo(0.8);
    expect(result.counts).toEqual({ train: 160, validation: 20, test: 20 });
    expect(result.warnings.some((w) => w.includes("normalized"))).toBe(true);
  });

  it("respects an explicit zero ratio", () => {
    const result = splitRows(uniqueRows(100), {
      seed: 1,
      ratios: { train: 0.9, validation: 0.1, test: 0 },
    });
    expect(result.counts).toEqual({ train: 90, validation: 10, test: 0 });
  });

  it("rejects invalid ratios and thresholds", () => {
    const rows = uniqueRows(10);
    expect(() => splitRows(rows, { ratios: { train: -1 } })).toThrow(RangeError);
    expect(() =>
      splitRows(rows, { ratios: { train: 0, validation: 0, test: 0 } }),
    ).toThrow(RangeError);
    expect(() => splitRows(rows, { threshold: 0 })).toThrow(RangeError);
    expect(() => splitRows(rows, { threshold: 1.5 })).toThrow(RangeError);
  });
});

describe("splitRows leakage safety", () => {
  it("planted near-duplicates never straddle splits, across seeds", () => {
    const rows = [
      ...Array.from({ length: 10 }, (_, p) => nearDupePair(p)).flat(),
      ...uniqueRows(80),
    ];
    for (const seed of [1, 2, 3, 42, 99, 12345]) {
      const result = splitRows(rows, { seed });
      for (let p = 0; p < 10; p += 1) {
        expect(result.assignment[`dupe-${p}-a`]).toBe(result.assignment[`dupe-${p}-b`]);
      }
    }
  });

  it("exact duplicates and empty rows cluster together", () => {
    const rows: DatasetRow[] = [
      { id: "x1", source: "a.pdf", text: "same text here exactly", tokenCount: 4 },
      { id: "x2", source: "b.pdf", text: "Same   text here exactly", tokenCount: 4 },
      { id: "e1", source: "a.pdf", text: "", tokenCount: 0 },
      { id: "e2", source: "a.pdf", text: "   ", tokenCount: 0 },
      ...uniqueRows(20),
    ];
    const clusters = clusterNearDuplicates(rows);
    const clusterOf = (id: string) =>
      clusters.findIndex((cluster) => cluster.some((i) => rows[i].id === id));
    expect(clusterOf("x1")).toBe(clusterOf("x2"));
    expect(clusterOf("e1")).toBe(clusterOf("e2"));
    const result = splitRows(rows, { seed: 3 });
    expect(result.assignment.x1).toBe(result.assignment.x2);
    expect(result.assignment.e1).toBe(result.assignment.e2);
  });

  it("clusters on instruction/output for alpaca rows", () => {
    const base = Array.from({ length: 50 }, (_, j) => `answer${j}`).join(" ");
    const rows: DatasetRow[] = [
      { id: "alp-1", source: "a.pdf", instruction: "Explain it", input: "", output: base, tokenCount: 50 },
      {
        id: "alp-2",
        source: "a.pdf",
        instruction: "Explain it",
        input: "",
        output: base.replace("answer25", "changed"),
        tokenCount: 50,
      },
      ...uniqueRows(30),
    ];
    const result = splitRows(rows, { seed: 5 });
    expect(result.assignment["alp-1"]).toBe(result.assignment["alp-2"]);
  });

  it("a single giant cluster stays whole and warns", () => {
    const rows = Array.from({ length: 20 }, (_, i) => ({
      id: `same-${i}`,
      source: "a.pdf",
      text: "identical content in every single row of this dataset",
      tokenCount: 9,
    }));
    const result = splitRows(rows, { seed: 1 });
    expect(result.clusterCount).toBe(1);
    expect(result.counts.train).toBe(20);
    expect(result.warnings.some((w) => w.includes("single near-duplicate cluster"))).toBe(true);
  });
});

describe("splitRows tiny datasets", () => {
  it("empty dataset: all splits empty with a warning", () => {
    const result = splitRows([]);
    expect(result.counts).toEqual({ train: 0, validation: 0, test: 0 });
    expect(result.clusterCount).toBe(0);
    expect(result.warnings.length).toBeGreaterThan(0);
  });

  it("fewer than 3 rows: everything in train with a warning", () => {
    for (const count of [1, 2]) {
      const result = splitRows(uniqueRows(count));
      expect(result.counts).toEqual({ train: count, validation: 0, test: 0 });
      expect(result.warnings.some((w) => w.includes("assigned to train"))).toBe(true);
    }
  });

  it("3 rows: validation and test are made non-empty", () => {
    const result = splitRows(uniqueRows(3), { seed: 42 });
    expect(result.counts).toEqual({ train: 1, validation: 1, test: 1 });
    expect(result.warnings.some((w) => w.includes("not empty"))).toBe(true);
  });

  it("10 rows at 90/5/5: validation and test get 1 row each", () => {
    const result = splitRows(uniqueRows(10), { seed: 42 });
    expect(result.counts).toEqual({ train: 8, validation: 1, test: 1 });
  });

  it("two small sources still produce non-empty validation and test", () => {
    // Per-source rounding would starve `test`; the repair pass must fix it.
    const result = splitRows(uniqueRows(20, ["a.pdf", "b.pdf"]), { seed: 42 });
    expect(result.counts.validation).toBeGreaterThan(0);
    expect(result.counts.test).toBeGreaterThan(0);
    expect(result.counts.train + result.counts.validation + result.counts.test).toBe(20);
  });
});

const cardInput: DatasetCardInput = {
  prettyName: "Case Files Dataset",
  license: "cc-by-4.0",
  format: "alpaca",
  sources: [
    { name: "cases.pdf", kind: "pdf", pages: 120, rows: 180, tokens: 54000 },
    { name: "notes.md", kind: "notes", rows: 20, tokens: 6000 },
  ],
  rowCount: 200,
  tokenCount: 60000,
  cleaning: {
    removeHeaders: true,
    removeUrls: false,
    dehyphenate: true,
    deduplicate: true,
    dedupThreshold: 0.5,
    scrubPii: true,
  },
  pii: { found: 42, redacted: 40, rejected: 2, byType: { email: 30, phone: 12 } },
  quality: {
    meanScore: 0.812,
    lowQualityChunks: 5,
    duplicatesRemoved: 17,
    scoreHistogram: [0, 0, 1, 2, 3, 10, 30, 60, 70, 24],
  },
  splits: {
    seed: 42,
    ratios: { train: 0.9, validation: 0.05, test: 0.05 },
    counts: { train: 180, validation: 10, test: 10 },
    clusterCount: 190,
  },
  createdAt: "2026-12-29",
};

describe("generateDatasetCard", () => {
  it("emits HF frontmatter with configs for each split", () => {
    const card = generateDatasetCard(cardInput);
    expect(card.startsWith("---\n")).toBe(true);
    const frontmatter = card.split("---")[1];
    expect(frontmatter).toContain('license: "cc-by-4.0"');
    expect(frontmatter).toContain('pretty_name: "Case Files Dataset"');
    expect(frontmatter).toContain("task_categories:");
    expect(frontmatter).toContain('"text-generation"');
    expect(frontmatter).toContain("language:");
    expect(frontmatter).toContain('"en"');
    expect(frontmatter).toContain('size_categories:\n- "n<1K"');
    expect(frontmatter).toContain("configs:");
    expect(frontmatter).toContain("- split: train\n    path: data/train.jsonl");
    expect(frontmatter).toContain("- split: validation\n    path: data/validation.jsonl");
    expect(frontmatter).toContain("- split: test\n    path: data/test.jsonl");
  });

  it("contains the required body sections and honest limitations", () => {
    const card = generateDatasetCard(cardInput);
    for (const heading of [
      "# Case Files Dataset",
      "## Dataset summary",
      "## Splits",
      "## Source documents",
      "## Cleaning and preprocessing",
      "## PII handling",
      "## Quality",
      "## Known limitations",
      "## License",
      "## Usage",
    ]) {
      expect(card).toContain(heading);
    }
    expect(card).toContain("cases.pdf");
    expect(card).toContain("**Seed:** 42");
    expect(card).toContain("Findings detected: 42");
    expect(card).toContain("Redacted in this export: 40");
    expect(card).toContain("Rejected in review (left in the text): 2");
    expect(card).toContain("names and postal addresses are not detected");
    expect(card).toContain("load_dataset");
  });

  it("notes omitted empty splits and excludes them from configs", () => {
    const card = generateDatasetCard({
      ...cardInput,
      splits: { seed: 1, counts: { train: 200, validation: 0, test: 0 } },
    });
    expect(card).toContain("_(omitted — empty split)_");
    expect(card).toContain("omitted from the export");
    expect(card).not.toContain("path: data/validation.jsonl");
    expect(card).not.toContain("path: data/test.jsonl");
  });

  it("defaults to an unknown license with a confirm-your-rights warning", () => {
    const card = generateDatasetCard({
      format: "pretraining",
      sources: ["book.pdf"],
      rowCount: 5,
      createdAt: "2026-12-29",
    });
    expect(card).toContain('license: "unknown"');
    expect(card).toContain("confirm they have the rights");
    expect(card).not.toContain("configs:");
  });

  it("buildDatasetCardFile returns a README.md download payload", () => {
    const file = buildDatasetCardFile(cardInput);
    expect(file.filename).toBe("README.md");
    expect(file.mimeType).toBe("text/markdown");
    expect(file.content).toContain("# Case Files Dataset");
  });
});

describe("buildDatasetZipBytes", () => {
  it("contains README + split JSONL that parses line by line", async () => {
    const rows = uniqueRows(100, ["a.pdf", "b.pdf"]);
    const splits = splitRows(rows, { seed: 42 });
    const bytes = await buildDatasetZipBytes({
      format: "pretraining",
      splits,
      card: {
        prettyName: "Zip Test",
        license: "mit",
        format: "pretraining",
        sources: ["a.pdf", "b.pdf"],
        splits: {
          seed: splits.seed,
          ratios: splits.ratios,
          counts: splits.counts,
          clusterCount: splits.clusterCount,
        },
        createdAt: "2026-12-29",
      },
    });
    const zip = await JSZip.loadAsync(bytes);
    expect(Object.keys(zip.files).sort()).toEqual([
      "README.md",
      "data/",
      "data/test.jsonl",
      "data/train.jsonl",
      "data/validation.jsonl",
    ]);
    const readme = await zip.file("README.md")!.async("string");
    expect(readme).toContain("# Zip Test");
    expect(readme).toContain("**Rows:** 100");

    const trainText = await zip.file("data/train.jsonl")!.async("string");
    expect(trainText.endsWith("\n")).toBe(true);
    const trainRecords = trainText.trimEnd().split("\n").map((line) => JSON.parse(line));
    expect(trainRecords).toHaveLength(splits.counts.train);
    expect(trainRecords[0]).toHaveProperty("text");
    const total = await Promise.all(
      ["train", "validation", "test"].map(async (name) => {
        const text = await zip.file(`data/${name}.jsonl`)!.async("string");
        return text.trimEnd().split("\n").length;
      }),
    );
    expect(total.reduce((a, b) => a + b, 0)).toBe(100);
  });

  it("omits empty splits from the zip and notes it in the card", async () => {
    const rows = uniqueRows(2);
    const splits = splitRows(rows, { seed: 42 });
    const bytes = await buildDatasetZipBytes({
      format: "pretraining",
      splits,
      card: {
        format: "pretraining",
        sources: ["a.pdf"],
        splits: { seed: 42, counts: splits.counts },
        createdAt: "2026-12-29",
      },
    });
    const zip = await JSZip.loadAsync(bytes);
    expect(Object.keys(zip.files).sort()).toEqual([
      "README.md",
      "data/",
      "data/train.jsonl",
    ]);
    const readme = await zip.file("README.md")!.async("string");
    expect(readme).toContain("omitted");
  });
});
