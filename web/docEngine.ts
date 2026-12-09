import JSZip from "jszip";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import * as pdfjsLib from "pdfjs-dist";
import { Document, HeadingLevel, Packer, Paragraph, TextRun } from "docx";
import { parseResumeText } from "../src/lib/parser";
import { formatSkillDisplay } from "../src/lib/skills";
import type { AnalyzeResponse } from "../src/lib/types";

const SKILLS_HEADING_RE =
  /^(technical\s*skills?|skills?(?:\s*(?:&|\/|and)\s*(?:tools|technologies|expertise|competencies))?|skills?\s*summary|core\s*competencies|competencies|technologies(?:\s*(?:&|\/|and)\s*tools)?|tools(?:\s*(?:&|\/|and)\s*technologies)?|expertise|key\s*skills?|relevant\s*skills?|technical\s*proficiencies|technical\s*competencies|areas\s*of\s*expertise|professional\s*skills?|hard\s*skills?|software\s*skills?|programming\s*skills?)\s*:?\s*$/i;

const SKILLS_INLINE_RE =
  /^(technical\s+skills?|skills?(?:\s*(?:&|\/|and)\s*(?:tools|technologies|expertise|competencies))?|core\s+competencies|competencies|technologies|tools(?:\s*(?:&|\/|and)\s*technologies)?|expertise|key\s+skills?|relevant\s+skills?|technical\s+proficiencies|technical\s+competencies|areas\s+of\s+expertise|professional\s+skills?|hard\s+skills?|software\s+skills?|programming\s+skills?)\s*[:\-\u2013]\s*(.+)$/i;

const SUMMARY_HEADING_RE =
  /^(summary|professional\s*summary|career\s*summary|executive\s*summary|profile\s*summary|summary\s*of\s*qualifications|career\s*objective|objective|profile|personal\s*profile|about\s*me|about|overview)\s*:?\s*$/i;

const SUMMARY_INLINE_RE =
  /^(summary|professional\s+summary|career\s+summary|executive\s+summary|profile\s+summary|career\s+objective|objective|profile|about\s+me)\s*[:\-\u2013]\s*(.+)$/i;

const OTHER_SECTION_RE =
  /^(experience|work\s*experience|professional\s*experience|technical\s*experience|relevant\s*experience|employment|employment\s*history|work\s*history|career\s*history|career\s*highlights|internships?|education|educational\s*background|academic\s*background|academic\s*details|projects|key\s*projects|personal\s*projects|academic\s*projects|technical\s*projects|certifications|certificates|credentials|licenses|courses|training|summary|professional\s*summary|career\s*summary|executive\s*summary|profile\s*summary|summary\s*of\s*qualifications|career\s*objective|objective|profile|personal\s*profile|about\s*me|about|overview|achievements|accomplishments|awards|honors|publications|languages|interests|hobbies|references|volunteer|coursework|additional\s*information|personal\s*details|declaration|extracurriculars?)\s*:?\s*$/i;

const DECORATIVE_LINE_RE = /^[─━═_\-•·.|*~\s]{3,}$/;

export interface ExtractedFileResult {
  text: string;
  pageCount: number;
  multiColumnSuspected: boolean;
}

export interface BulletReplacement {
  original: string;
  replacement: string;
}

export interface InPlaceEditOptions {
  skillsToAdd: string[];
  bulletReplacements?: BulletReplacement[];
  summaryReplacement?: string | null;
  targetPages?: 1 | "full";
}

export interface InPlaceEditResult {
  outBytes: Uint8Array;
  wasChanged: boolean;
  before: string;
  after: string;
  addedCount: number;
  bulletsApplied: number;
  summaryApplied: boolean;
  skippedNames: string[];
  reason: string;
}

interface PdfTextItem {
  str: string;
  x: number;
  y: number;
  width: number;
  height: number;
  isSerif: boolean;
}

interface PdfLine {
  pageIndex: number;
  text: string;
  x0: number;
  x1: number;
  y: number;
  height: number;
  isSerif: boolean;
}

function collapseLetterSpacing(s: string): string {
  // Collapse spaced-out headings like "P R O F E S S I O N A L   S U M M A R Y" -> "PROFESSIONAL SUMMARY"
  const parts = s.trim().split(/\s{2,}/);
  const collapsed = parts.map((chunk) => {
    const tokens = chunk.split(" ");
    if (tokens.length >= 4 && tokens.every((t) => /^[A-Za-z&/]$/.test(t))) {
      return tokens.join("");
    }
    return chunk;
  });
  return collapsed.join(" ");
}

function cleanHeadingCandidate(raw: string): string {
  const firstLine =
    raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0 && !DECORATIVE_LINE_RE.test(l)) ?? "";
  const cleaned = firstLine
    .replace(/^[•▪●◦◆❖➤➢►▸*\-\s]+/, "")
    .replace(/[─━═_]+/g, "")
    .replace(/\s{3,}/g, "  ")
    .trim();
  return collapseLetterSpacing(cleaned).replace(/\s+/g, " ").trim();
}

function normalizeForMatch(text: string): string {
  return text
    .replace(/^[•\-\*\u2022\u25CF\u25AA▪●◦◆❖➤➢►▸]+\s*/, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

async function readPdfLines(bytes: Uint8Array): Promise<{
  lines: PdfLine[];
  pageCount: number;
  multiColumnSuspected: boolean;
  pageSizes: Array<{ width: number; height: number }>;
  headerLinkUrls: string[];
}> {
  const loadingTask = pdfjsLib.getDocument({
    data: bytes.slice(),
    disableWorker: typeof window === "undefined",
  } as Parameters<typeof pdfjsLib.getDocument>[0]);
  const pdf = await loadingTask.promise;
  const lines: PdfLine[] = [];
  const pageSizes: Array<{ width: number; height: number }> = [];
  const headerLinkUrls: string[] = [];
  let multiColumnHits = 0;
  let totalLines = 0;

  for (let p = 1; p <= pdf.numPages; p++) {
    const page = await pdf.getPage(p);
    const viewport = page.getViewport({ scale: 1.0 });
    pageSizes.push({ width: viewport.width, height: viewport.height });
    if (p === 1) {
      try {
        const anns = await page.getAnnotations();
        for (const rawAnn of anns) {
          const ann = rawAnn as { subtype?: string; url?: string; unsafeUrl?: string };
          const rawUrl = (ann.url || ann.unsafeUrl || "").trim();
          if (!rawUrl) continue;
          const cleaned = rawUrl.replace(/^mailto:/i, "").trim();
          if (cleaned && !headerLinkUrls.includes(cleaned)) {
            headerLinkUrls.push(cleaned);
          }
        }
      } catch {
        // Ignore annotation extraction failures on malformed PDFs
      }
    }
    const content = await page.getTextContent();

    const items: PdfTextItem[] = [];
    const styles = (content as { styles?: Record<string, { fontFamily?: string }> }).styles || {};
    for (const raw of content.items) {
      if (!("str" in raw) || !raw.str.trim()) continue;
      const tr = raw.transform as number[];
      const fontName = ("fontName" in raw ? String(raw.fontName) : "") || "";
      const fontFam = (styles[fontName]?.fontFamily || fontName || "").toLowerCase();
      const isSerif = /serif|times|georgia|cambria|garamond|palatino/.test(fontFam) && !/sans/.test(fontFam);
      items.push({
        str: raw.str,
        x: tr[4],
        y: tr[5],
        width: raw.width || 0,
        height: Math.abs(tr[3]) || raw.height || 10,
        isSerif,
      });
    }

    items.sort((a, b) => b.y - a.y || a.x - b.x);
    const rows: PdfTextItem[][] = [];
    for (const item of items) {
      const lastRow = rows[rows.length - 1];
      if (lastRow && Math.abs(lastRow[0].y - item.y) <= 3.2) {
        lastRow.push(item);
      } else {
        rows.push([item]);
      }
    }

    for (const row of rows) {
      row.sort((a, b) => a.x - b.x);
      let hasWideGap = false;
      const segments: PdfTextItem[][] = [[row[0]]];
      for (let i = 1; i < row.length; i++) {
        const prev = row[i - 1];
        const curr = row[i];
        const gap = curr.x - (prev.x + prev.width);
        if (gap > viewport.width * 0.14) {
          hasWideGap = true;
          segments.push([curr]);
        } else {
          segments[segments.length - 1].push(curr);
        }
      }
      totalLines++;
      let rowRightAlignedDate = false;
      if (hasWideGap && segments.length >= 2) {
        const rightText = segments[segments.length - 1].map((i) => i.str).join(" ").trim();
        const isRightAlignedDate =
          rightText.length <= 28 &&
          /\b((?:19|20)\d{2}|present|current|graduated|remote)\b/i.test(rightText);
        if (isRightAlignedDate && segments.length === 2) {
          rowRightAlignedDate = true;
        } else if (!isRightAlignedDate) {
          multiColumnHits++;
        }
      }

      const emitSegments = rowRightAlignedDate
        ? [[...segments[0], ...segments[1]]]
        : segments;

      for (const seg of emitSegments) {
        // Join intra-word/hyphen PDF fragments without spurious spaces when visual gap is tiny
        let joined = "";
        for (let idx = 0; idx < seg.length; idx++) {
          const item = seg[idx];
          const str = item.str;
          if (!joined) {
            joined = str;
            continue;
          }
          const prev = seg[idx - 1];
          const prevRight = prev.x + prev.width;
          const visualGap = item.x - prevRight;
          const prevTrim = prev.str.trimEnd();
          const currTrim = str.trimStart();
          const tightThreshold = Math.max(1.2, (item.height || 9.5) * 0.16);
          const isHyphenJoin =
            prevTrim.endsWith("-") ||
            prevTrim.endsWith("/") ||
            /^[-.,;:!?)\]/]/.test(currTrim);
          if (
            prev.str.endsWith(" ") ||
            str.startsWith(" ") ||
            (visualGap <= tightThreshold && (isHyphenJoin || visualGap <= 0.9))
          ) {
            joined += str;
          } else if (visualGap <= tightThreshold && /[a-zA-Z0-9]$/.test(prevTrim) && /^[a-z]{1,4}\b/.test(currTrim)) {
            joined += str;
          } else {
            joined += " " + str;
          }
        }
        const text = joined.replace(/\s+/g, " ").trim();
        if (!text) continue;
        const x0 = Math.min(...seg.map((i) => i.x));
        const x1 = Math.max(...seg.map((i) => i.x + i.width));
        const y = seg[0].y;
        const height = Math.max(...seg.map((i) => i.height));
        const isSerif = seg.some((i) => i.isSerif);
        lines.push({ pageIndex: p - 1, text, x0, x1, y, height, isSerif });
      }
    }
  }

  return {
    lines,
    pageCount: pdf.numPages,
    multiColumnSuspected: totalLines > 10 && multiColumnHits / totalLines > 0.18,
    pageSizes,
    headerLinkUrls,
  };
}

