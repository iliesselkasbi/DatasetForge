export interface PdfExtraction {
  pages: string[];
  pageCount: number;
}

interface PdfTextItem {
  str: string;
  transform: number[];
  width: number;
}

export async function extractPdf(
  file: File,
  onProgress: (pageNumber: number, pageCount: number) => void,
): Promise<PdfExtraction> {
  const pdfjs = await import("pdfjs-dist");
  pdfjs.GlobalWorkerOptions.workerSrc = "/pdf.worker.min.mjs";
  const loadingTask = pdfjs.getDocument({ data: await file.arrayBuffer() });
  const pages: string[] = [];
  let pageCount = 0;

  try {
    const document = await loadingTask.promise;
    pageCount = document.numPages;
    for (let pageNumber = 1; pageNumber <= pageCount; pageNumber += 1) {
      const page = await document.getPage(pageNumber);
      try {
        const content = await page.getTextContent();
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
        pages.push(lines.map((line) => line.text).join("\n"));
      } finally {
        page.cleanup();
      }

      if (pageNumber % 25 === 0 || pageNumber === pageCount) {
        onProgress(pageNumber, pageCount);
      }
    }
  } finally {
    await loadingTask.destroy();
  }

  return { pages, pageCount };
}
