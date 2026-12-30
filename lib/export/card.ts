import JSZip from "jszip";
import { formatDataset } from "@/lib/export/formatters";
import type { SplitName, SplitRatios } from "@/lib/export/splits";
import type { CleaningConfig, DatasetFormat, DatasetRow } from "@/lib/types";

/**
 * Dataset card + Hugging Face-ready zip export (spec §4.2).
 *
 * The card is a README.md with YAML frontmatter (`license`,
 * `task_categories`, `language`, `pretty_name`, `size_categories`, and a
 * `configs` block pointing at data/*.jsonl) so a folder/zip of
 * README.md + data/train.jsonl (+ validation/test) loads directly with
 * `datasets.load_dataset`. The body records provenance, cleaning config,
 * PII handling, quality stats, split seed/sizes, and known limitations —
 * including the one that matters most: names and addresses are NOT
 * detected by the PII scrubber.
 */

export interface DatasetCardSource {
  name: string;
  kind?: string;
  pages?: number;
  rows?: number;
  tokens?: number;
}

export interface DatasetCardPii {
  found: number;
  /** Findings redacted in the exported rows (accepted in review). */
  redacted: number;
  /** Findings the user rejected in review; those spans remain in the text. */
  rejected: number;
  byType?: Record<string, number>;
}

export interface DatasetCardQuality {
  meanScore?: number;
  lowQualityChunks?: number;
  duplicatesRemoved?: number;
  /** 10 buckets, bucket i = rows/chunks with score in [i/10, (i+1)/10). */
  scoreHistogram?: number[];
}

export interface DatasetCardSplits {
  seed?: number;
  ratios?: SplitRatios;
  counts: Record<SplitName, number>;
  /** Near-duplicate clusters kept whole across splits, if known. */
  clusterCount?: number;
}

export interface DatasetCardInput {
  prettyName?: string;
  description?: string;
  /**
   * License identifier, ideally an SPDX/HF id like "mit" or "cc-by-4.0".
   * Defaults to "unknown" and the card warns that the user must confirm
   * they have the rights to share the source documents.
   */
  license?: string;
  /** Default "pretraining". */
  format?: DatasetFormat;
  sources: Array<DatasetCardSource | string>;
  /** Default: sum of split counts when splits are given, else 0. */
  rowCount?: number;
  tokenCount?: number;
  cleaning?: Partial<CleaningConfig>;
  pii?: DatasetCardPii;
  quality?: DatasetCardQuality;
  splits?: DatasetCardSplits;
  /** ISO language codes. Default ["en"] (OCR/extraction are English-only). */
  language?: string[];
  taskCategories?: string[];
  /** Extra limitation bullets, appended to the built-in ones. */
  limitations?: string[];
  /** ISO date (YYYY-MM-DD) stamped on the card. Default: today. */
  createdAt?: string;
}

const SPLIT_NAMES: SplitName[] = ["train", "validation", "test"];
const FORMAT_LABELS: Record<DatasetFormat, string> = {
  pretraining: "Pretraining (`{\"text\": …}`)",
  alpaca: "Alpaca (`instruction` / `input` / `output`)",
  sharegpt: "ShareGPT (`conversations`)",
};

function num(value: number): string {
  return value.toLocaleString("en-US");
}

/** YAML double-quoted scalar; JSON string syntax is valid YAML here. */
function yamlString(value: string): string {
  return JSON.stringify(value);
}

function sizeCategory(rowCount: number): string {
  if (rowCount < 1_000) return "n<1K";
  if (rowCount < 10_000) return "1K<n<10K";
  if (rowCount < 100_000) return "10K<n<100K";
  if (rowCount < 1_000_000) return "100K<n<1M";
  return "n>1M";
}

function rowCountOf(input: DatasetCardInput): number {
  if (input.rowCount !== undefined) return input.rowCount;
  if (input.splits) {
    return input.splits.counts.train + input.splits.counts.validation + input.splits.counts.test;
  }
  return 0;
}