function getDocxParagraphText(p: Element): string {
  const parts: string[] = [];
  const walk = (node: Node) => {
    if (node.nodeType === 1) {
      const el = node as Element;
      const name = el.localName || el.nodeName.replace(/^.*:/, "");
      if (name === "t" || name === "delText") {
        parts.push(el.textContent || "");
        return;
      }
      if (name === "br" || name === "cr") {
        parts.push("\n");
        return;
      }
      if (name === "tab") {
        parts.push(" ");
        return;
      }
    }
    for (let i = 0; i < node.childNodes.length; i++) {
      walk(node.childNodes[i]);
    }
  };
  walk(p);
  return parts.join("");
}

export function estimateDocxPageCount(docXml: string, words: number): number {
  const breakMatches =
    docXml.match(/<(?:w:lastRenderedPageBreak|w:pageBreakBefore)\b|<w:br\b[^>]*w:type=["']page["']/gi)
      ?.length ?? 0;
  const byBreaks = breakMatches > 0 ? Math.min(5, 1 + breakMatches) : 1;
  const byWords = words > 430 ? Math.min(5, Math.ceil(words / 430)) : 1;
  return Math.max(byBreaks, byWords);
}

export async function extractResumeFromFile(file: File): Promise<ExtractedFileResult> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const lower = file.name.toLowerCase();

  if (lower.endsWith(".pdf")) {
    const { lines, pageCount, multiColumnSuspected, headerLinkUrls } = await readPdfLines(bytes);
    const textLines = lines.map((l) => l.text);
    const joinedLower = textLines.join("\n").toLowerCase();
    const missingHeaderUrls = headerLinkUrls.filter((u) => {
      const stripped = u.replace(/^https?:\/\/(www\.)?/i, "").replace(/\/+$/, "").toLowerCase();
      return stripped && !joinedLower.includes(stripped);
    });
    if (missingHeaderUrls.length && textLines.length) {
      textLines.splice(1, 0, missingHeaderUrls.join(" | "));
    }
    return {
      text: textLines.join("\n"),
      pageCount,
      multiColumnSuspected,
    };
  }

  if (lower.endsWith(".docx")) {
    const zip = await JSZip.loadAsync(bytes);
    const docXml = await zip.file("word/document.xml")?.async("string");
    if (!docXml) {
      return { text: "", pageCount: 1, multiColumnSuspected: false };
    }
    const parser = new DOMParser();
    const xml = parser.parseFromString(docXml, "application/xml");
    const paragraphs = Array.from(xml.getElementsByTagName("w:p"));
    const parts: string[] = [];
    for (const p of paragraphs) {
      const cleaned = getDocxParagraphText(p)
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line && !DECORATIVE_LINE_RE.test(line))
        .join("\n");
      if (cleaned) parts.push(cleaned);
    }
    const tablesCount = xml.getElementsByTagName("w:tbl").length;
    const text = parts.join("\n");
    const words = text.trim().split(/\s+/).filter(Boolean).length;
    const estPages = estimateDocxPageCount(docXml, words);
    return {
      text,
      pageCount: estPages,
      multiColumnSuspected: tablesCount > 0,
    };
  }

  throw new Error("Unsupported file format. Please upload a PDF or DOCX.");
}

function isDocxSectionBoundary(p: Element, allowHeadingMatch?: RegExp): boolean {
  const rawText = getDocxParagraphText(p);
  const candidate = cleanHeadingCandidate(rawText);
  if (!candidate || candidate.length > 80) return false;
  if (OTHER_SECTION_RE.test(candidate)) return true;

  const pStyle = p.getElementsByTagName("w:pStyle")[0]?.getAttribute("w:val") || "";
  if (/heading/i.test(pStyle) && !(allowHeadingMatch && allowHeadingMatch.test(candidate))) {
    return true;
  }

  const hasListPunctuation = /[,;|•:/]/.test(candidate);
  if (!hasListPunctuation && candidate.length < 40) {
    const runs = Array.from(p.getElementsByTagName("w:r")).filter(
      (r) => getDocxParagraphText(r).trim().length > 0
    );
    const isAllBold = runs.length > 0 && runs.every((r) => r.getElementsByTagName("w:b").length > 0);
    const isAllCaps = candidate === candidate.toUpperCase() && /[A-Z]/.test(candidate);
    if ((isAllBold || isAllCaps) && candidate.split(/\s+/).length <= 4) {
      return true;
    }
  }
  return false;
}

function replaceDocxParagraphText(xml: XMLDocument, para: Element, newText: string): void {
  const ns = para.namespaceURI || "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
  const runs = Array.from(para.getElementsByTagName("w:r"));
  const clonedRpr = runs[0]?.getElementsByTagName("w:rPr")[0]?.cloneNode(true) ?? null;

  for (const r of runs) {
    r.parentNode?.removeChild(r);
  }

  const newRun = xml.createElementNS(ns, "w:r");
  if (clonedRpr) newRun.appendChild(clonedRpr);
  const tEl = xml.createElementNS(ns, "w:t");
  tEl.setAttribute("xml:space", "preserve");
  tEl.textContent = newText;
  newRun.appendChild(tEl);
  para.appendChild(newRun);
}

