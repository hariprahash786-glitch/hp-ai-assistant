/* HP AI Assistant v5.0 Personal Knowledge Base.
   Real text extraction with Node built-ins only:
   TXT/CSV/code plain, DOCX/XLSX via ZIP+XML, PDF text-layer via stream inflate.
   Scanned/image PDFs have no text layer -> honest no-OCR message.
   Search: TF-IDF ranking (labelled; pgvector is the production migration). */
"use strict";
const zlib = require("zlib");

function readZipEntries(buffer) {
  const entries = new Map();
  // Find End Of Central Directory
  let eocd = -1;
  for (let i = buffer.length - 22; i >= 0 && i > buffer.length - 66000; i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("Invalid ZIP-based document (DOCX/XLSX).");
  const count = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n++) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) break;
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const nameLen = buffer.readUInt16LE(offset + 28);
    const extraLen = buffer.readUInt16LE(offset + 30);
    const commentLen = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString("utf8", offset + 46, offset + 46 + nameLen);
    const localNameLen = buffer.readUInt16LE(localOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const compressed = buffer.subarray(dataStart, dataStart + compressedSize);
    try {
      entries.set(name, method === 0 ? Buffer.from(compressed) : zlib.inflateRawSync(compressed));
    } catch { /* skip unreadable entry */ }
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}
function xmlText(xml) {
  return xml
    .replace(/<w:p[ >]/g, "\n<w:p ").replace(/<\/w:p>/g, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .split("\n").map(l => l.replace(/\s+/g, " ").trim()).filter(Boolean).join("\n");
}
function extractDocx(buffer) {
  const entries = readZipEntries(buffer);
  const doc = entries.get("word/document.xml");
  if (!doc) throw new Error("DOCX document.xml not found.");
  return xmlText(doc.toString("utf8"));
}
function extractXlsx(buffer) {
  const entries = readZipEntries(buffer);
  const lines = [];
  const shared = entries.get("xl/sharedStrings.xml");
  const sharedStrings = shared
    ? [...shared.toString("utf8").matchAll(/<si>([\s\S]*?)<\/si>/g)].map(m => xmlText(m[1]))
    : [];
  for (const [name, data] of entries) {
    if (!/^xl\/worksheets\/sheet\d+\.xml$/.test(name)) continue;
    const xml = data.toString("utf8");
    for (const row of xml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
      const cells = [];
      for (const cell of row[1].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)) {
        const typeMatch = cell[1].match(/\bt="(\w+)"/);
        const cellType = typeMatch ? typeMatch[1] : null;
        const value = (cell[2].match(/<v>([^<]*)<\/v>/) || [])[1] || "";
        cells.push(cellType === "s" ? (sharedStrings[Number(value)] || "") : value);
      }
      if (cells.some(c => c !== "")) lines.push(cells.join(","));
    }
  }
  if (!lines.length) throw new Error("No readable cells found in XLSX.");
  return lines.join("\n");
}
function extractPdf(buffer) {
  const raw = buffer.toString("latin1");
  const texts = [];
  const streamRe = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let m;
  while ((m = streamRe.exec(raw)) !== null) {
    let content = m[1];
    try { content = zlib.inflateSync(Buffer.from(content, "latin1")).toString("latin1"); }
    catch { /* uncompressed stream */ }
    for (const tj of content.matchAll(/\((?:\\.|[^()\\])*\)\s*Tj/g)) {
      texts.push(tj[0].slice(1, tj[0].lastIndexOf(")"))
        .replace(/\\n/g, "\n").replace(/\\r/g, "").replace(/\\([()\\])/g, "$1"));
    }
    for (const tjArray of content.matchAll(/\[((?:\((?:\\.|[^()\\])*\)|[^\]])*)\]\s*TJ/g)) {
      const parts = [...tjArray[1].matchAll(/\((?:\\.|[^()\\])*\)/g)]
        .map(p => p[0].slice(1, -1).replace(/\\([()\\])/g, "$1"));
      if (parts.length) texts.push(parts.join(""));
    }
  }
  const text = texts.join(" ").replace(/\s+/g, " ").trim();
  if (text.length < 20)
    throw new Error("No extractable text layer found. This looks like a scanned/image PDF; OCR is not available in this build. Upload a text PDF, DOCX or TXT instead.");
  return text;
}
function extractDocument(filename, buffer) {
  const ext = (filename.split(".").pop() || "").toLowerCase();
  if (["txt", "md", "csv", "js", "py", "java", "json", "html", "css", "c", "cpp"].includes(ext))
    return { text: buffer.toString("utf8"), kind: ext === "csv" ? "csv" : "text" };
  if (ext === "docx") return { text: extractDocx(buffer), kind: "docx" };
  if (ext === "xlsx") return { text: extractXlsx(buffer), kind: "xlsx" };
  if (ext === "pdf") return { text: extractPdf(buffer), kind: "pdf" };
  throw new Error("Unsupported file type ." + ext + ". Supported: PDF, DOCX, TXT, CSV, XLSX, source code.");
}
function chunkText(text, size = 900) {
  const paragraphs = String(text).split(/\n+/).map(p => p.trim()).filter(Boolean);
  const chunks = [];
  let current = "";
  for (const p of paragraphs) {
    if ((current + " " + p).length > size && current) { chunks.push(current.trim()); current = p; }
    else current += " " + p;
    while (current.length > size * 1.6) { chunks.push(current.slice(0, size).trim()); current = current.slice(size); }
  }
  if (current.trim()) chunks.push(current.trim());
  return chunks.slice(0, 400);
}
function summarize(text, maxSentences = 5) {
  const sentences = String(text).replace(/\s+/g, " ").match(/[^.!?]+[.!?]+/g) || [];
  if (sentences.length <= maxSentences) return sentences.join(" ").trim() || String(text).slice(0, 600);
  const freq = {};
  for (const w of String(text).toLowerCase().split(/[^a-z0-9]+/)) if (w.length > 3) freq[w] = (freq[w] || 0) + 1;
  return sentences
    .map((s, i) => ({ s: s.trim(), i, score: s.toLowerCase().split(/[^a-z0-9]+/).reduce((a, w) => a + (freq[w] || 0), 0) }))
    .sort((a, b) => b.score - a.score).slice(0, maxSentences)
    .sort((a, b) => a.i - b.i).map(x => x.s).join(" ");
}
function makeQuiz(text, topic, count = 5) {
  const sentences = (String(text).replace(/\s+/g, " ").match(/[^.!?]{40,}[.!?]/g) || [])
    .filter(s => /[A-Za-z]{4,}/.test(s));
  const questions = [];
  const used = new Set();
  for (const sentence of sentences) {
    if (questions.length >= count) break;
    const words = sentence.match(/\b[A-Za-z][a-z]{5,}\b/g) || [];
    const key = words.find(w => !used.has(w.toLowerCase()) &&
      !["which", "because", "through", "between", "example"].includes(w.toLowerCase()));
    if (!key) continue;
    used.add(key.toLowerCase());
    const distractors = [...used].filter(w => w !== key.toLowerCase()).slice(0, 3);
    while (distractors.length < 3) distractors.push(["system", "process", "result", "method"][distractors.length]);
    const options = [key, ...distractors.map(d => d[0].toUpperCase() + d.slice(1))]
      .sort((a, b) => (a.length * 7 + a.charCodeAt(0)) % 5 - (b.length * 7 + b.charCodeAt(0)) % 5);
    questions.push({
      question: "Fill in the blank: " + sentence.trim().replace(new RegExp("\\b" + key + "\\b"), "_____"),
      options, answer: key, source: "document"
    });
  }
  if (!questions.length && topic) {
    questions.push({
      question: "In your own words, what is the main idea of " + topic + "? (Self-check question)",
      options: ["I can explain it simply", "I know part of it", "I need to revise", "Not studied yet"],
      answer: "I can explain it simply", source: "topic"
    });
  }
  return questions;
}
module.exports = { extractDocument, chunkText, summarize, makeQuiz, readZipEntries };
