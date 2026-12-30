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
    totals.chunksBeforeDedup += source.chunksBeforeDedup;
    totals.chunksProduced += source.chunksProduced;
    totals.duplicatesRemoved += source.duplicatesRemoved;
    totals.chunksDroppedBelowMin += source.chunksDroppedBelowMin;
    totals.tokensDroppedBelowMin += source.tokensDroppedBelowMin;
  }
  return { sources, totals };
}