export async function editDocxInPlace(
  fileBytes: Uint8Array,
  options: InPlaceEditOptions
): Promise<InPlaceEditResult> {
  const { skillsToAdd, bulletReplacements = [], summaryReplacement = null } = options;
  if (!skillsToAdd.length && !bulletReplacements.length && !summaryReplacement) {
    return {
      outBytes: fileBytes,
      wasChanged: false,
      before: "",
      after: "",
      addedCount: 0,
      bulletsApplied: 0,
      summaryApplied: false,
      skippedNames: [],
      reason: "No edits selected.",
    };
  }

  const zip = await JSZip.loadAsync(fileBytes);
  const docFile = zip.file("word/document.xml");
  if (!docFile) {
    return {
      outBytes: fileBytes,
      wasChanged: false,
      before: "",
      after: "",
      addedCount: 0,
      bulletsApplied: 0,
      summaryApplied: false,
      skippedNames: skillsToAdd,
      reason: "Invalid DOCX structure.",
    };
  }

  const xmlStr = await docFile.async("string");
  const parser = new DOMParser();
  const xml = parser.parseFromString(xmlStr, "application/xml");
  const paragraphs = Array.from(xml.getElementsByTagName("w:p"));

  let changed = false;
  let beforePreview = "";
  let afterPreview = "";
  let addedCount = 0;
  let bulletsApplied = 0;
  let summaryApplied = false;
  const skippedNames: string[] = [];

  // 1. Optional Summary replacement
  if (summaryReplacement && summaryReplacement.trim()) {
    let sumHeadingIdx = -1;
    let sumInlineIdx = -1;
    for (let i = 0; i < paragraphs.length; i++) {
      const candidate = cleanHeadingCandidate(getDocxParagraphText(paragraphs[i]));
      if (!candidate) continue;
      if (SUMMARY_HEADING_RE.test(candidate)) {
        sumHeadingIdx = i;
        break;
      }
      if (SUMMARY_INLINE_RE.test(candidate)) {
        sumInlineIdx = i;
        break;
      }
    }
    if (sumHeadingIdx !== -1) {
      const sumParas: Element[] = [];
      for (let j = sumHeadingIdx + 1; j < paragraphs.length; j++) {
        if (isDocxSectionBoundary(paragraphs[j], SUMMARY_HEADING_RE)) break;
        if (cleanHeadingCandidate(getDocxParagraphText(paragraphs[j]))) {
          sumParas.push(paragraphs[j]);
        }
      }
      if (sumParas.length > 0) {
        replaceDocxParagraphText(xml, sumParas[0], summaryReplacement.trim());
        for (let k = 1; k < sumParas.length; k++) {
          replaceDocxParagraphText(xml, sumParas[k], "");
        }
        summaryApplied = true;
        changed = true;
      }
    } else if (sumInlineIdx !== -1) {
      replaceDocxParagraphText(xml, paragraphs[sumInlineIdx], `Summary: ${summaryReplacement.trim()}`);
      summaryApplied = true;
      changed = true;
    }
  }

  // 2. Bullet replacements
  for (const br of bulletReplacements) {
    const targetNorm = normalizeForMatch(br.original);
    const targetCompact = stripAlnum(targetNorm);
    if (!targetCompact) continue;
    for (const para of paragraphs) {
      const rawText = getDocxParagraphText(para);
      const norm = normalizeForMatch(rawText);
      const compact = stripAlnum(norm);
      if (!compact) continue;
      if (
        norm === targetNorm ||
        compact === targetCompact ||
        (targetNorm.length >= 24 && norm.includes(targetNorm)) ||
        (targetCompact.length >= 24 && (compact.includes(targetCompact) || targetCompact.includes(compact)))
      ) {
        const leadingMarker = rawText.match(/^(\s*[•\-\*\u2022]\s*)/)?.[1] ?? "";
        replaceDocxParagraphText(xml, para, `${leadingMarker}${br.replacement.trim()}`);
        bulletsApplied++;
        changed = true;
        break;
      }
    }
  }

  // 3. Skills injection
  if (skillsToAdd.length > 0) {
    let headingIdx = -1;
    let inlineIdx = -1;
    for (let i = 0; i < paragraphs.length; i++) {
      const candidate = cleanHeadingCandidate(getDocxParagraphText(paragraphs[i]));
      if (!candidate) continue;
      if (SKILLS_HEADING_RE.test(candidate)) {
        headingIdx = i;
        break;
      }
      if (SKILLS_INLINE_RE.test(candidate)) {
        inlineIdx = i;
        break;
      }
    }

    const contentIndices: number[] = [];
    if (headingIdx !== -1) {
      for (let j = headingIdx + 1; j < paragraphs.length; j++) {
        if (isDocxSectionBoundary(paragraphs[j], SKILLS_HEADING_RE)) break;
        if (cleanHeadingCandidate(getDocxParagraphText(paragraphs[j]))) {
          contentIndices.push(j);
        }
      }
    } else if (inlineIdx !== -1) {
      contentIndices.push(inlineIdx);
    }

    if (contentIndices.length === 0) {
      skippedNames.push(...skillsToAdd);
    } else {
      const targetPara = paragraphs[contentIndices[contentIndices.length - 1]];
      const allSkillsText = contentIndices
        .map((idx) => getDocxParagraphText(paragraphs[idx]))
        .join("\n");
      const originalText = getDocxParagraphText(targetPara);
      const existingTokens = new Set(
        allSkillsText
          .split(/[,;|•\n:/]+/)
          .map((s) => s.toLowerCase().trim())
          .filter(Boolean)
      );

      const formattedNew: string[] = [];
      for (const raw of skillsToAdd) {
        const lower = raw.toLowerCase().trim();
        if (!existingTokens.has(lower)) {
          formattedNew.push(formatSkillDisplay(raw));
          existingTokens.add(lower);
        }
      }

      if (formattedNew.length > 0) {
        let separator = ", ";
        if (originalText.includes(";")) separator = "; ";
        else if (originalText.includes(" | ")) separator = " | ";

        const addition = separator + formattedNew.join(separator);
        const ns =
          targetPara.namespaceURI || "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
        const runs = Array.from(targetPara.getElementsByTagName("w:r"));
        const newRun = xml.createElementNS(ns, "w:r");

        if (runs.length > 0) {
          const lastRpr = runs[runs.length - 1].getElementsByTagName("w:rPr")[0];
          if (lastRpr) newRun.appendChild(lastRpr.cloneNode(true));
        }

        const tEl = xml.createElementNS(ns, "w:t");
        tEl.setAttribute("xml:space", "preserve");
        tEl.textContent = addition;
        newRun.appendChild(tEl);
        targetPara.appendChild(newRun);

        beforePreview = originalText.trim();
        afterPreview = (originalText + addition).trim();
        addedCount = formattedNew.length;
        changed = true;
      } else {
        beforePreview = originalText.trim();
        afterPreview = originalText.trim();
      }
    }
  }

  if (!changed) {
    return {
      outBytes: fileBytes,
      wasChanged: false,
      before: beforePreview,
      after: afterPreview,
      addedCount: 0,
      bulletsApplied: 0,
      summaryApplied: false,
      skippedNames,
      reason: skippedNames.length
        ? "Could not locate a Skills section in DOCX."
        : "Selected items are already up to date.",
    };
  }

  const serializer = new XMLSerializer();
  zip.file("word/document.xml", serializer.serializeToString(xml));
  const outBytes = await zip.generateAsync({ type: "uint8array" });

  return {
    outBytes,
    wasChanged: true,
    before: beforePreview,
    after: afterPreview,
    addedCount,
    bulletsApplied,
    summaryApplied,
    skippedNames,
    reason: "",
  };
}

export async function editDocxSkillsInPlace(
  fileBytes: Uint8Array,
  skillsToAdd: string[]
): Promise<InPlaceEditResult> {
  return editDocxInPlace(fileBytes, { skillsToAdd });
}

function sanitizeForPdfFont(
  text: string,
  font: { encodeText: (t: string) => unknown }
): string {
  const mapped = text
    .replace(/[▪●◦◆❖➤➢►▸]/g, "•")
    .replace(/[─━═]+/g, "-")
    .replace(/[✓✔]/g, "+")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2010-\u2015]/g, "-");

  let safe = "";
  for (const ch of mapped) {
    try {
      font.encodeText(ch);
      safe += ch;
    } catch {
      safe += " ";
    }
  }
  return safe.replace(/\s+/g, " ").trim();
}

function wrapLines(
  text: string,
  font: { widthOfTextAtSize: (t: string, s: number) => number },
  size: number,
  maxWidth: number
): string[] {
  const words = text.split(/\s+/);
  const out: string[] = [];
  let current = "";
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (font.widthOfTextAtSize(candidate, size) <= maxWidth) {
      current = candidate;
    } else {
      if (current) out.push(current);
      current = word;
    }
  }
  if (current) out.push(current);
  return out;
}

interface PlannedPdfEdit {
  kind: "summary" | "bullet" | "skills";
  pageIndex: number;
  targetLines: PdfLine[];
  prevLineAbove: PdfLine | null;
  nextLineBelow: PdfLine | null;
  newText: string;
  multiColumn: boolean;
}

