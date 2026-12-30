/**
 * Lazy OCR fallback for scanned / image-only PDF pages.
 *
 * Tesseract.js is dynamically imported so it never bloats the initial
 * bundle: it is only fetched the first time a page has (almost) no
 * extractable text. Recognition itself runs locally in a Web Worker;
 * the document is never uploaded. Note the first OCR run downloads the
 * Tesseract engine + English language data from the tesseract.js CDN
 * defaults, then caches them in the browser.
 */

/** Pages with fewer non-whitespace characters than this are treated as scanned. */
export const OCR_TEXT_THRESHOLD = 20;

export function pageNeedsOcr(extractedText: string): boolean {
  return extractedText.replace(/\s/g, "").length < OCR_TEXT_THRESHOLD;
}

export function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export interface OcrResult {
  text: string;
  /** Tesseract mean confidence, 0-100. */
  confidence: number;
}

export interface OcrSession {
  recognize(canvas: HTMLCanvasElement): Promise<OcrResult>;
  terminate(): Promise<void>;
}

export async function createOcrSession(
  onProgress?: (status: string, progress: number) => void,
): Promise<OcrSession> {
  const { createWorker } = await import("tesseract.js");
  const worker = await withTimeout(
    createWorker("eng", undefined, {
      logger: (message) => onProgress?.(message.status, message.progress),
    }),
    120_000,
    "OCR engine failed to load within 2 minutes. Check your connection (first OCR run downloads the engine) and try again.",
  );
  return {
    async recognize(canvas) {
      const result = await withTimeout(
        worker.recognize(canvas),
        180_000,
        "OCR timed out on a page after 3 minutes. Try a smaller or lower-resolution scan.",
      );
      return { text: result.data.text.trim(), confidence: result.data.confidence };
    },
    async terminate() {
      await worker.terminate();
    },
  };
}
