import type { PageProvenance } from "@/lib/types";

/**
 * Built-in sample document for the one-click demo. Bundled in code (no
 * fetch) and sent through the real pipeline, so visitors see chunks,
 * provenance, and the quality report in seconds. It deliberately exercises
 * headings, a repeated header/footer, PII-looking strings, and a duplicated
 * paragraph (watch duplicatesRemoved in the quality report).
 */
export const SAMPLE_NAME = "sample-field-guide.pdf";

const HEADER = "DatasetForge Field Guide";
const FOOTER = "Internal draft - do not distribute";

function paragraph(topic: string, detail: string): string {
  return (
    `${topic} matters because datasets fail quietly. ${detail} ` +
    `When a team records where every chunk came from, reviewers can trace a ` +
    `suspicious row back to its page instead of guessing. That traceability ` +
    `turns cleaning from folklore into engineering: each rule can be measured, ` +
    `each removal explained, and each regression caught by a test before it ` +
    `reaches a training run that costs real money.`
  );
}

const DUPLICATE =
  "Quality is not a vibe. A dataset builder should report pages extracted, " +
  "characters removed, chunks dropped, and duplicates eliminated on every run.";

export const SAMPLE_PAGES: string[] = [
  [
    HEADER,
    "# Getting Started",
    paragraph("Provenance", "A chunk without a source page is an orphan."),
    paragraph("Cleaning", "Headers and footers repeat on every page and pollute training data."),
    "Questions about this guide go to field-guide@example.com or call (415) 555-0132.",
    DUPLICATE,
    FOOTER,
  ].join("\n\n"),
  [
    HEADER,
    "# Cleaning Rules",
    paragraph("Deduplication", "Near-duplicates overweight whatever document was copied most often."),
    paragraph("Redaction", "Email addresses and phone numbers should never reach a public dataset."),
    "The staging server at 192.168.10.24 mirrors the guide for the docs team.",
    FOOTER,
  ].join("\n\n"),
  [
    HEADER,
    "# Quality Reports",
    paragraph("Measurement", "Characters in versus characters out shows exactly what cleaning removed."),
    paragraph("Chunking", "Token-aware chunks keep sections together instead of slicing mid-sentence."),
    DUPLICATE,
    "## Summary",
    paragraph("Trust", "Show your work and users will trust the output."),
    FOOTER,
  ].join("\n\n"),
];

export const SAMPLE_PAGE_PROVENANCE: PageProvenance[] = SAMPLE_PAGES.map((_, index) => ({
  page: index + 1,
  method: "text",
}));