async function applyPlannedPdfEdits(
  fileBytes: Uint8Array,
  edits: PlannedPdfEdit[],
  allLines: PdfLine[],
  pageSizes: Array<{ width: number; height: number }>
): Promise<Uint8Array> {
  if (edits.length === 0) return fileBytes;

  const srcDoc = await PDFDocument.load(fileBytes, { ignoreEncryption: true });
  const outDoc = await PDFDocument.create();
  const sansFont = await outDoc.embedFont(StandardFonts.Helvetica);
  const serifFont = await outDoc.embedFont(StandardFonts.TimesRoman);

  // Group edits by page
  const editsByPage = new Map<number, PlannedPdfEdit[]>();
  for (const e of edits) {
    const arr = editsByPage.get(e.pageIndex) ?? [];
    arr.push(e);
    editsByPage.set(e.pageIndex, arr);
  }

  const pageCount = srcDoc.getPageCount();
  for (let p = 0; p < pageCount; p++) {
    const pageEdits = editsByPage.get(p);
    if (!pageEdits || pageEdits.length === 0) {
      const [copied] = await outDoc.copyPages(srcDoc, [p]);
      outDoc.addPage(copied);
      continue;
    }

    const srcPage = srcDoc.getPage(p);
    const cropBox = srcPage.getCropBox();
    const pw = cropBox.width || pageSizes[p]?.width || 612;
    const ph = cropBox.height || pageSizes[p]?.height || 792;
    const cx = cropBox.x || 0;
    const cy = cropBox.y || 0;
    const pageLines = allLines.filter((l) => l.pageIndex === p);

    // Compute geometry and required shift for each edit, sorted top-to-bottom (highest Y first)
    const pageIsSerif = pageLines.filter((l) => l.isSerif).length > pageLines.length * 0.4;
    const font = pageIsSerif ? serifFont : sansFont;

    const computed = pageEdits
      .map((ed) => {
        const boxX0 = Math.max(18, Math.min(...ed.targetLines.map((l) => l.x0)));
        const defaultRight = ed.multiColumn ? Math.min(pw - 24, boxX0 + 260) : pw - 28;
        const boxX1 = Math.max(...ed.targetLines.map((l) => l.x1), defaultRight);
        const maxWidth = Math.max(140, Math.min(pw - boxX0 - 20, boxX1 - boxX0));
        const firstBaselineY = Math.max(...ed.targetLines.map((l) => l.y));
        const topY = Math.max(...ed.targetLines.map((l) => l.y + l.height * 0.9));
        const minLineY = Math.min(...ed.targetLines.map((l) => l.y));
        const targetBottom = Math.min(...ed.targetLines.map((l) => l.y - l.height * 0.25));
        const nextTopY = ed.nextLineBelow
          ? ed.nextLineBelow.y + ed.nextLineBelow.height * 0.95 + 2.5
          : null;
        const bottomLimit = nextTopY !== null ? nextTopY + 5 : 24;
        const availableHeight = Math.max(12, topY - bottomLimit);

        const safeText = sanitizeForPdfFont(ed.newText, font);
        // Keep font size consistent with original resume (never squish to tiny 7.5pt!)
        let fontSize = Math.min(10.5, Math.max(9.0, ed.targetLines[0].height));
        let wrapped = wrapLines(safeText, font, fontSize, maxWidth);
        if (wrapped.length * (fontSize * 1.24) > availableHeight && fontSize > 9.0) {
          fontSize = Math.max(9.0, fontSize - 0.5);
          wrapped = wrapLines(safeText, font, fontSize, maxWidth);
        }

        const lineHeight = fontSize * 1.24;
        const neededHeight = wrapped.length * lineHeight + 4;
        const shiftAmount = Math.max(0, neededHeight - availableHeight);

        // Keep headings + bottom border lines intact above and headings/lines below completely untouched
        const prevSafeBottom = ed.prevLineAbove
          ? ed.prevLineAbove.y - Math.max(4.5, ed.prevLineAbove.height * 0.45)
          : ph - 2;
        const aboveClipY = ed.prevLineAbove
          ? prevSafeBottom >= topY
            ? Math.min(ph - 2, prevSafeBottom, Math.max(topY + 1, (topY + prevSafeBottom) / 2))
            : Math.min(ph - 2, (topY + prevSafeBottom) / 2)
          : Math.min(ph - 2, topY + 2);
        const nextSafeTop = ed.nextLineBelow
          ? ed.nextLineBelow.y + ed.nextLineBelow.height * 0.95 + 1.5
          : 16;
        const clearBottomY = ed.nextLineBelow
          ? Math.max(nextSafeTop, Math.min(targetBottom - 1, (targetBottom + nextSafeTop) / 2))
          : Math.max(16, targetBottom - 4);

        return {
          ...ed,
          boxX0,
          maxWidth,
          firstBaselineY,
          topY,
          minLineY,
          aboveClipY,
          splitY: Math.max(16, Math.min(ph - 20, clearBottomY)),
          fontSize,
          lineHeight,
          wrapped,
          neededHeight,
          shiftAmount,
        };
      })
      .sort((a, b) => b.topY - a.topY);

    // Compute exact minimum Y reached by either drawn lines or shifted tail content so nothing clips below 0
    const totalShift = computed.reduce((sum, c) => sum + c.shiftAmount, 0);
    const lowestContentY = pageLines.length ? Math.min(...pageLines.map((l) => l.y)) : 40;
    let simShift = 0;
    let minResultingY = lowestContentY - totalShift;
    for (const c of computed) {
      const blockBottomY =
        c.firstBaselineY - simShift - Math.max(0, c.wrapped.length - 1) * c.lineHeight;
      if (blockBottomY < minResultingY) minResultingY = blockBottomY;
      simShift += c.shiftAmount;
    }
    const extraPageHeight = minResultingY < 24 ? Math.ceil(24 - minResultingY) : 0;

    const outPage = outDoc.addPage([pw, ph + extraPageHeight]);
    const hasShift = totalShift > 0;
    const anyMultiCol = computed.some((c) => c.multiColumn);

    if (!hasShift) {
      // Single page embed — zero page duplication! Cover each replaced region with white and redraw.
      const fullSlice = await outDoc.embedPage(srcPage, {
        left: cx,
        bottom: cy,
        right: cx + pw,
        top: cy + ph,
      });
      outPage.drawPage(fullSlice, { x: 0, y: extraPageHeight });

      for (const c of computed) {
        const rectX = Math.max(0, c.boxX0 - 14);
        const rectW = Math.min(pw - rectX, c.multiColumn ? c.maxWidth + 28 : pw - rectX - 16);
        const rectBottom = Math.min(c.splitY, c.topY - c.neededHeight);
        const rectTop = Math.min(c.aboveClipY, c.topY + 2);
        outPage.drawRectangle({
          x: rectX,
          y: Math.max(0, rectBottom + extraPageHeight),
          width: rectW,
          height: Math.max(8, rectTop - rectBottom),
          color: rgb(1, 1, 1),
        });
        let cursorY = c.firstBaselineY + extraPageHeight;
        for (const line of c.wrapped) {
          outPage.drawText(line, {
            x: c.boxX0,
            y: cursorY,
            size: c.fontSize,
            font,
            color: rgb(0.12, 0.12, 0.14),
          });
          cursorY -= c.lineHeight;
        }
      }
    } else if (!anyMultiCol) {
      // Single-column disjoint band slicing (even when totalShift === 0) so replaced original text is never included behind/under new text
      let prevSrcTop = ph;
      let cumulativeShift = 0;

      for (const c of computed) {
        const bandBottom = Math.min(prevSrcTop, c.aboveClipY);
        const hasVisibleStaticInBand = pageLines.some(
          (l) => l.y + l.height >= bandBottom - 1 && l.y <= prevSrcTop + 1
        );
        if (prevSrcTop - bandBottom > 1 && hasVisibleStaticInBand) {
          const band = await outDoc.embedPage(srcPage, {
            left: cx,
            bottom: cy + bandBottom,
            right: cx + pw,
            top: cy + prevSrcTop,
          });
          outPage.drawPage(band, { x: 0, y: bandBottom + extraPageHeight - cumulativeShift });
        }

        // Draw replacement text starting at c.firstBaselineY shifted by cumulativeShift
        let cursorY = c.firstBaselineY + extraPageHeight - cumulativeShift;
        for (const line of c.wrapped) {
          outPage.drawText(line, {
            x: c.boxX0,
            y: cursorY,
            size: c.fontSize,
            font,
            color: rgb(0.12, 0.12, 0.14),
          });
          cursorY -= c.lineHeight;
        }

        cumulativeShift += c.shiftAmount;
        prevSrcTop = Math.min(bandBottom, c.splitY);
      }

      // Draw remaining bottom band below the last edit
      if (prevSrcTop > 1) {
        const tailBand = await outDoc.embedPage(srcPage, {
          left: cx,
          bottom: cy,
          right: cx + pw,
          top: cy + prevSrcTop,
        });
        outPage.drawPage(tailBand, { x: 0, y: extraPageHeight - cumulativeShift });
      }
    } else {
      // Multi-column fallback: embed single full page, white-out each replaced column box, draw wrapped text
      const fullSlice = await outDoc.embedPage(srcPage, {
        left: cx,
        bottom: cy,
        right: cx + pw,
        top: cy + ph,
      });
      outPage.drawPage(fullSlice, { x: 0, y: extraPageHeight });
      for (const c of computed) {
        const rectX = Math.max(0, c.boxX0 - 12);
        const rectW = Math.min(pw - rectX, c.maxWidth + 28);
        const rectBottom = Math.min(c.splitY, c.topY - c.neededHeight);
        outPage.drawRectangle({
          x: rectX,
          y: Math.max(0, rectBottom - 2 + extraPageHeight),
          width: rectW,
          height: c.topY - rectBottom + 8,
          color: rgb(1, 1, 1),
        });
        let cursorY = c.firstBaselineY + extraPageHeight;
        for (const line of c.wrapped) {
          outPage.drawText(line, {
            x: c.boxX0,
            y: cursorY,
            size: c.fontSize,
            font,
            color: rgb(0.12, 0.12, 0.14),
          });
          cursorY -= c.lineHeight;
        }
      }
    }
  }

  return await outDoc.save();
}