function normalizeSources(
  sources: Array<DatasetCardSource | string>,
): DatasetCardSource[] {
  return sources.map((source) => (typeof source === "string" ? { name: source } : source));
}

function frontmatter(input: DatasetCardInput, license: string): string {
  const lines: string[] = ["---"];
  lines.push(`license: ${yamlString(license)}`);
  lines.push(`pretty_name: ${yamlString(input.prettyName ?? "DatasetForge Dataset")}`);
  lines.push("language:");
  for (const language of input.language?.length ? input.language : ["en"]) {
    lines.push(`- ${yamlString(language)}`);
  }
  lines.push("task_categories:");
  for (const task of input.taskCategories?.length ? input.taskCategories : ["text-generation"]) {
    lines.push(`- ${yamlString(task)}`);
  }
  lines.push("size_categories:");
  lines.push(`- ${yamlString(sizeCategory(rowCountOf(input)))}`);
  if (input.splits) {
    const present = SPLIT_NAMES.filter((name) => input.splits!.counts[name] > 0);
    if (present.length) {
      lines.push("configs:");
      lines.push("- config_name: default");
      lines.push("  data_files:");
      for (const name of present) {
        lines.push(`  - split: ${name}`);
        lines.push(`    path: data/${name}.jsonl`);
      }
    }
  }
  lines.push("---");
  return lines.join("\n");
}

function cleaningLines(cleaning: Partial<CleaningConfig> | undefined): string[] {
  if (!cleaning) return ["- Cleaning configuration was not recorded for this export."];
  const onOff = (value: boolean | undefined) =>
    value === undefined ? "not recorded" : value ? "on" : "off";
  const lines = [
    `- Header/footer removal: ${onOff(cleaning.removeHeaders)}`,
    `- URL removal: ${onOff(cleaning.removeUrls)}`,
    `- Dehyphenation: ${onOff(cleaning.dehyphenate)}`,
    `- Near-duplicate removal: ${onOff(cleaning.deduplicate)}` +
      (cleaning.deduplicate && cleaning.dedupThreshold !== undefined
        ? ` (Jaccard threshold ${cleaning.dedupThreshold})`
        : ""),
    `- PII scrubbing: ${onOff(cleaning.scrubPii)}`,
  ];
  return lines;
}

