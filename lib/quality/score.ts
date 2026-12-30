import type { ChunkQuality } from "@/lib/types";

/**
 * Per-chunk quality scoring (Phase 1, spec §3.3). Deterministic and
 * explainable: every signal is a ratio a human can recompute, and the
 * reason codes name which signal dragged the score down. No ML model.
 */

const COMMON_WORDS = new Set(
  (
    "the of and a an in is it you that he was for on are as with his they i at be this have from or one had by word but not what all were we when your can said there use each which she do how their if will up other about out many then them these so some her would make like him into time has look two more write go see number no way could people my than first water been call who oil its now find long down day did get come made may part over new sound take only little work know place year live me back give most very after thing our just name good sentence man think say great where help through much before line right too mean old any same tell boy follow came want show also around form three small set put end does another well large must big even such because turn here why ask went men read need land different home us move try kind hand picture again change off play spell air away animal house point page letter mother answer found study still learn should world high every near add food between own below country plant last school father keep tree never start city earth eye light thought head under story saw left few while along might close something seem next hard open example begin life always those both paper together got group often run data text document page section chapter report study results method system using based information"
  ).split(" "),
);

const COMMON_TRIGRAMS = [
  " the", "ing", "and", "ion", "ent", "for", "her", "tha", "nth", "ere",
  "ter", "est", "ers", "ati", "hat", "ate", "all", "eth", "hes", "ver",
  "his", "oft", "ith", "fth", "sth", "oth", "res", "ont", " of ", " to ",
];

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

export function scoreChunk(text: string, ocrConfidence?: number): ChunkQuality {
  const reasons: string[] = [];
  const trimmed = text.trim();
  if (!trimmed) return { score: 0, reasons: ["EMPTY"] };

  const letters = (trimmed.match(/[A-Za-z]/g) ?? []).length;
  const alphaRatio = letters / trimmed.length;
  const words = trimmed.toLocaleLowerCase().match(/[a-z][a-z'-]*/g) ?? [];
  const dictionaryRatio = words.length
    ? words.filter((word) => COMMON_WORDS.has(word)).length / words.length
    : 0;
  const symbols = (trimmed.match(/[^\w\s.,;:!?'"()\-]/g) ?? []).length;
  const symbolDensity = symbols / trimmed.length;

  const lines = trimmed.split("\n").map((line) => line.trim()).filter(Boolean);
  const uniqueLines = new Set(lines.map((line) => line.toLocaleLowerCase()));
  const repeatedLineRatio = lines.length > 1 ? 1 - uniqueLines.size / lines.length : 0;
  const meanLineLength = lines.length
    ? lines.reduce((total, line) => total + line.length, 0) / lines.length
    : trimmed.length;

  const lower = ` ${trimmed.toLocaleLowerCase()} `;
  const trigramHits = COMMON_TRIGRAMS.reduce(
    (total, trigram) => total + (lower.split(trigram).length - 1),
    0,
  );
  const trigramRate = words.length ? trigramHits / words.length : 0;

  // Signal scores, each 0-1. Weights sum to 1.
  const alphaScore = clamp01((alphaRatio - 0.35) / 0.45);
  const dictionaryScore = clamp01(dictionaryRatio / 0.45);
  const symbolScore = clamp01(1 - symbolDensity / 0.12);
  const repetitionScore = clamp01(1 - repeatedLineRatio * 1.6);
  const lineScore = clamp01(meanLineLength / 45);
  const languageScore = clamp01(trigramRate / 0.9);

  const meanWordLength = words.length
    ? words.reduce((total, word) => total + word.length, 0) / words.length
    : 0;
  const wordLengthScore = clamp01((meanWordLength - 2) / 2.5);
  let score =
    0.1 * alphaScore +
    0.4 * dictionaryScore +
    0.08 * symbolScore +
    0.14 * repetitionScore +
    0.06 * lineScore +
    0.12 * languageScore +
    0.1 * wordLengthScore;
  // Heavy line repetition is boilerplate even when the words are English.
  if (repeatedLineRatio > 0.25) score *= 1 - repeatedLineRatio * 0.75;
  if (lines.length > 3 && meanLineLength < 6) score *= 0.55;

  if (alphaRatio < 0.55) reasons.push("LOW_ALPHA");
  if (dictionaryRatio < 0.18) reasons.push("LOW_DICTIONARY");
  if (symbolDensity > 0.05) reasons.push("SYMBOL_DENSE");
  if (repeatedLineRatio > 0.25) reasons.push("BOILERPLATE");
  if (meanLineLength < 18 && lines.length > 3) reasons.push("FRAGMENTED_LINES");
  if (trigramRate < 0.25) reasons.push("NON_ENGLISH_OR_GARBAGE");
  if (ocrConfidence !== undefined) {
    // OCR confidence (0-100) caps trust in the chunk's text.
    score *= 0.55 + 0.45 * clamp01(ocrConfidence / 100);
    if (ocrConfidence < 75) reasons.push("OCR_LOW_CONF");
  }

  return { score: Math.round(clamp01(score) * 1000) / 1000, reasons };
}