function stripAlnum(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function wordOverlapRatio(a: string, b: string): number {
  const wordsA = new Set(a.toLowerCase().replace(/[^a-z0-9\s]+/g, " ").split(/\s+/).filter((w) => w.length >= 3));
  const wordsB = new Set(b.toLowerCase().replace(/[^a-z0-9\s]+/g, " ").split(/\s+/).filter((w) => w.length >= 3));
  if (wordsA.size === 0 || wordsB.size === 0) return 0;
  let shared = 0;
  for (const w of wordsA) if (wordsB.has(w)) shared++;
  return shared / Math.min(wordsA.size, wordsB.size);
}

function findMatchingPdfBulletLines(lines: PdfLine[], originalBullet: string): PdfLine[] {
  const normTarget = normalizeForMatch(originalBullet);
  const compactTarget = stripAlnum(normTarget);
  if (compactTarget.length < 12) return [];

  for (let i = 0; i < lines.length; i++) {
    const startLine = lines[i];
    const normStart = normalizeForMatch(startLine.text);
    const compactStart = stripAlnum(normStart);
    if (!compactStart) continue;

    // Single-line exact/substring match
    if (
      compactStart === compactTarget ||
      (compactTarget.length >= 20 && compactStart.includes(compactTarget))
    ) {
      return [startLine];
    }

    // Multi-line or split-segment wrapped bullet starting on line i
    if (
      (compactTarget.startsWith(compactStart) && compactStart.length >= 8) ||
      (compactStart.length >= 20 && compactTarget.startsWith(compactStart.slice(0, 20)))
    ) {
      const collected: PdfLine[] = [startLine];
      let combinedCompact = compactStart;
      let prevY = startLine.y;
      for (let j = i + 1; j < Math.min(lines.length, i + 10); j++) {
        const nextLine = lines[j];
        if (nextLine.pageIndex !== startLine.pageIndex) break;
        const sameVisualRow = Math.abs(nextLine.y - prevY) <= 3.5;
        if (!sameVisualRow && Math.abs(nextLine.x0 - startLine.x0) > 65) break;
        if (prevY - nextLine.y > 26) break;
        if (!sameVisualRow && /^[•\*\u2022\u25CF\u25AA▪]/.test(nextLine.text.trim())) break;
        const nextClean = cleanHeadingCandidate(nextLine.text);
        if (!sameVisualRow && (!nextClean || OTHER_SECTION_RE.test(nextClean))) break;
        combinedCompact += stripAlnum(normalizeForMatch(nextLine.text));
        collected.push(nextLine);
        prevY = nextLine.y;
        if (
          combinedCompact.includes(compactTarget) ||
          compactTarget.includes(combinedCompact) && compactTarget.length - combinedCompact.length <= 8
        ) {
          return collected;
        }
      }
      if (wordOverlapRatio(collected.map((l) => l.text).join(" "), normTarget) >= 0.8) {
        return collected;
      }
    }
  }
  return [];
}

export async function editPdfInPlace(
  fileBytes: Uint8Array,
  options: InPlaceEditOptions
): Promise<InPlaceEditResult> {
  const { skillsToAdd, bulletReplacements = [], summaryReplacement = null } = options;
  if (!skillsToAdd.length && !bulletReplacements.length && !summaryReplacement) {
    return {
      outBytes: fileBytes,
      wasChanged: false,
      before: "",
      after: "",
      addedCount: 0,
      bulletsApplied: 0,
      summaryApplied: false,
      skippedNames: [],
      reason: "No edits selected.",
    };
  }

  // Read original PDF coordinates ONCE so nothing is ever matched on nested/duplicated slices
  const { lines, pageSizes, multiColumnSuspected } = await readPdfLines(fileBytes);
  const plannedEdits: PlannedPdfEdit[] = [];

  let beforePreview = "";
  let afterPreview = "";
  let addedCount = 0;
  let bulletsApplied = 0;
  let summaryApplied = false;
  const skippedNames: string[] = [];

  // 1. Plan Summary replacement
  if (summaryReplacement && summaryReplacement.trim()) {
    const sumHeading = lines.find((l) => {
      const clean = cleanHeadingCandidate(l.text);
      return SUMMARY_HEADING_RE.test(clean) || SUMMARY_INLINE_RE.test(clean);
    });
    if (sumHeading) {
      const isInlineSum = SUMMARY_INLINE_RE.test(cleanHeadingCandidate(sumHeading.text));
      const pageWidth = pageSizes[sumHeading.pageIndex]?.width || 612;
      const collectBelowSummary = (respectColumn: boolean) => {
        const below = lines
          .filter((l) => {
            if (l.pageIndex !== sumHeading.pageIndex || l.y >= sumHeading.y - 2) return false;
            if (!respectColumn) return true;
            return Math.abs(l.x0 - sumHeading.x0) < pageWidth * 0.28;
          })
          .sort((a, b) => b.y - a.y);

        const collected: PdfLine[] = isInlineSum ? [sumHeading] : [];
        let nextSec: PdfLine | null = null;
        for (const l of below) {
          const clean = cleanHeadingCandidate(l.text);
          if (!clean) continue;
          if (
            OTHER_SECTION_RE.test(clean) ||
            SKILLS_HEADING_RE.test(clean) ||
            (clean === clean.toUpperCase() &&
              /[A-Z]/.test(clean) &&
              !/[,;|•]/.test(clean) &&
              clean.split(/\s+/).length <= 4)
          ) {
            nextSec = l;
            break;
          }
          if (!isInlineSum || collected.length < 6) {
            collected.push(l);
          }
          if (collected.length > 9) break;
        }
        return { collected, nextSec };
      };

      let { collected: sumLines, nextSec } = collectBelowSummary(multiColumnSuspected);
      if (sumLines.length === 0 && multiColumnSuspected) {
        // Centered summary heading above full-width body
        ({ collected: sumLines, nextSec } = collectBelowSummary(false));
      }

      if (sumLines.length > 0) {
        plannedEdits.push({
          kind: "summary",
          pageIndex: sumHeading.pageIndex,
          targetLines: sumLines,
          prevLineAbove: isInlineSum ? null : sumHeading,
          nextLineBelow: nextSec,
          newText: summaryReplacement.trim(),
          multiColumn: multiColumnSuspected && Math.abs(sumLines[0].x0 - sumHeading.x0) < pageWidth * 0.28,
        });
        summaryApplied = true;
      }
    }
  }

  // 2. Plan Bullet replacements
  for (const br of bulletReplacements) {
    const matchedLines = findMatchingPdfBulletLines(lines, br.original);
    if (matchedLines.length === 0) continue;

    const pIdx = matchedLines[0].pageIndex;
    const minY = Math.min(...matchedLines.map((l) => l.y));
    const topLineY = Math.max(...matchedLines.map((l) => l.y));
    const refX0 = matchedLines[0].x0;
    const pageWidth = pageSizes[pIdx]?.width || 612;
    const pageLines = lines.filter((l) => l.pageIndex === pIdx);
    const prevLineAbove =
      pageLines
        .filter((l) => l.y > topLineY + 2 && (!multiColumnSuspected || Math.abs(l.x0 - refX0) < pageWidth * 0.35))
        .sort((a, b) => a.y - b.y)[0] ?? null;
    const nextLineBelow =
      pageLines
        .filter((l) => l.y < minY - 3 && (!multiColumnSuspected || Math.abs(l.x0 - refX0) < pageWidth * 0.35))
        .sort((a, b) => b.y - a.y)[0] ?? null;

    const leadingBullet = /^[•\-\*\u2022]/.test(matchedLines[0].text.trim()) ? "• " : "";
    plannedEdits.push({
      kind: "bullet",
      pageIndex: pIdx,
      targetLines: matchedLines,
      prevLineAbove,
      nextLineBelow,
      newText: `${leadingBullet}${br.replacement.trim()}`,
      multiColumn: multiColumnSuspected,
    });
    bulletsApplied++;
  }

  // 3. Plan Skills replacement
  if (skillsToAdd.length > 0) {
    let headingLine: PdfLine | null = null;
    let isInline = false;

    for (const line of lines) {
      const candidate = cleanHeadingCandidate(line.text);
      if (!candidate) continue;
      if (SKILLS_HEADING_RE.test(candidate)) {
        headingLine = line;
        break;
      }
      if (SKILLS_INLINE_RE.test(candidate)) {
        headingLine = line;
        isInline = true;
        break;
      }
    }

    if (!headingLine) {
      skippedNames.push(...skillsToAdd);
    } else {
      const pageWidth = pageSizes[headingLine.pageIndex]?.width || 612;
      const collectSkills = (respectColumn: boolean) => {
        const sameColumn = (l: PdfLine) => {
          if (l.pageIndex !== headingLine!.pageIndex) return false;
          if (!respectColumn) return true;
          const overlap = Math.min(l.x1, headingLine!.x1 + 160) - Math.max(l.x0, headingLine!.x0 - 20);
          return overlap > 0 || Math.abs(l.x0 - headingLine!.x0) < pageWidth * 0.28;
        };

        const columnLinesBelow = lines
          .filter((l) => sameColumn(l) && l.y < headingLine!.y - 2)
          .sort((a, b) => b.y - a.y);

        const found: PdfLine[] = [];
        let nextSec: PdfLine | null = null;

        if (isInline) {
          found.push(headingLine!);
          nextSec =
            columnLinesBelow.find((l) => OTHER_SECTION_RE.test(cleanHeadingCandidate(l.text))) ?? null;
        } else {
          for (const l of columnLinesBelow) {
            const clean = cleanHeadingCandidate(l.text);
            if (!clean) continue;
            const isStandaloneAllCapsHeading =
              clean === clean.toUpperCase() &&
              /[A-Z]/.test(clean) &&
              !/[,;|•:]/.test(clean) &&
              clean.split(/\s+/).length <= 4;
            if (OTHER_SECTION_RE.test(clean) || isStandaloneAllCapsHeading) {
              nextSec = l;
              break;
            }
            found.push(l);
            if (found.length > 10) break;
          }
        }
        return { found, nextSec };
      };

      let { found: skillLines, nextSec: nextSectionLine } = collectSkills(multiColumnSuspected);
      if (skillLines.length === 0 && multiColumnSuspected) {
        ({ found: skillLines, nextSec: nextSectionLine } = collectSkills(false));
      }

      if (skillLines.length === 0) {
        skippedNames.push(...skillsToAdd);
      } else {
        const originalText = skillLines.map((l) => l.text).join(" ");
        const existingTokens = new Set(
          originalText
            .split(/[,;|•\n:/]+/)
            .map((s) => s.toLowerCase().trim())
            .filter(Boolean)
        );

        const formattedNew: string[] = [];
        for (const raw of skillsToAdd) {
          const lower = raw.toLowerCase().trim();
          if (!existingTokens.has(lower)) {
            formattedNew.push(formatSkillDisplay(raw));
            existingTokens.add(lower);
          }
        }

        if (formattedNew.length > 0) {
          let separator = ", ";
          if (originalText.includes(";")) separator = "; ";
          else if (originalText.includes(" | ")) separator = " | ";

          const updatedText = originalText + separator + formattedNew.join(separator);
          plannedEdits.push({
            kind: "skills",
            pageIndex: headingLine.pageIndex,
            targetLines: skillLines,
            prevLineAbove: isInline ? null : headingLine,
            nextLineBelow: nextSectionLine,
            newText: updatedText,
            multiColumn: multiColumnSuspected,
          });
          beforePreview = originalText;
          afterPreview = updatedText;
          addedCount = formattedNew.length;
        } else {
          beforePreview = originalText;
          afterPreview = originalText;
        }
      }
    }
  }

  if (plannedEdits.length === 0) {
    return {
      outBytes: fileBytes,
      wasChanged: false,
      before: beforePreview,
      after: afterPreview,
      addedCount: 0,
      bulletsApplied: 0,
      summaryApplied: false,
      skippedNames,
      reason: skippedNames.length
        ? "Could not locate an editable Skills section in PDF."
        : "Selected items are already listed.",
    };
  }

  const outBytes = await applyPlannedPdfEdits(fileBytes, plannedEdits, lines, pageSizes);
  return {
    outBytes,
    wasChanged: true,
    before: beforePreview,
    after: afterPreview,
    addedCount,
    bulletsApplied,
    summaryApplied,
    skippedNames,
    reason: "",
  };
}

export async function editPdfSkillsInPlace(
  fileBytes: Uint8Array,
  skillsToAdd: string[]
): Promise<InPlaceEditResult> {
  return editPdfInPlace(fileBytes, { skillsToAdd });
}

interface CleanTemplateData {
  name: string;
  contactLine: string;
  summary: string;
  skillsLine: string;
  experienceLines: string[];
  projectsLines: string[];
  educationLines: string[];
  certificationsLines: string[];
  achievementsLines: string[];
  extraLines: string[];
}

function extractHeaderAndContactDetails(
  resumeText: string,
  headerLines: string[]
): { name: string; contactLine: string; consumedLines: Set<number> } {
  const emailRe = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
  const urlRe =
    /(?:https?:\/\/)?(?:www\.)?(?:linkedin\.com\/[^\s|,;)>]+|github\.com\/[^\s|,;)>]+|gitlab\.com\/[^\s|,;)>]+|kaggle\.com\/[^\s|,;)>]+|leetcode\.com\/[^\s|,;)>]+|huggingface\.co\/[^\s|,;)>]+|portfolio[^\s|,;)>]*)|https?:\/\/[^\s|,;)>]+/gi;
  const phoneRe = /(?:(?:\+|00)\d{1,3}[\s.-]?)?(?:\(?\d{2,5}\)?[\s.-]?){2,4}\d{3,5}/g;

  const isDateLike = (raw: string) =>
    /^(?:19|20)\d{2}\s*[-–—/]\s*(?:(?:19|20)\d{2}|present|current)$/i.test(raw.trim());

  const cleanUrl = (u: string) => u.replace(/^https?:\/\/(www\.)?/i, "").replace(/[),.;/]+$/, "");
  const topBlock = headerLines.slice(0, 10).join("\n");

  const emails: string[] = [];
  const pushEmail = (val: string) => {
    const clean = val.trim();
    if (clean && !emails.some((e) => e.toLowerCase() === clean.toLowerCase())) emails.push(clean);
  };
  for (const m of topBlock.match(emailRe) || []) pushEmail(m);
  for (const m of resumeText.match(emailRe) || []) pushEmail(m);

  const urls: string[] = [];
  const pushUrl = (val: string) => {
    const norm = cleanUrl(val);
    if (
      norm &&
      norm.includes(".") &&
      !emails.some((e) => e.toLowerCase().includes(norm.toLowerCase())) &&
      !urls.some((u) => u.toLowerCase() === norm.toLowerCase())
    ) {
      urls.push(norm);
    }
  };
  for (const m of topBlock.match(urlRe) || []) pushUrl(m);
  for (const m of resumeText.match(urlRe) || []) {
    if (/linkedin\.com|github\.com|gitlab\.com|kaggle\.com|leetcode\.com|huggingface\.co/i.test(m)) {
      pushUrl(m);
    }
  }

  const phones: string[] = [];
  const pushPhone = (val: string) => {
    const trimmed = val.trim();
    const digits = trimmed.replace(/\D/g, "");
    if (
      digits.length >= 8 &&
      digits.length <= 15 &&
      !isDateLike(trimmed) &&
      !phones.some((p) => p.replace(/\D/g, "") === digits)
    ) {
      phones.push(trimmed);
    }
  };
  for (const m of topBlock.match(phoneRe) || []) pushPhone(m);
  if (!phones.length) {
    for (const m of resumeText.slice(0, 900).match(phoneRe) || []) pushPhone(m);
  }

  let name = "";
  let nameIdx = -1;
  for (let i = 0; i < Math.min(headerLines.length, 6); i++) {
    const candidate = headerLines[i]
      .replace(emailRe, "")
      .replace(urlRe, "")
      .replace(phoneRe, "")
      .replace(/^[•\-\s|/:]+|[•\-\s|/:]+$/g, "")
      .trim();
    if (
      candidate &&
      !/^(contact|contact\s+details|personal\s+details|resume|curriculum\s+vitae|cv)$/i.test(candidate)
    ) {
      name = candidate;
      nameIdx = i;
      break;
    }
  }
  if (!name) name = headerLines[0] || "Candidate Name";

  const consumedLines = new Set<number>();
  if (nameIdx >= 0) consumedLines.add(nameIdx);

  const metaBits: string[] = [];
  const hasLinkedInUrl = urls.some((u) => /linkedin\.com/i.test(u));
  const hasGitHubUrl = urls.some((u) => /github\.com/i.test(u));

  for (let i = 0; i < Math.min(headerLines.length, 8); i++) {
    if (i === nameIdx) continue;
    const raw = headerLines[i];
    if (/^[•\-\*\u2022]/.test(raw)) break;
    const segments = raw
      .split(/\s*[|•·]\s*|\s{3,}/)
      .map((s) => s.trim())
      .filter(Boolean);
    let hadContactOrHeaderBit = false;
    for (const seg of segments) {
      if (emailRe.test(seg) || urlRe.test(seg) || phoneRe.test(seg)) {
        emailRe.lastIndex = 0;
        urlRe.lastIndex = 0;
        phoneRe.lastIndex = 0;
        hadContactOrHeaderBit = true;
        continue;
      }
      emailRe.lastIndex = 0;
      urlRe.lastIndex = 0;
      phoneRe.lastIndex = 0;
      if (/^linkedin$/i.test(seg) && hasLinkedInUrl) {
        hadContactOrHeaderBit = true;
        continue;
      }
      if (/^github$/i.test(seg) && hasGitHubUrl) {
        hadContactOrHeaderBit = true;
        continue;
      }
      if (
        seg.length <= 55 &&
        metaBits.length < 2 &&
        !/^(contact|contact\s+details|personal\s+details)$/i.test(seg) &&
        !metaBits.some((b) => b.toLowerCase() === seg.toLowerCase())
      ) {
        metaBits.push(seg);
        hadContactOrHeaderBit = true;
      }
    }
    if (hadContactOrHeaderBit) consumedLines.add(i);
  }

  const primaryRow = [...emails.slice(0, 2), ...phones.slice(0, 2), ...metaBits].filter(Boolean);
  const linksRow = urls.slice(0, 4);
  const linesOut: string[] = [];
  if (primaryRow.length && linksRow.length) {
    const singleLine = [...primaryRow, ...linksRow].join(" | ");
    if (singleLine.length <= 86) {
      linesOut.push(singleLine);
    } else {
      linesOut.push(primaryRow.join(" | "));
      linesOut.push(linksRow.join(" | "));
    }
  } else if (primaryRow.length) {
    linesOut.push(primaryRow.join(" | "));
  } else if (linksRow.length) {
    linesOut.push(linksRow.join(" | "));
  }

  return { name, contactLine: linesOut.join("\n"), consumedLines };
}

