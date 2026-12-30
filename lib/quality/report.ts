import type { QualityReport, QualityTotals, SourceQuality } from "@/lib/types";

/** Aggregate per-source quality stats into run totals. Pure; unit-tested. */
export function buildQualityReport(sources: SourceQuality[]): QualityReport {
  const totals: QualityTotals = {
    sources: sources.length,
    pagesExtracted: 0,
    ocrPages: 0,
    charactersIn: 0,
    charactersCleaned: 0,
    headerFooterLinesRemoved: 0,
    piiRedactions: 0,
    piiFound: 0,
    piiRejected: 0,
    meanQualityScore: 0,
    lowQualityChunks: 0,
    chunksBeforeDedup: 0,
    chunksProduced: 0,
    duplicatesRemoved: 0,
    chunksDroppedBelowMin: 0,
    tokensDroppedBelowMin: 0,
  };
  for (const source of sources) {
    totals.pagesExtracted += source.pagesExtracted;
    totals.ocrPages += source.ocrPages;
    totals.charactersIn += source.charactersIn;
    totals.charactersCleaned += source.charactersCleaned;
    totals.headerFooterLinesRemoved += source.headerFooterLinesRemoved;
    totals.piiRedactions += source.piiRedactions;
    totals.piiFound += source.piiFound;
    totals.piiRejected += source.piiRejected;
    totals.lowQualityChunks += source.lowQualityChunks;
    totals.chunksBeforeDedup += source.chunksBeforeDedup;
    totals.chunksProduced += source.chunksProduced;
    totals.duplicatesRemoved += source.duplicatesRemoved;
    totals.chunksDroppedBelowMin += source.chunksDroppedBelowMin;
    totals.tokensDroppedBelowMin += source.tokensDroppedBelowMin;
  }
  const produced = totals.chunksProduced;
  totals.meanQualityScore = produced
    ? sources.reduce((sum, s) => sum + s.meanQualityScore * s.chunksProduced, 0) / produced
    : 0;
  return { sources, totals, scoreHistogram: Array.from({ length: 10 }, () => 0) };
}

/** 10-bucket histogram of chunk quality scores. */
export function scoreHistogram(scores: number[]): number[] {
  const buckets = Array.from({ length: 10 }, () => 0);
  for (const score of scores) {
    buckets[Math.min(9, Math.max(0, Math.floor(score * 10)))] += 1;
  }
  return buckets;
}