export function generateDatasetCard(input: DatasetCardInput): string {
  const license = (input.license ?? "unknown").trim().toLowerCase() || "unknown";
  const sources = normalizeSources(input.sources);
  const createdAt = input.createdAt ?? new Date().toISOString().slice(0, 10);
  const sections: string[] = [frontmatter(input, license)];

  sections.push(`# ${input.prettyName ?? "DatasetForge Dataset"}`);
  sections.push(
    input.description ??
      "A dataset built locally in the browser with [DatasetForge](https://github.com/iliesselkasbi/DatasetForge) " +
        "from the source documents listed below. Source files were processed on the creator's machine and never uploaded.",
  );

  const summary = [
    "## Dataset summary",
    "",
    `- **Rows:** ${num(rowCountOf(input))}`,
    ...(input.tokenCount !== undefined
      ? [`- **Tokens (approx.):** ${num(input.tokenCount)}`]
      : []),
    `- **Format:** ${FORMAT_LABELS[input.format ?? "pretraining"]}`,
    `- **Source documents:** ${num(sources.length)}`,
    `- **Created:** ${createdAt}`,
    "- Rows carry a `metadata` object (JSON/JSONL) with source document, page span, " +
      "extraction method (`text`/`ocr`, with OCR confidence when applicable), and quality score.",
  ];
  sections.push(summary.join("\n"));

  if (input.splits) {
    const { seed, ratios, counts, clusterCount } = input.splits;
    const lines = [
      "## Splits",
      "",
      "| Split | Rows | File |",
      "| --- | ---: | --- |",
      ...SPLIT_NAMES.map((name) =>
        counts[name] > 0
          ? `| ${name} | ${num(counts[name])} | \`data/${name}.jsonl\` |`
          : `| ${name} | 0 | _(omitted — empty split)_ |`,
      ),
      "",
      ...(seed !== undefined
        ? [`- **Seed:** ${seed} (same rows + seed + ratios reproduce this exact split)`]
        : []),
      ...(ratios
        ? [
            `- **Requested ratios:** train ${ratios.train}, validation ${ratios.validation}, test ${ratios.test}`,
          ]
        : []),
      "- Near-duplicate rows were clustered before splitting and each cluster was assigned " +
        "to a single split, so near-duplicates cannot leak between train and validation/test" +
        (clusterCount !== undefined ? ` (${num(clusterCount)} clusters)` : "") +
        ". Splits are stratified by source document when there is more than one source.",
    ];
    const empty = SPLIT_NAMES.filter((name) => counts[name] === 0);
    if (empty.length) {
      lines.push(
        `- Empty split${empty.length > 1 ? "s" : ""} (${empty.join(", ")}) ` +
          `${empty.length > 1 ? "were" : "was"} omitted from the export rather than written as empty files.`,
      );
    }
    sections.push(lines.join("\n"));
  }

  const sourceLines = ["## Source documents", ""];
  if (sources.length) {
    sourceLines.push("| Document | Kind | Pages | Rows | Tokens |", "| --- | --- | ---: | ---: | ---: |");
    for (const source of sources) {
      const cell = (value: number | undefined) => (value === undefined ? "—" : num(value));
      sourceLines.push(
        `| ${source.name.replace(/\|/g, "\\|")} | ${source.kind ?? "—"} | ${cell(source.pages)} | ${cell(source.rows)} | ${cell(source.tokens)} |`,
      );
    }
  } else {
    sourceLines.push("No source documents were recorded for this export.");
  }
  sections.push(sourceLines.join("\n"));

  sections.push(
    ["## Cleaning and preprocessing", "", ...cleaningLines(input.cleaning)].join("\n"),
  );

  const piiLines = ["## PII handling", ""];
  if (input.pii) {
    piiLines.push(
      `- Findings detected: ${num(input.pii.found)}`,
      `- Redacted in this export: ${num(input.pii.redacted)}`,
      `- Rejected in review (left in the text): ${num(input.pii.rejected)}`,
    );
    const byType = Object.entries(input.pii.byType ?? {}).filter(([, count]) => count > 0);
    if (byType.length) {
      piiLines.push(
        `- By type: ${byType.map(([type, count]) => `${type} ${num(count)}`).join(", ")}`,
      );
    }
  } else {
    piiLines.push("- PII counts were not recorded for this export.");
  }
  piiLines.push(
    "- Detectors cover structured identifiers (email, phone, SSN, credit card, IP, IBAN, " +
      "API-key-shaped strings, contextual dates of birth).",
    "- **Limitation: personal names and postal addresses are not detected.** " +
      "Review the text yourself before sharing if your documents contain them.",
  );
  sections.push(piiLines.join("\n"));

  if (input.quality) {
    const quality = input.quality;
    const lines = ["## Quality", ""];
    if (quality.meanScore !== undefined) {
      lines.push(`- Mean chunk quality score (0–1): ${quality.meanScore.toFixed(3)}`);
    }
    if (quality.lowQualityChunks !== undefined) {
      lines.push(`- Low-quality chunks flagged: ${num(quality.lowQualityChunks)}`);
    }
    if (quality.duplicatesRemoved !== undefined) {
      lines.push(`- Duplicate/near-duplicate chunks removed: ${num(quality.duplicatesRemoved)}`);
    }
    if (quality.scoreHistogram?.length) {
      lines.push(
        "- Quality score histogram (0.0–1.0 in 0.1 buckets): " +
          quality.scoreHistogram.map((count) => num(count)).join(", "),
      );
    }
    if (lines.length > 2) sections.push(lines.join("\n"));
  }

  const limitations = [
    "Personal names and postal addresses are not detected by the PII scrubber (see PII handling).",
    "OCR is English-only and does not handle handwriting; OCR-derived rows record their confidence in `metadata`.",
    "Extraction is text-layer based: complex layouts (multi-column pages, tables) may lose structure or reading order.",
    ...(input.limitations ?? []),
  ];
  sections.push(
    ["## Known limitations", "", ...limitations.map((item) => `- ${item}`)].join("\n"),
  );

  const licenseLines = ["## License", ""];
  if (license === "unknown") {
    licenseLines.push(
      "**License not specified (`unknown`).** The creator must confirm they have the rights " +
        "to use and share the source documents before distributing this dataset.",
    );
  } else {
    licenseLines.push(`This dataset is released under the \`${license}\` license.`);
    licenseLines.push(
      "The creator is responsible for confirming the source documents may be shared under this license.",
    );
  }
  sections.push(licenseLines.join("\n"));

  if (input.splits && SPLIT_NAMES.some((name) => input.splits!.counts[name] > 0)) {
    sections.push(
      [
        "## Usage",
        "",
        "```python",
        "from datasets import load_dataset",
        "",
        'dataset = load_dataset("json", data_files={',
        ...SPLIT_NAMES.filter((name) => input.splits!.counts[name] > 0).map(
          (name) => `    "${name}": "data/${name}.jsonl",`,
        ),
        "})",
        "```",
        "",
        "Or, once uploaded to the Hugging Face Hub, `load_dataset(\"<user>/<dataset>\")` " +
          "picks up the splits from this card's `configs` frontmatter.",
      ].join("\n"),
    );
  }

  sections.push(
    "---\n\nGenerated by DatasetForge. Documents were processed locally in the browser; " +
      "raw source files were not uploaded.",
  );

  return sections.join("\n\n") + "\n";
}