function buildCleanTemplateData(
  resumeText: string,
  options: InPlaceEditOptions
): CleanTemplateData {
  const parsed = parseResumeText(resumeText);
  const headerLines = parsed.sections.other
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const { name, contactLine, consumedLines } = extractHeaderAndContactDetails(resumeText, headerLines);

  const applyBulletSwaps = (sectionText: string): string[] => {
    if (!sectionText.trim()) return [];
    const rawLines = sectionText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const merged: string[] = [];
    for (const line of rawLines) {
      const startsBullet = /^[•\-\*\u2022\u25CF\u25AA▪]\s*/.test(line);
      if (startsBullet) {
        merged.push(line);
      } else if (
        merged.length > 0 &&
        /^[•\-\*\u2022\u25CF\u25AA▪]/.test(merged[merged.length - 1]) &&
        !/[.!?]$/.test(merged[merged.length - 1]) &&
        !(line.length < 110 && /\b((?:19|20)\d{2}|present|current)\b/i.test(line))
      ) {
        merged[merged.length - 1] = `${merged[merged.length - 1]} ${line}`;
      } else {
        merged.push(line);
      }
    }
    return merged.map((line) => {
      const norm = normalizeForMatch(line);
      const compact = stripAlnum(norm);
      const match = (options.bulletReplacements || []).find((b) => {
        const bn = normalizeForMatch(b.original);
        const bc = stripAlnum(bn);
        return (
          bn === norm ||
          (bc.length >= 12 &&
            (bc === compact ||
              compact.includes(bc) ||
              (bc.includes(compact) && compact.length >= 24) ||
              wordOverlapRatio(bn, norm) >= 0.85))
        );
      });
      return match ? `• ${match.replacement.trim()}` : line;
    });
  };

  const existingSkillsRaw = parsed.sections.skills
    ? parsed.sections.skills
        .split(/[,;|•\n]+/)
        .map((s) => s.trim())
        .filter(Boolean)
    : parsed.skills_full.map(formatSkillDisplay);

  const seenSkill = new Set(existingSkillsRaw.map((s) => s.toLowerCase()));
  const combinedSkills = [...existingSkillsRaw];
  for (const s of options.skillsToAdd) {
    if (!seenSkill.has(s.toLowerCase().trim())) {
      combinedSkills.push(formatSkillDisplay(s));
      seenSkill.add(s.toLowerCase().trim());
    }
  }

  const expLines = applyBulletSwaps(parsed.sections.experience);
  const projLines = applyBulletSwaps(parsed.sections.projects);
  const swappedAnyBullet = (options.bulletReplacements || []).some((b) => {
    const bc = stripAlnum(normalizeForMatch(b.replacement));
    return [...expLines, ...projLines].some((l) => stripAlnum(normalizeForMatch(l)) === bc);
  });
  const fallbackOtherBullets =
    !expLines.length && !projLines.length && options.bulletReplacements?.length
      ? applyBulletSwaps(parsed.sections.other).filter((l) => /^[•\-\*\u2022]/.test(l))
      : !swappedAnyBullet && options.bulletReplacements?.length
      ? options.bulletReplacements.map((b) => `• ${b.replacement.trim()}`)
      : [];

  const fallbackSet = new Set(fallbackOtherBullets.map((l) => stripAlnum(normalizeForMatch(l))));
  const contactSnippetRe = /^(\+?\d[\d\s\-().]{6,}|[^\s@]+@[^\s@]+\.[^\s@]+|https?:\/\/\S+|(?:www\.|linkedin\.com|github\.com)\S*)$/i;
  const extraLines = headerLines
    .filter(
      (l, idx) =>
        !consumedLines.has(idx) &&
        !contactSnippetRe.test(l) &&
        !fallbackSet.has(stripAlnum(normalizeForMatch(l)))
    );

  return {
    name,
    contactLine,
    summary: options.summaryReplacement?.trim() || parsed.sections.summary,
    skillsLine: combinedSkills.join(", "),
    experienceLines: expLines.length ? expLines : fallbackOtherBullets,
    projectsLines: projLines,
    educationLines: parsed.sections.education.split(/\r?\n/).map((l) => l.trim()).filter(Boolean),
    certificationsLines: parsed.sections.certifications
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean),
    achievementsLines: parsed.sections.achievements
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean),
    extraLines,
  };
}

