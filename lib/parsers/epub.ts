import JSZip from "jszip";

function elementsByLocalName(node: Document, localName: string): Element[] {
  return Array.from(node.getElementsByTagNameNS("*", localName));
}

function parseXml(xml: string, name: string): Document {
  const document = new DOMParser().parseFromString(xml, "application/xml");
  if (document.getElementsByTagName("parsererror").length) {
    throw new Error(`${name} contains invalid XML.`);
  }
  return document;
}

function resolveZipPath(basePath: string, href: string): string {
  const resolved = new URL(href, `https://epub.invalid/${basePath}`);
  if (resolved.origin !== "https://epub.invalid") {
    throw new Error("EPUB chapter paths must be local to the archive.");
  }
  return decodeURIComponent(resolved.pathname.slice(1));
}

export async function extractEpub(
  file: File,
  onProgress: (chapterNumber: number, chapterCount: number) => void,
): Promise<{ chapters: string[] }> {
  const archive = await JSZip.loadAsync(await file.arrayBuffer());
  const containerFile = archive.file("META-INF/container.xml");
  if (!containerFile) throw new Error("EPUB is missing META-INF/container.xml.");

  const container = parseXml(await containerFile.async("string"), "EPUB container");
  const packagePath = elementsByLocalName(container, "rootfile")[0]?.getAttribute("full-path");
  if (!packagePath) throw new Error("EPUB container does not identify a package document.");

  const packageFile = archive.file(packagePath);
  if (!packageFile) throw new Error("EPUB package document was not found.");
  const packageDocument = parseXml(await packageFile.async("string"), "EPUB package");
  const manifest = new Map(
    elementsByLocalName(packageDocument, "item")
      .map((item) => [item.getAttribute("id") ?? "", item.getAttribute("href") ?? ""] as const)
      .filter(([id, href]) => Boolean(id && href)),
  );
  const spine = elementsByLocalName(packageDocument, "itemref")
    .map((item) => manifest.get(item.getAttribute("idref") ?? ""))
    .filter((href): href is string => Boolean(href));

  if (!spine.length) throw new Error("EPUB package has no readable spine chapters.");

  const basePath = packagePath.slice(0, packagePath.lastIndexOf("/") + 1);
  const chapters: string[] = [];
  for (let index = 0; index < spine.length; index += 1) {
    const path = resolveZipPath(basePath, spine[index]);
    const chapter = archive.file(path);
    if (!chapter) throw new Error(`EPUB chapter "${path}" was not found.`);
    const document = new DOMParser().parseFromString(await chapter.async("string"), "text/html");
    document.querySelectorAll("script, style, noscript").forEach((element) => element.remove());
    chapters.push(document.body.textContent?.replace(/\s+/g, " ").trim() ?? "");
    if ((index + 1) % 25 === 0 || index + 1 === spine.length) {
      onProgress(index + 1, spine.length);
    }
  }

  return { chapters };
}
