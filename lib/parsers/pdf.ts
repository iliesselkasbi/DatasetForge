import { createOcrSession, pageNeedsOcr, withTimeout, type OcrSession } from "./ocr";
import type { PageProvenance } from "@/lib/types";

export interface PdfExtraction {
  pages: string[];
  pageCount: number;
  /** Pages whose text came from OCR because they had no extractable text. */
  ocrPageCount: number;
  /** Per-page extraction method (and OCR confidence), 1-based pages. */
  pageProvenance: PageProvenance[];
}

interface PdfTextItem {
  str: string;
  transform: number[];
  width: number;
}

export type PdfProgress = (message: string) => void;

const OPEN_TIMEOUT_MS = 30_000;
const PAGE_TIMEOUT_MS = 30_000;

export async function extractPdf(file: File, onProgress: PdfProgress): Promise<PdfExtraction> {
  const pdfjs = await import("pdfjs-dist");
  // Bundler-resolved worker URL: no reliance on a postinstall-copied
  // public/ file that silently 404s if install scripts were skipped.
  pdfjs.GlobalWorkerOptions.workerSrc = new URL(
    "pdfjs-dist/build/pdf.worker.min.mjs",
    import.meta.url,
  ).toString();

  const loadingTask = pdfjs.getDocument({ data: await file.arrayBuffer() });
  const pages: string[] = [];
  const pageProvenance: PageProvenance[] = [];
  let pageCount = 0;
  let ocrPageCount = 0;
  let ocr: OcrSession | null = null;

  try {
    const pdfDocument = await withTimeout(
      loadingTask.promise,
      OPEN_TIMEOUT_MS,
      `Could not open ${file.name} within 30 seconds. The PDF may be corrupt or password-protected.`,
    );
    pageCount = pdfDocument.numPages;

    for (let pageNumber = 1; pageNumber <= pageCount; pageNumber += 1) {
      onProgress(`Extracting page ${pageNumber} / ${pageCount} · ${file.name}`);
      const page = await withTimeout(
        pdfDocument.getPage(pageNumber),
        PAGE_TIMEOUT_MS,
        `Timed out reading page ${pageNumber} of ${file.name}.`,
      );
      try {
        const content = await withTimeout(
          page.getTextContent(),
          PAGE_TIMEOUT_MS,
          `Timed out extracting text from page ${pageNumber} of ${file.name}.`,
        );
        const items = content.items
          .filter((item): item is typeof item & PdfTextItem => "str" in item && "transform" in item)
          .map((item) => ({
            text: item.str,
            x: item.transform[4],
            y: item.transform[5],
            width: item.width,
          }))
          .filter((item) => item.text.trim());
        items.sort((a, b) => {
          if (Math.abs(a.y - b.y) > 3) return b.y - a.y;
          return a.x - b.x;
        });

        const lines: Array<{ y: number; right: number; text: string }> = [];
        for (const item of items) {
          const line = lines.find((candidate) => Math.abs(candidate.y - item.y) <= 3);
          if (!line) {
            lines.push({ y: item.y, right: item.x + item.width, text: item.text });
          } else {
            const separator = item.x - line.right > 18 ? "    " : " ";
            line.text += `${separator}${item.text}`;
            line.right = item.x + item.width;
          }
        }
        let text = lines.map((line) => line.text).join("\n");

        if (pageNeedsOcr(text)) {
          // Scanned / image-only page: render at ~2x and OCR locally.
          onProgress(
            `Page ${pageNumber} / ${pageCount} has no extractable text — running OCR · ${file.name}`,
          );
          ocr ??= await createOcrSession((status, progress) => {
            if (status === "recognizing text") {
              onProgress(
                `OCR page ${pageNumber} / ${pageCount} · ${Math.round(progress * 100)}% · ${file.name}`,
              );
            }
          });
          const viewport = page.getViewport({ scale: 2 });
          const canvas = document.createElement("canvas");
          canvas.width = Math.ceil(viewport.width);
          canvas.height = Math.ceil(viewport.height);
          const context = canvas.getContext("2d");
          if (!context) throw new Error("Could not create a canvas to OCR this PDF page.");
          await withTimeout(
            page.render({ canvasContext: context, canvas, viewport }).promise,
            PAGE_TIMEOUT_MS,
            `Timed out rendering page ${pageNumber} of ${file.name} for OCR.`,
          );
          const ocrResult = await ocr.recognize(canvas);
          if (ocrResult.text) {
            text = ocrResult.text;
            ocrPageCount += 1;
            pageProvenance.push({
              page: pageNumber,
              method: "ocr",
              ocrConfidence: Math.round(ocrResult.confidence),
            });
          }
        }
        if (pageProvenance.at(-1)?.page !== pageNumber) {
          pageProvenance.push({ page: pageNumber, method: "text" });
        }
        pages.push(text);
      } finally {
        page.cleanup();
      }
    }
  } finally {
    await ocr?.terminate().catch(() => undefined);
    await loadingTask.destroy().catch(() => undefined);
  }

  if (!pages.some((page) => page.trim())) {
    throw new Error(
      `${file.name} contains no readable text, even after OCR. It may be blank, ` +
        "handwritten (OCR handles printed text), or too low-resolution to read.",
    );
  }

  return { pages, pageCount, ocrPageCount, pageProvenance };
}