export async function buildCleanAtsResumeDocx(
  resumeText: string,
  options: InPlaceEditOptions
): Promise<Uint8Array> {
  const baseData = buildCleanTemplateData(resumeText, options);
  const wordCount = resumeText.trim().split(/\s+/).filter(Boolean).length;
  const data =
    options.targetPages === 1
      ? condenseTemplateDataForOnePage(baseData, wordCount > 800 ? 3 : wordCount > 520 ? 2 : 1)
      : baseData;
  const children: Paragraph[] = [
    new Paragraph({
      children: [new TextRun({ text: data.name, bold: true, size: 32 })],
      spacing: { after: 60 },
    }),
  ];
  if (data.contactLine) {
    const contactLines = data.contactLine.split("\n").map((l) => l.trim()).filter(Boolean);
    contactLines.forEach((cLine, idx) => {
      children.push(
        new Paragraph({
          children: [new TextRun({ text: cLine, size: 20, color: "555555" })],
          spacing: { after: idx === contactLines.length - 1 ? 200 : 40 },
        })
      );
    });
  }

  const addSection = (title: string, lines: string[]) => {
    if (!lines.length) return;
    children.push(
      new Paragraph({
        text: title,
        heading: HeadingLevel.HEADING_2,
        spacing: { before: 180, after: 80 },
      })
    );
    for (const line of lines) {
      children.push(
        new Paragraph({
          children: [new TextRun({ text: line, size: 21 })],
          spacing: { after: 80 },
        })
      );
    }
  };

  if (data.summary) addSection("PROFESSIONAL SUMMARY", [data.summary]);
  if (data.skillsLine) addSection("TECHNICAL SKILLS", [data.skillsLine]);
  addSection("EXPERIENCE", data.experienceLines);
  addSection("PROJECTS", data.projectsLines);
  addSection("EDUCATION", data.educationLines);
  addSection("CERTIFICATIONS", data.certificationsLines);
  addSection("ACHIEVEMENTS", data.achievementsLines);
  addSection("ADDITIONAL HIGHLIGHTS", data.extraLines);

  const doc = new Document({ sections: [{ children }] });
  return new Uint8Array(await Packer.toArrayBuffer(doc));
}

function limitRoleGroups(lines: string[], maxGroups: number): string[] {
  if (maxGroups <= 0 || !lines.length) return [];
  const groups: string[][] = [];
  let current: string[] = [];
  for (const raw of lines) {
    const isBullet = /^[•\-\*\u2022]/.test(raw.trim());
    if (!isBullet && current.some((l) => /^[•\-\*\u2022]/.test(l.trim()))) {
      groups.push(current);
      current = [raw];
    } else {
      current.push(raw);
    }
  }
  if (current.length) groups.push(current);
  return groups.slice(0, maxGroups).flat();
}

function condenseTemplateDataForOnePage(
  data: ReturnType<typeof buildCleanTemplateData>,
  trimStep: number
): ReturnType<typeof buildCleanTemplateData> {
  const shortenBullets = (lines: string[], maxBullets: number, maxWords: number): string[] => {
    const out: string[] = [];
    let bulletCountInRole = 0;
    for (const raw of lines) {
      const isBullet = /^[•\-\*\u2022]/.test(raw.trim());
      if (!isBullet) {
        bulletCountInRole = 0;
        out.push(raw);
        continue;
      }
      bulletCountInRole++;
      if (bulletCountInRole > maxBullets) continue;
      const body = raw.trim().replace(/^[•\-\*\u2022]\s*/, "");
      const words = body.split(/\s+/);
      const trimmed = words.length > maxWords ? `${words.slice(0, maxWords).join(" ")}...` : body;
      out.push(`• ${trimmed}`);
    }
    return out;
  };

  const summaryWords = data.summary ? data.summary.split(/\s+/) : [];
  const maxSummaryWords =
    trimStep === 0 ? 55 : trimStep === 1 ? 40 : trimStep === 2 ? 28 : trimStep === 3 ? 22 : 18;
  const summary =
    summaryWords.length > maxSummaryWords
      ? `${summaryWords.slice(0, maxSummaryWords).join(" ")}...`
      : data.summary;

  const maxExpBullets = trimStep <= 0 ? 4 : trimStep === 1 ? 3 : trimStep <= 3 ? 2 : 1;
  const maxProjBullets = trimStep <= 0 ? 3 : trimStep <= 3 ? 1 : 1;
  const maxWords = trimStep <= 0 ? 34 : trimStep === 1 ? 24 : trimStep === 2 ? 17 : trimStep === 3 ? 14 : 11;

  let expLines = shortenBullets(data.experienceLines, maxExpBullets, maxWords);
  let projLines = shortenBullets(data.projectsLines, maxProjBullets, maxWords);
  if (trimStep === 3) {
    expLines = limitRoleGroups(expLines, 3);
    projLines = limitRoleGroups(projLines, 2);
  } else if (trimStep >= 4) {
    expLines = limitRoleGroups(expLines, 2);
    projLines = limitRoleGroups(projLines, 1);
  }

  return {
    ...data,
    summary,
    experienceLines: expLines,
    projectsLines: projLines,
    certificationsLines:
      trimStep >= 4
        ? []
        : trimStep >= 3
        ? data.certificationsLines.slice(0, 1)
        : trimStep >= 2
        ? data.certificationsLines.slice(0, 2)
        : data.certificationsLines,
    educationLines: trimStep >= 3 ? data.educationLines.slice(0, 2) : trimStep >= 2 ? data.educationLines.slice(0, 3) : data.educationLines,
    achievementsLines: trimStep >= 2 ? [] : data.achievementsLines.slice(0, 2),
    extraLines: trimStep >= 1 ? [] : data.extraLines,
  };
}