/** Single-file card export: just the README.md, no zip. */
export function buildDatasetCardFile(input: DatasetCardInput): {
  filename: string;
  content: string;
  mimeType: string;
} {
  return {
    filename: "README.md",
    content: generateDatasetCard(input),
    mimeType: "text/markdown",
  };
}

export interface DatasetZipInput {
  format: DatasetFormat;
  /** Split rows, e.g. the SplitResult returned by splitRows(). */
  splits: Record<SplitName, DatasetRow[]>;
  /**
   * Card input, or a pre-generated card markdown string. When given an
   * input object without `splits`, split counts are filled in from
   * `splits` automatically; `rowCount` defaults to the total row count.
   */
  card: DatasetCardInput | string;
}

/**
 * Build the HF-ready zip as bytes: README.md (dataset card) plus
 * data/train.jsonl / data/validation.jsonl / data/test.jsonl. Empty
 * splits are omitted (and noted in the card). JSONL rows are serialized
 * with the same formatDataset() used for plain downloads, with a
 * trailing newline per file.
 */
export async function buildDatasetZipBytes(input: DatasetZipInput): Promise<Uint8Array> {
  const counts: Record<SplitName, number> = {
    train: input.splits.train.length,
    validation: input.splits.validation.length,
    test: input.splits.test.length,
  };
  const cardMarkdown =
    typeof input.card === "string"
      ? input.card
      : generateDatasetCard({
          ...input.card,
          format: input.card.format ?? input.format,
          rowCount: input.card.rowCount ?? counts.train + counts.validation + counts.test,
          splits: input.card.splits ?? { counts },
        });

  const zip = new JSZip();
  zip.file("README.md", cardMarkdown);
  for (const name of SPLIT_NAMES) {
    const rows = input.splits[name];
    if (!rows.length) continue;
    zip.file(`data/${name}.jsonl`, formatDataset(rows, input.format, "jsonl") + "\n");
  }
  return zip.generateAsync({ type: "uint8array" });
}

/** Blob variant of buildDatasetZipBytes, ready for a browser download. */
export async function buildDatasetZip(input: DatasetZipInput): Promise<Blob> {
  const bytes = await buildDatasetZipBytes(input);
  return new Blob([bytes as BlobPart], { type: "application/zip" });
}
