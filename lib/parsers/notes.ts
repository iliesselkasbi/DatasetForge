export async function extractNotes(file: File): Promise<string> {
  if (file.name.toLocaleLowerCase().endsWith(".docx")) {
    const mammoth = await import("mammoth");
    const result = await mammoth.extractRawText({ arrayBuffer: await file.arrayBuffer() });
    return result.value;
  }

  const text = await file.text();
  return text
    .replace(/^---\r?\n[\s\S]*?\r?\n---\s*(?:\r?\n|$)/, "")
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, "$2")
    .replace(/\[\[([^\]]+)\]\]/g, "$1")
    .replace(/^\s*>\s*\[![^\]]+\]\s*/gm, "> ")
    .replace(/^\s*>\s?/gm, "")
    .trim();
}