async function renderCleanAtsPdfPass(
  data: ReturnType<typeof buildCleanTemplateData>,
  compactLevel: 0 | 1 | 2,
  singlePageOnly: boolean
): Promise<{ doc: PDFDocument; pageCount: number }> {
  const doc = await PDFDocument.create();
  const regular = await doc.embedFont(StandardFonts.TimesRoman);
  const bold = await doc.embedFont(StandardFonts.TimesRomanBold);
  const italic = await doc.embedFont(StandardFonts.TimesRomanItalic);

  const pageW = 612;
  const pageH = 792;
  const marginX = compactLevel === 2 ? 24 : compactLevel === 1 ? 28 : 36;
  const topY = compactLevel === 2 ? pageH - 22 : compactLevel === 1 ? pageH - 26 : pageH - 34;
  const bottomMinY = compactLevel === 2 ? 18 : compactLevel === 1 ? 22 : 28;
  const nameSize = compactLevel === 2 ? 12.5 : compactLevel === 1 ? 13.5 : 15;
  const contactSize = compactLevel === 2 ? 7.8 : compactLevel === 1 ? 8.3 : 9;
  const headingSize = compactLevel === 2 ? 8.6 : compactLevel === 1 ? 9.2 : 10;
  const bodySize = compactLevel === 2 ? 7.6 : compactLevel === 1 ? 8.3 : 9.2;
  const lineMult = compactLevel === 2 ? 1.08 : compactLevel === 1 ? 1.13 : 1.22;
  const maxW = pageW - marginX * 2;

  let page = doc.addPage([pageW, pageH]);
  let cursorY = topY;
  let stopped = false;
  let reservedFloor = bottomMinY;

  const ensureSpace = (needed: number): boolean => {
    if (cursorY - needed >= reservedFloor) return true;
    if (singlePageOnly) {
      stopped = true;
      return false;
    }
    page = doc.addPage([pageW, pageH]);
    cursorY = topY;
    return true;
  };

  const drawCentered = (text: string, font: typeof regular, size: number, color = rgb(0.08, 0.08, 0.1), gapAfter = 3) => {
    const safe = sanitizeForPdfFont(text, font);
    if (!safe || stopped) return;
    const lines = wrapLines(safe, font, size, maxW);
    for (const line of lines) {
      const w = font.widthOfTextAtSize(line, size);
      const x = Math.max(marginX, (pageW - w) / 2);
      if (!ensureSpace(size * lineMult)) return;
      page.drawText(line, { x, y: cursorY, size, font, color });
      cursorY -= size * lineMult;
    }
    cursorY -= compactLevel >= 1 ? Math.max(0.4, gapAfter * 0.45) : gapAfter;
  };

  const drawWrapped = (
    text: string,
    font: typeof regular,
    size: number,
    color = rgb(0.12, 0.12, 0.14),
    gapAfter = 2,
    indentX = 0
  ) => {
    const safe = sanitizeForPdfFont(text, font);
    if (!safe || stopped) return;
    const wrapped = wrapLines(safe, font, size, maxW - indentX);
    for (const line of wrapped) {
      if (!ensureSpace(size * lineMult)) return;
      page.drawText(line, { x: marginX + indentX, y: cursorY, size, font, color });
      cursorY -= size * lineMult;
    }
    cursorY -= compactLevel >= 1 ? Math.max(0.4, gapAfter * 0.45) : gapAfter;
  };

  // Centered Header (Name + optional subtitle + contact)
  drawCentered(data.name.toUpperCase(), bold, nameSize, rgb(0.05, 0.07, 0.12), 1.5);
  if (data.contactLine) {
    for (const cLine of data.contactLine.split("\n").map((l) => l.trim()).filter(Boolean)) {
      drawCentered(cLine, regular, contactSize, rgb(0.25, 0.28, 0.34), 1.5);
    }
  }
  cursorY -= compactLevel >= 1 ? 1.5 : 3;

  const splitRoleAndDate = (line: string): { left: string; date: string } | null => {
    const m = line.match(
      /^(.*?)\s+((?:(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\s+)?(?:19|20)\d{2}\s*(?:[-–—to]+\s*(?:(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\s+)?(?:(?:19|20)\d{2}|Present|Current))?|(?:Graduated\s+(?:[A-Za-z]+\s+)?(?:19|20)\d{2}))$/i
    );
    if (
      m &&
      m[1].trim().length >= 8 &&
      !/^(?:19|20)\d{2}\s*[-–—]?$/i.test(m[1].trim()) &&
      !/^graduated$/i.test(m[1].trim())
    ) {
      return { left: m[1].trim(), date: m[2].trim() };
    }
    return null;
  };

  const drawSection = (title: string, lines: string[], isRoleSection = false) => {
    if (!lines.length || stopped) return;
    if (!ensureSpace(compactLevel >= 1 ? 18 : 28)) return;
    cursorY -= compactLevel >= 1 ? 1.5 : 3;
    page.drawText(title, { x: marginX, y: cursorY, size: headingSize, font: bold, color: rgb(0.06, 0.08, 0.14) });
    cursorY -= compactLevel >= 1 ? 2.2 : 3;
    page.drawRectangle({ x: marginX, y: cursorY, width: maxW, height: 0.75, color: rgb(0.3, 0.34, 0.4) });
    cursorY -= compactLevel >= 1 ? 7.8 : 10.5;

    for (const rawLine of lines) {
      if (stopped) return;
      const isBullet = /^[•\-\*\u2022]/.test(rawLine.trim());
      if (isBullet) {
        const cleanBody = rawLine.trim().replace(/^[•\-\*\u2022]\s*/, "");
        if (!ensureSpace(bodySize * 1.25)) return;
        page.drawText("•", { x: marginX + 4, y: cursorY, size: bodySize, font: bold, color: rgb(0.12, 0.12, 0.14) });
        drawWrapped(cleanBody, regular, bodySize, rgb(0.12, 0.12, 0.14), 1.8, 13);
        continue;
      }

      if (isRoleSection) {
        const roleDate = splitRoleAndDate(rawLine);
        if (roleDate) {
          if (!ensureSpace(13)) return;
          const safeLeft = sanitizeForPdfFont(roleDate.left, bold);
          const safeDate = sanitizeForPdfFont(roleDate.date, italic);
          const dateW = italic.widthOfTextAtSize(safeDate, bodySize);
          const leftMaxW = maxW - dateW - 12;
          let leftFontSize = bodySize + 0.2;
          if (bold.widthOfTextAtSize(safeLeft, leftFontSize) > leftMaxW) {
            leftFontSize = Math.max(7.6, bodySize - 0.4);
          }
          page.drawText(safeLeft, { x: marginX, y: cursorY, size: leftFontSize, font: bold, color: rgb(0.08, 0.1, 0.14) });
          page.drawText(safeDate, { x: marginX + maxW - dateW, y: cursorY, size: bodySize, font: italic, color: rgb(0.25, 0.28, 0.34) });
          cursorY -= compactLevel >= 1 ? 9.2 : 11.5;
          continue;
        }
      }

      drawWrapped(rawLine, regular, bodySize, rgb(0.12, 0.12, 0.14), 1.8, 0);
    }
  };

  const eduReservePts =
    singlePageOnly && data.educationLines.length
      ? 24 + Math.min(3, data.educationLines.length) * (bodySize * lineMult + 4)
      : 0;
  if (singlePageOnly && eduReservePts > 0) {
    reservedFloor = bottomMinY + eduReservePts;
  }

  if (data.summary) drawSection("PROFESSIONAL SUMMARY", [data.summary]);
  if (data.skillsLine) drawSection("TECHNICAL SKILLS", [data.skillsLine]);
  drawSection("EXPERIENCE", data.experienceLines, true);
  drawSection("KEY PROJECTS", data.projectsLines, true);
  drawSection("CERTIFICATIONS", data.certificationsLines);
  drawSection("ACHIEVEMENTS", data.achievementsLines);
  drawSection("ADDITIONAL HIGHLIGHTS", data.extraLines);

  if (singlePageOnly && data.educationLines.length) {
    stopped = false;
    reservedFloor = bottomMinY;
  }
  drawSection("EDUCATION", data.educationLines, true);

  return { doc, pageCount: doc.getPageCount() };
}

export async function buildCleanAtsResumePdf(
  resumeText: string,
  options: InPlaceEditOptions
): Promise<Uint8Array> {
  const baseData = buildCleanTemplateData(resumeText, options);

  if (options.targetPages !== 1) {
    const fullPass = await renderCleanAtsPdfPass(baseData, 0, false);
    return await fullPass.doc.save();
  }

  // Pass 1: Standard layout — if it already fits on 1 page, keep generous typography
  const standardPass = await renderCleanAtsPdfPass(baseData, 0, false);
  if (standardPass.pageCount === 1) {
    return await standardPass.doc.save();
  }

  // Pass 2: Compact 1-page typography without trimming text
  const compactPass = await renderCleanAtsPdfPass(baseData, 1, false);
  if (compactPass.pageCount === 1) {
    return await compactPass.doc.save();
  }

  // Pass 3+: Progressive condensation for 2-page & 3-page resumes
  for (let step = 0; step <= 4; step++) {
    const compactLvl: 0 | 1 | 2 = step >= 3 ? 2 : 1;
    const trimmed = condenseTemplateDataForOnePage(baseData, step);
    const trimmedPass = await renderCleanAtsPdfPass(trimmed, compactLvl, false);
    if (trimmedPass.pageCount === 1) {
      return await trimmedPass.doc.save();
    }
  }

  const hardPass = await renderCleanAtsPdfPass(condenseTemplateDataForOnePage(baseData, 4), 2, true);
  return await hardPass.doc.save();
}

export async function buildCoverLetterDocx(params: {
  candidateName: string;
  jobTitle: string;
  company: string;
  coverLetterText: string;
}): Promise<Uint8Array> {
  const paragraphs = params.coverLetterText.split(/\r?\n/).map(
    (line) =>
      new Paragraph({
        children: [new TextRun({ text: line, size: 22 })],
        spacing: { after: line.trim() ? 140 : 80 },
      })
  );

  const doc = new Document({
    sections: [
      {
        children: [
          new Paragraph({
            text: params.candidateName || "Cover Letter",
            heading: HeadingLevel.HEADING_2,
          }),
          new Paragraph({
            children: [
              new TextRun({
                text: `Application: ${params.jobTitle} — ${params.company}`,
                italics: true,
                size: 20,
              }),
            ],
            spacing: { after: 240 },
          }),
          ...paragraphs,
        ],
      },
    ],
  });

  return new Uint8Array(await Packer.toArrayBuffer(doc));
}

export async function buildAtsReportDocx(analysis: AnalyzeResponse): Promise<Uint8Array> {
  const { score_data, skill_buckets, job_keywords, role_result, parseability, experience_audit } =
    analysis;

  const lines: Array<[string, string]> = [
    ["Target Position", `${job_keywords.job_title} at ${job_keywords.company}`],
    ["Detected Archetype", `${role_result.archetype_data.display_name} (${role_result.confidence} hits)`],
    ["Overall ATS Score", `${score_data.ats_score}%`],
    ["Weighted Skill Match", `${score_data.weighted_skill_score}%`],
    ["TF-IDF Text Alignment", `${score_data.tfidf_score}%`],
    ["Parseability Score", `${parseability.score}%`],
    ["Experience Tenure", experience_audit.message],
    ["Already Listed Skills", skill_buckets.already_listed.join(", ") || "None"],
    ["Evidenced Elsewhere (Added)", skill_buckets.optimizable.join(", ") || "None"],
    ["Missing Advisory Skills", skill_buckets.genuinely_missing.join(", ") || "None"],
  ];

  const doc = new Document({
    sections: [
      {
        children: [
          new Paragraph({ text: "ATS Compatibility & Gap Report", heading: HeadingLevel.HEADING_1 }),
          ...lines.map(
            ([label, value]) =>
              new Paragraph({
                children: [
                  new TextRun({ text: `${label}: `, bold: true, size: 22 }),
                  new TextRun({ text: value, size: 22 }),
                ],
                spacing: { after: 140 },
              })
          ),
          new Paragraph({ text: "Top Recommended Fixes", heading: HeadingLevel.HEADING_2 }),
          ...score_data.ranked_fixes.map(
            (fix) =>
              new Paragraph({
                children: [
                  new TextRun({
                    text: `• [+${fix.estimatedGain}% est.] ${fix.action}`,
                    size: 22,
                  }),
                ],
                spacing: { after: 100 },
              })
          ),
        ],
      },
    ],
  });

  return new Uint8Array(await Packer.toArrayBuffer(doc));
}
