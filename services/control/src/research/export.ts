/**
 * 研究案卷定稿导出（55a §2 阅读与下载）。
 *
 * 单一 AST（Master.structuredData + citations）同时生成 UTF-8 Markdown 与
 * 原生 OOXML DOCX；bundle 用 creative/docx.ts 的 zipStore 只装
 * 「正文.docx」与「证据链附录.md」，绝不打包 junk、令牌或本机绝对路径。
 */
import type { Research } from "@reinlab/contracts";
import { ApiFailure } from "../api/errors";
import type { Database } from "../db/database";
import { zipStore } from "../creative/docx";
import {
  isUuid,
  isoOf,
  parseJsonArray,
  parseJsonObject,
  withResearchClient,
} from "./common";
import { resolveCanonicalCase } from "./cases";
import { loadCaseSources, type CaseSources } from "./master-compiler";

export type ExportDeps = { db: Database };
export type MasterExportFormat = "md" | "docx" | "bundle";
export type MasterExportFile = {
  format: MasterExportFormat;
  filename: string;
  contentType: string;
  mime: string;
  contentDisposition: string;
  body: Uint8Array;
};

const ENCODER = new TextEncoder();

function databaseOf(deps: ExportDeps | Database): Database {
  const record = deps as { db?: Database } & Partial<Database>;
  if (record && typeof record.withAccount === "function") return record as Database;
  if (record?.db && typeof record.db.withAccount === "function") return record.db;
  throw new ApiFailure("INVALID_INPUT", 500, "导出缺少数据库连接。");
}

function parseMasterRow(row: Record<string, unknown>): Research.Master {
  const structuredRaw = parseJsonObject(row.structured_data) ?? {};
  const sectionsRaw = Array.isArray(structuredRaw.sections) ? structuredRaw.sections : [];
  const sections: Research.Section[] = sectionsRaw
    .map(parseJsonObject)
    .filter((entry): entry is Record<string, unknown> => Boolean(entry))
    .map((section, sectionIndex) => {
      const id = typeof section.id === "string" && section.id ? section.id : `s${sectionIndex + 1}`;
      return {
        id,
        heading: String(section.heading ?? ""),
        paragraphs: (Array.isArray(section.paragraphs) ? section.paragraphs : [])
          .map(parseJsonObject)
          .filter((entry): entry is Record<string, unknown> => Boolean(entry))
          .map((paragraph, paragraphIndex) => ({
            id:
              typeof paragraph.id === "string" && paragraph.id
                ? paragraph.id
                : `${id}-p${paragraphIndex + 1}`,
            text: String(paragraph.text ?? ""),
            citationIds: (Array.isArray(paragraph.citationIds)
              ? paragraph.citationIds
              : []
            ).map(String),
          })),
      };
    });
  const blueprintRaw = parseJsonObject(structuredRaw.blueprint);
  const structuredData: Research.Master["structuredData"] = {
    sections,
    ...(typeof structuredRaw.restoredFrom === "number"
      ? { restoredFrom: structuredRaw.restoredFrom }
      : {}),
    engine: structuredRaw.engine === "magpie" ? "magpie" : "template",
    blueprint: blueprintRaw ? (blueprintRaw as unknown as Research.Blueprint) : null,
  };
  const citations: Research.Citation[] = parseJsonArray(row.citations)
    .map(parseJsonObject)
    .filter((entry): entry is Record<string, unknown> => Boolean(entry))
    .filter((entry) => typeof entry.id === "string")
    .map((entry) => ({
      id: String(entry.id),
      sourceKeys: (Array.isArray(entry.sourceKeys) ? entry.sourceKeys : []).map(String),
      label: String(entry.label ?? ""),
    }));
  const gaps: Research.Gap[] = parseJsonArray(row.disputes_and_unknowns)
    .map(parseJsonObject)
    .filter((entry): entry is Record<string, unknown> => Boolean(entry))
    .map((entry, index) => ({
      id: typeof entry.id === "string" && entry.id ? entry.id : `g${index + 1}`,
      kind: entry.kind === "dispute" ? "dispute" : "unknown",
      text: String(entry.text ?? ""),
      sourceKeys: (Array.isArray(entry.sourceKeys) ? entry.sourceKeys : []).map(String),
    }));
  const sourceRunIds: Research.Source[] = parseJsonArray(row.source_run_ids)
    .map(parseJsonObject)
    .filter((entry): entry is Record<string, unknown> => Boolean(entry))
    .map((entry) => ({
      kind: entry.kind === "lab" ? "lab" : "swarm",
      runId: String(entry.runId ?? ""),
      version: Number(entry.version ?? 0),
      hash: String(entry.hash ?? ""),
    }));
  const triggerRaw = String(row.trigger_kind ?? "manual");
  const triggerKind: Research.Trigger =
    triggerRaw === "swarm" ||
    triggerRaw === "lab" ||
    triggerRaw === "lazy" ||
    triggerRaw === "restore"
      ? triggerRaw
      : "manual";
  return {
    version: Number(row.version),
    fromVersion:
      row.from_version === null || row.from_version === undefined
        ? null
        : Number(row.from_version),
    title: String(row.title ?? ""),
    formatLabel: String(row.format_label ?? ""),
    createdAt: isoOf(row.created_at) ?? new Date(0).toISOString(),
    triggerKind,
    changeSummary: parseJsonArray(row.change_summary).map(String),
    markdown: String(row.markdown ?? ""),
    structuredData,
    citations,
    disputesAndUnknowns: gaps,
    sourceRunIds,
  };
}

function parseVersionInput(raw: unknown): number | "active" {
  if (raw === undefined || raw === null || raw === "" || raw === "active") return "active";
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 1)
    throw new ApiFailure("INVALID_INPUT", 400, "版本号必须是正整数或 active。");
  return raw;
}

async function loadMaster(
  db: Database,
  account: string,
  dossierId: string,
  versionRaw: unknown,
): Promise<{ rootDossierId: string; master: Research.Master }> {
  if (!isUuid(dossierId))
    throw new ApiFailure("DOSSIER_NOT_FOUND", 404, "找不到这份案卷。");
  const resolved = await resolveCanonicalCase(db, account, dossierId);
  if (resolved.deletion === "deleted" || resolved.deletion === "stopping")
    throw new ApiFailure("CASE_DELETED", 410, "案卷已删除。");
  const wanted = parseVersionInput(versionRaw);
  const version = wanted === "active" ? resolved.activeMasterVersion : wanted;
  if (version === null)
    throw new ApiFailure("RESOURCE_NOT_FOUND", 404, "还没有定稿版本，无法导出。");
  const row = await withResearchClient(
    db,
    account,
    async (client) =>
      (
        await client.query(
          `select version, from_version, title, format_label, markdown, structured_data,
                  citations, disputes_and_unknowns, change_summary, source_run_ids,
                  trigger_kind, created_at
             from research_master_deliverable
            where account_id=$1 and dossier_id=$2 and version=$3`,
          [account, resolved.rootDossierId, version],
        )
      ).rows[0] as Record<string, unknown> | undefined,
    { snapshot: true },
  );
  if (!row) throw new ApiFailure("RESOURCE_NOT_FOUND", 404, "定稿版本不存在。");
  return { rootDossierId: resolved.rootDossierId, master: parseMasterRow(row) };
}

// ── 单一 AST → Markdown ─────────────────────────────────────────────

export function renderMasterMarkdown(master: Research.Master): string {
  const sections = master.structuredData?.sections ?? [];
  if (!sections.length && master.markdown)
    return master.markdown.endsWith("\n") ? master.markdown : `${master.markdown}\n`;
  const lines: string[] = [`# ${master.title || "研究定稿"}`];
  for (const section of sections) {
    lines.push("", `## ${section.heading}`);
    for (const paragraph of section.paragraphs) {
      const markers = paragraph.citationIds
        .map((citationId) => `[^${citationId}]`)
        .join("");
      lines.push("", `${paragraph.text}${markers}`);
    }
  }
  if (master.citations.length) {
    lines.push("");
    for (const citation of master.citations)
      lines.push(`[^${citation.id}]: ${citation.label}`);
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

export const buildMasterMarkdown = renderMasterMarkdown;

// ── 单一 AST → OOXML ────────────────────────────────────────────────

type DocxLayout = "official" | "report";

type DocxTheme = {
  layout: DocxLayout;
  margin: { top: number; right: number; bottom: number; left: number };
  titleFont: string;
  headingFont: string;
  heading2Font: string;
  bodyFont: string;
  titleSize: number;
  headingSize: number;
  heading2Size: number;
  bodySize: number;
  line: number;
  lineRule: "exact" | "auto";
  firstLine: number;
};

function mmToTwips(mm: number): number {
  return Math.round((mm * 1440) / 25.4);
}

function themeOf(master: Research.Master): DocxTheme {
  const blueprint = master.structuredData?.blueprint ?? null;
  const label = `${master.formatLabel ?? ""} ${blueprint?.formatLabel ?? ""} ${
    blueprint?.skill?.slug ?? ""
  } ${blueprint?.skill?.style ?? ""} ${blueprint?.style ?? ""}`;
  const official = /提案|公文/.test(label);
  if (official) {
    return {
      layout: "official",
      margin: {
        top: mmToTwips(37),
        right: mmToTwips(26),
        bottom: mmToTwips(35),
        left: mmToTwips(28),
      },
      titleFont: "方正小标宋简体",
      headingFont: "黑体",
      heading2Font: "楷体",
      bodyFont: "仿宋_GB2312",
      titleSize: 44,
      headingSize: 32,
      heading2Size: 32,
      bodySize: 32,
      line: 560,
      lineRule: "exact",
      firstLine: 640,
    };
  }
  // 研报版式：四边 25mm，标题 18pt，正文宋体 12pt，1.5 倍行距。
  const margin = mmToTwips(25);
  return {
    layout: "report",
    margin: { top: margin, right: margin, bottom: margin, left: margin },
    titleFont: "宋体",
    headingFont: "黑体",
    heading2Font: "宋体",
    bodyFont: "宋体",
    titleSize: 36,
    headingSize: 28,
    heading2Size: 24,
    bodySize: 24,
    line: 360,
    lineRule: "auto",
    firstLine: 480,
  };
}

/** 过滤 XML 1.0 非法字符并做实体转义。 */
export function sanitizeXmlText(value: unknown): string {
  return String(value ?? "")
    .replace(/[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, "");
}

function escapeXmlText(value: unknown): string {
  return sanitizeXmlText(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function escapeXmlAttr(value: unknown): string {
  return escapeXmlText(value).replace(/\r?\n/g, " ");
}

function rFonts(font: string): string {
  const f = escapeXmlAttr(font);
  return `<w:rFonts w:ascii="${f}" w:hAnsi="${f}" w:eastAsia="${f}" w:cs="${f}"/>`;
}

function runXml(
  text: string,
  theme: DocxTheme,
  options: {
    font?: string;
    size?: number;
    bold?: boolean;
    superscript?: boolean;
  } = {},
): string {
  const font = options.font ?? theme.bodyFont;
  const size = options.size ?? theme.bodySize;
  const props = [
    rFonts(font),
    options.bold ? "<w:b/><w:bCs/>" : "",
    `<w:sz w:val="${size}"/><w:szCs w:val="${size}"/>`,
    options.superscript ? '<w:vertAlign w:val="superscript"/>' : "",
  ].join("");
  const pieces = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  return pieces
    .map((piece, index) => {
      const prefix = index > 0 ? "<w:br/>" : "";
      if (piece === "" && pieces.length > 1) return `<w:r>${prefix}</w:r>`;
      return `<w:r>${prefix}<w:rPr>${props}</w:rPr><w:t xml:space="preserve">${escapeXmlText(piece)}</w:t></w:r>`;
    })
    .join("");
}

function paragraphXml(
  runs: string,
  pPrBody: string,
  styleId?: string,
): string {
  const pPr = `${styleId ? `<w:pStyle w:val="${styleId}"/>` : ""}${pPrBody}`;
  return `<w:p>${pPr ? `<w:pPr>${pPr}</w:pPr>` : ""}${runs}</w:p>`;
}

function titleXml(text: string, theme: DocxTheme): string {
  const pPr = [
    '<w:jc w:val="center"/>',
    `<w:spacing w:before="0" w:after="360" w:line="${theme.line}" w:lineRule="${theme.lineRule}"/>`,
    "<w:keepNext/>",
  ].join("");
  return paragraphXml(
    runXml(text, theme, {
      font: theme.titleFont,
      size: theme.titleSize,
      bold: theme.layout === "report",
    }),
    pPr,
    "Title",
  );
}

function headingXml(text: string, theme: DocxTheme, level: 1 | 2): string {
  const pPr = [
    `<w:spacing w:before="${level === 1 ? 240 : 120}" w:after="${level === 1 ? 120 : 60}" w:line="${theme.line}" w:lineRule="${theme.lineRule}"/>`,
    "<w:keepNext/>",
  ].join("");
  return paragraphXml(
    runXml(text, theme, {
      font: level === 1 ? theme.headingFont : theme.heading2Font,
      size: level === 1 ? theme.headingSize : theme.heading2Size,
      bold: theme.layout === "report",
    }),
    pPr,
    level === 1 ? "Heading1" : "Heading2",
  );
}

function bodyParagraphXml(
  paragraph: Research.Section["paragraphs"][number],
  theme: DocxTheme,
  citationNumber: (citationId: string) => string,
): string {
  const pPr = [
    '<w:jc w:val="both"/>',
    `<w:spacing w:line="${theme.line}" w:lineRule="${theme.lineRule}"/>`,
    `<w:ind w:firstLine="${theme.firstLine}" w:firstLineChars="200"/>`,
  ].join("");
  let runs = runXml(paragraph.text, theme);
  for (const citationId of paragraph.citationIds) {
    const number = citationNumber(citationId);
    runs += runXml(`[${number}]`, theme, {
      font: theme.bodyFont,
      size: theme.bodySize,
      superscript: true,
    });
  }
  return paragraphXml(runs, pPr);
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);
  return trimmed.split("|").map((cell) => cell.trim());
}

function isTableSeparator(cells: string[]): boolean {
  return (
    cells.length > 0 &&
    cells.every((cell) => /^:?-{3,}:?$/.test(cell.replace(/\s+/g, "")))
  );
}

function tableRowsOf(text: string): string[][] | null {
  const lines = String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length < 2) return null;
  if (!lines.every((line) => line.includes("|"))) return null;
  const rows = lines
    .map(splitTableRow)
    .filter((cells) => !isTableSeparator(cells));
  if (rows.length < 2) return null;
  if (rows.some((cells) => cells.length < 2)) return null;
  return rows;
}

function tableXml(rows: string[][], theme: DocxTheme): string {
  const columns = Math.max(...rows.map((row) => row.length), 1);
  const usable =
    11906 -
    theme.margin.left -
    theme.margin.right;
  const colWidth = Math.max(600, Math.floor(usable / columns));
  const border = (side: string) =>
    `<w:${side} w:val="single" w:sz="4" w:space="0" w:color="auto"/>`;
  const tblPr = [
    '<w:tblStyle w:val="TableGrid"/>',
    '<w:tblW w:w="0" w:type="auto"/>',
    "<w:tblBorders>",
    border("top"),
    border("left"),
    border("bottom"),
    border("right"),
    border("insideH"),
    border("insideV"),
    "</w:tblBorders>",
    '<w:tblLayout w:type="fixed"/>',
    "</w:tblPr>",
  ].join("");
  const grid = `<w:tblGrid>${Array.from({ length: columns }, () => `<w:gridCol w:w="${colWidth}"/>`).join("")}</w:tblGrid>`;
  const body = rows
    .map((row, rowIndex) => {
      const cells = Array.from({ length: columns }, (_, index) => row[index] ?? "");
      const tc = cells
        .map(
          (cell) =>
            `<w:tc><w:tcPr><w:tcW w:w="${colWidth}" w:type="dxa"/></w:tcPr>${paragraphXml(
              runXml(cell, theme, {
                font: theme.bodyFont,
                size: theme.bodySize,
                bold: rowIndex === 0,
              }),
              `<w:spacing w:line="${theme.line}" w:lineRule="${theme.lineRule}"/>`,
            )}</w:tc>`,
        )
        .join("");
      return `<w:tr>${tc}</w:tr>`;
    })
    .join("");
  return `<w:tbl>${tblPr}${grid}${body}</w:tbl>`;
}

function documentXml(master: Research.Master, theme: DocxTheme): string {
  const citationIds = master.citations.map((citation) => citation.id);
  const citationNumber = (citationId: string): string => {
    const existing = master.citations.find((citation) => citation.id === citationId);
    if (existing) return String(master.citations.indexOf(existing) + 1);
    const numeric = /^c(\d+)$/.exec(citationId);
    if (numeric) return numeric[1]!;
    const index = citationIds.indexOf(citationId);
    return String(index >= 0 ? index + 1 : citationIds.length + 1);
  };
  const blocks: string[] = [titleXml(master.title || "研究定稿", theme)];
  const sections = master.structuredData?.sections ?? [];
  if (sections.length) {
    for (const section of sections) {
      blocks.push(headingXml(section.heading, theme, 1));
      for (const paragraph of section.paragraphs) {
        const rows = tableRowsOf(paragraph.text);
        if (rows) blocks.push(tableXml(rows, theme));
        else blocks.push(bodyParagraphXml(paragraph, theme, citationNumber));
      }
    }
  } else if (master.markdown) {
    // 兜底：旧数据没有结构化段落时按行保底输出为正文段落。
    for (const line of renderMasterMarkdown(master).split(/\r?\n/)) {
      if (!line.trim()) continue;
      if (line.startsWith("# ")) blocks.push(headingXml(line.slice(2), theme, 1));
      else if (line.startsWith("## ")) blocks.push(headingXml(line.slice(3), theme, 1));
      else
        blocks.push(
          paragraphXml(
            runXml(line, theme),
            `<w:spacing w:line="${theme.line}" w:lineRule="${theme.lineRule}"/><w:ind w:firstLine="${theme.firstLine}" w:firstLineChars="200"/>`,
          ),
        );
    }
  }
  if (master.citations.length) {
    blocks.push(headingXml("来源", theme, 1));
    master.citations.forEach((citation, index) => {
      blocks.push(
        paragraphXml(
          runXml(`[${index + 1}] ${citation.label}`, theme, {
            font: theme.bodyFont,
            size: theme.bodySize,
          }),
          `<w:spacing w:line="${theme.line}" w:lineRule="${theme.lineRule}"/>`,
        ),
      );
    });
  }
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${blocks.join("")}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="${theme.margin.top}" w:right="${theme.margin.right}" w:bottom="${theme.margin.bottom}" w:left="${theme.margin.left}" w:header="708" w:footer="708" w:gutter="0"/><w:cols w:space="425"/><w:docGrid w:type="lines" w:linePitch="312"/></w:sectPr></w:body></w:document>`;
}

function stylesXml(theme: DocxTheme): string {
  const paragraphStyle = (
    styleId: string,
    name: string,
    options: {
      font: string;
      size: number;
      bold?: boolean;
      center?: boolean;
      keepNext?: boolean;
    },
  ) =>
    `<w:style w:type="paragraph" w:styleId="${styleId}"><w:name w:val="${escapeXmlAttr(name)}"/><w:basedOn w:val="Normal"/><w:qFormat/>${
      options.keepNext || options.center
        ? `<w:pPr>${options.center ? '<w:jc w:val="center"/>' : ""}${options.keepNext ? "<w:keepNext/>" : ""}</w:pPr>`
        : ""
    }<w:rPr>${rFonts(options.font)}${options.bold ? "<w:b/><w:bCs/>" : ""}<w:sz w:val="${options.size}"/><w:szCs w:val="${options.size}"/></w:rPr></w:style>`;
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:docDefaults><w:rPrDefault><w:rPr>${rFonts(theme.bodyFont)}<w:sz w:val="${theme.bodySize}"/><w:szCs w:val="${theme.bodySize}"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:line="${theme.line}" w:lineRule="${theme.lineRule}"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/><w:rPr>${rFonts(theme.bodyFont)}<w:sz w:val="${theme.bodySize}"/><w:szCs w:val="${theme.bodySize}"/></w:rPr></w:style>${paragraphStyle("Title", "Title", { font: theme.titleFont, size: theme.titleSize, bold: theme.layout === "report", center: true, keepNext: true })}${paragraphStyle("Heading1", "heading 1", { font: theme.headingFont, size: theme.headingSize, bold: theme.layout === "report", keepNext: true })}${paragraphStyle("Heading2", "heading 2", { font: theme.heading2Font, size: theme.heading2Size, bold: theme.layout === "report", keepNext: true })}<w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/><w:tblPr><w:tblBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:left w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:right w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:insideH w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:insideV w:val="single" w:sz="4" w:space="0" w:color="auto"/></w:tblBorders></w:tblPr></w:style></w:styles>`;
}

export function renderMasterDocx(master: Research.Master): Uint8Array {
  const theme = themeOf(master);
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>`;
  const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`;
  const documentRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`;
  return zipStore([
    { name: "[Content_Types].xml", data: ENCODER.encode(contentTypes) },
    { name: "_rels/.rels", data: ENCODER.encode(rels) },
    { name: "word/document.xml", data: ENCODER.encode(documentXml(master, theme)) },
    { name: "word/styles.xml", data: ENCODER.encode(stylesXml(theme)) },
    { name: "word/_rels/document.xml.rels", data: ENCODER.encode(documentRels) },
  ]);
}

export const buildMasterDocx = renderMasterDocx;

// ── 证据链附录（bundle 第二件） ─────────────────────────────────────

function redactLocalPaths(value: unknown): string {
  const text = String(value ?? "");
  return text
    .replace(/file:\/\/[^\s)"'<>]+/gi, "[本机路径已省略]")
    .replace(/(?:^|(?<=[\s("'`]))\/(?:Users|home|private|tmp|var\/folders|Volumes)\/[^\s)"'`<>]+/g, (match) =>
      match.startsWith("/") ? "[本机路径已省略]" : match,
    )
    .replace(/[A-Za-z]:\\[^\s)"'`<>]+/g, "[本机路径已省略]");
}

function oneLine(value: unknown, max = 500): string {
  return redactLocalPaths(value)
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function citationDisplayNumber(citation: Research.Citation, index: number): string {
  const numeric = /^c(\d+)$/.exec(citation.id);
  return numeric ? numeric[1]! : String(index + 1);
}

function evidenceDetailLines(
  evidenceId: string,
  run: CaseSources["runs"][number],
): string[] {
  const evidence = run.evidence.find((entry) => String(entry.id) === evidenceId);
  if (!evidence) return [`  - 证据 ${evidenceId}：关联未确认`];
  const lines: string[] = [];
  lines.push(`  - 证据：${oneLine(evidence.source?.title ?? "来源", 200)}`);
  if (evidence.source?.ref)
    lines.push(`    - 来源标识：${oneLine(evidence.source.ref, 400)}`);
  if (evidence.source?.version)
    lines.push(`    - 来源版本：${oneLine(evidence.source.version, 100)}`);
  const locator = evidence.locator;
  if (locator) {
    const locParts = [
      locator.section ? `章节 ${oneLine(locator.section, 160)}` : "",
      locator.page !== undefined ? `页码 ${locator.page}` : "",
      locator.lines ? `行 ${oneLine(locator.lines, 80)}` : "",
    ].filter(Boolean);
    if (locParts.length) lines.push(`    - 定位：${locParts.join("，")}`);
    if (locator.quote) lines.push(`    - 原文摘录：${oneLine(locator.quote, 500)}`);
  }
  if (evidence.how) lines.push(`    - 取证方式：${oneLine(evidence.how, 200)}`);
  if (evidence.observedAt) lines.push(`    - 抓取时间：${oneLine(evidence.observedAt, 60)}`);
  const items = run.packItems.filter(
    (item) => item.evidenceId && String(item.evidenceId) === evidence.id,
  );
  for (const item of items) {
    if (item.sourceUrl) lines.push(`    - 来源 URL：${oneLine(item.sourceUrl, 400)}`);
    if (item.finalUrl && item.finalUrl !== item.sourceUrl)
      lines.push(`    - 最终 URL：${oneLine(item.finalUrl, 400)}`);
    if (item.fetchedAt) lines.push(`    - 抓取时间：${oneLine(item.fetchedAt, 60)}`);
    if (item.sha256) lines.push(`    - SHA-256：${oneLine(item.sha256, 80)}`);
  }
  if (!items.length && evidence.probeId)
    lines.push(`    - 探针：${oneLine(evidence.probeId, 120)}`);
  return lines;
}

/**
 * 证据链附录：按引用编号列章节/段落/原文摘录/来源 URL/抓取时间/SHA/
 * 审查/实验快照与缺口；不打包 junk、秘密或本机绝对路径。
 */
export function renderEvidenceAppendix(
  master: Research.Master,
  sources: CaseSources | null = null,
): string {
  const lines: string[] = [];
  lines.push("# 证据链附录");
  lines.push("");
  lines.push(`- 定稿：${oneLine(master.title, 200)}`);
  lines.push(`- 版本：v${master.version}${master.fromVersion !== null ? `（基于 v${master.fromVersion}）` : ""}`);
  lines.push(`- 格式：${oneLine(master.formatLabel, 80)}`);
  lines.push(`- 导出时间：${new Date().toISOString()}`);
  lines.push("");
  lines.push("## 引用与段落");
  lines.push("");
  const occurrences = new Map<string, Array<{ domId: string; heading: string; paragraphId: string; excerpt: string }>>();
  for (const section of master.structuredData?.sections ?? []) {
    for (const paragraph of section.paragraphs) {
      let occurrence = 0;
      for (const citationId of paragraph.citationIds) {
        occurrence += 1;
        const paraKey = paragraph.id.startsWith(`${section.id}-`)
          ? paragraph.id
          : `${section.id}-${paragraph.id}`;
        const domId = `v${master.version}-${paraKey}-${citationId}-${occurrence}`;
        const list = occurrences.get(citationId) ?? [];
        list.push({
          domId,
          heading: section.heading,
          paragraphId: paragraph.id,
          excerpt: oneLine(paragraph.text, 300),
        });
        occurrences.set(citationId, list);
      }
    }
  }
  if (!master.citations.length) {
    lines.push("（本定稿没有显式引用来源。）");
    lines.push("");
  }
  master.citations.forEach((citation, index) => {
    const number = citationDisplayNumber(citation, index);
    lines.push(`### [${number}] ${oneLine(citation.label, 300)}`);
    lines.push("");
    const spots = occurrences.get(citation.id) ?? [];
    if (spots.length) {
      for (const spot of spots) {
        lines.push(
          `- 位置：${oneLine(spot.heading, 120)} / ${spot.paragraphId}（锚点 ${spot.domId}）`,
        );
        lines.push(`  - 段落摘录：${spot.excerpt}`);
      }
    } else {
      lines.push("- 位置：正文未找到该引用编号");
    }
    lines.push(`- 来源键：${citation.sourceKeys.length ? citation.sourceKeys.join("；") : "无"}`);
    if (!citation.sourceKeys.length) {
      lines.push("- 关联未确认");
    }
    for (const sourceKey of citation.sourceKeys) {
      const decoded = (() => {
        try {
          const raw = Buffer.from(sourceKey, "base64url").toString("utf8");
          const parsed = JSON.parse(raw) as unknown;
          if (!Array.isArray(parsed) || parsed.length !== 5) return null;
          const [runId, deliveryVersion, kind, id, version] = parsed;
          if (
            typeof runId !== "string" ||
            typeof kind !== "string" ||
            typeof id !== "string" ||
            !Number.isSafeInteger(Number(deliveryVersion)) ||
            !Number.isSafeInteger(Number(version))
          )
            return null;
          return {
            runId,
            deliveryVersion: Number(deliveryVersion),
            kind,
            id,
            version: Number(version),
          };
        } catch {
          return null;
        }
      })();
      lines.push("");
      lines.push(`- 来源键明细：${sourceKey}`);
      if (!decoded) {
        lines.push("  - 关联未确认");
        continue;
      }
      lines.push(
        `  - 运行：${decoded.runId} ｜ 交付版本：${decoded.deliveryVersion} ｜ 类型：${decoded.kind}`,
      );
      if (!sources) {
        lines.push("  - 关联未确认（缺少来源投影）");
        continue;
      }
      if (decoded.kind === "junk") {
        lines.push("  - 废料不随导出包提供");
        continue;
      }
      if (decoded.kind === "lab") {
        const lab = sources.labs.find((candidate) => candidate.labRunId === decoded.runId);
        if (!lab) {
          lines.push("  - 关联未确认");
          continue;
        }
        const iteration =
          lab.iterations.find((entry) => entry.iteration === decoded.version) ?? lab.best;
        lines.push(`  - 实验：${oneLine(lab.goal, 200)}`);
        lines.push(
          `  - 指标：${oneLine(lab.metricName, 80)} ｜ 方向：${lab.direction === "max" ? "越大越好" : "越小越好"} ｜ 状态：${lab.state}`,
        );
        lines.push(
          `  - 基线：${lab.baseline?.metric ?? "无"} → 最佳：${lab.bestMetric ?? "无"}（第 ${lab.bestIteration ?? 0} 轮）`,
        );
        if (iteration) {
          lines.push(
            `  - 实验轮次：iteration=${iteration.iteration} ｜ decision=${iteration.decision} ｜ metric=${iteration.metric ?? "无"} ｜ 快照 SHA-256：${oneLine(iteration.snapshotHash ?? "无", 80)}`,
          );
          if (iteration.hypothesis)
            lines.push(`  - 假设：${oneLine(iteration.hypothesis, 400)}`);
        }
        if (lab.seedHash) lines.push(`  - 种子哈希：${oneLine(lab.seedHash, 100)}`);
        if (lab.conclusion)
          lines.push(`  - 结论：${oneLine(lab.conclusion, 500)}`);
        lines.push(`  - 实验键：${lab.key}`);
        continue;
      }
      const run = sources.runs.find(
        (candidate) =>
          candidate.runId === decoded.runId &&
          candidate.deliveryVersion === decoded.deliveryVersion,
      );
      if (!run) {
        lines.push("  - 关联未确认");
        continue;
      }
      lines.push(
        `  - 运行状态：${run.state} ｜ 发布：${run.published ? "已发布" : "未冻结/仅复盘"}`,
      );
      if (decoded.kind === "claim") {
        const claim = run.claims.find(
          (candidate) => candidate.id === decoded.id && candidate.version === decoded.version,
        );
        if (!claim) {
          lines.push("  - 关联未确认");
          continue;
        }
        const meta = run.claimMeta[claim.id];
        lines.push(`  - 结论：${oneLine(claim.text, 600)}`);
        if (claim.conditions?.length)
          lines.push(`  - 适用条件：${oneLine(claim.conditions.join("；"), 300)}`);
        if (claim.scope) lines.push(`  - 范围：${oneLine(claim.scope, 200)}`);
        lines.push(
          `  - 核查状态：${claim.status} ｜ 分类：${meta?.group ?? "other"} ｜ 版本：v${claim.version}`,
        );
        const reviews = meta?.reviews ?? [];
        if (reviews.length) {
          for (const review of reviews) {
            lines.push(
              `  - 审查：${review.kind}/${review.verdict}（${oneLine(review.reason, 300)}）`,
            );
          }
        } else {
          lines.push("  - 审查：无");
        }
        const evidenceIds = meta?.evidenceIds ?? claim.evidenceIds ?? [];
        if (evidenceIds.length) {
          lines.push("  - 证据：");
          for (const evidenceId of evidenceIds)
            lines.push(...evidenceDetailLines(String(evidenceId), run));
        } else {
          lines.push("  - 证据：无");
        }
      } else if (decoded.kind === "evidence") {
        lines.push(...evidenceDetailLines(decoded.id, run));
      } else if (decoded.kind === "pack") {
        const item = run.packItems.find((candidate) => candidate.itemId === decoded.id);
        if (!item) {
          lines.push("  - 关联未确认");
          continue;
        }
        lines.push(`  - 原件类型：${item.kind}${item.tag ? ` / ${oneLine(item.tag, 80)}` : ""}`);
        if (item.sourceUrl) lines.push(`  - 来源 URL：${oneLine(item.sourceUrl, 400)}`);
        if (item.finalUrl) lines.push(`  - 最终 URL：${oneLine(item.finalUrl, 400)}`);
        if (item.fetchedAt) lines.push(`  - 抓取时间：${oneLine(item.fetchedAt, 60)}`);
        lines.push(`  - SHA-256：${oneLine(item.sha256, 80)}`);
        lines.push(`  - 大小：${item.bytes} 字节 ｜ MIME：${oneLine(item.mime, 100)}`);
      } else {
        lines.push("  - 关联未确认");
      }
    }
    lines.push("");
  });
  lines.push("## 缺口与争议");
  lines.push("");
  if (master.disputesAndUnknowns.length) {
    for (const gap of master.disputesAndUnknowns) {
      lines.push(
        `- [${oneLine(gap.id, 40)}] ${gap.kind === "dispute" ? "争议" : "未知"}：${oneLine(gap.text, 600)}`,
      );
      if (gap.sourceKeys.length)
        lines.push(`  - 来源键：${gap.sourceKeys.join("；")}`);
    }
  } else {
    lines.push("- 暂未发现尚存争议或未知边界的事项。");
  }
  lines.push("");
  return lines.join("\n");
}

export const buildEvidenceAppendix = renderEvidenceAppendix;

export function renderMasterBundle(
  master: Research.Master,
  sources: CaseSources | null = null,
): Uint8Array {
  return zipStore([
    { name: "正文.docx", data: renderMasterDocx(master) },
    {
      name: "证据链附录.md",
      data: ENCODER.encode(renderEvidenceAppendix(master, sources)),
    },
  ]);
}

export const buildMasterBundle = renderMasterBundle;

// ── 高层导出入口 ────────────────────────────────────────────────────

function parseFormat(raw: unknown): MasterExportFormat {
  if (raw === "md" || raw === "docx" || raw === "bundle") return raw;
  throw new ApiFailure("INVALID_INPUT", 400, "format 必须是 md、docx 或 bundle。");
}

function safeFilenameStem(title: string, version: number): string {
  const cleaned = sanitizeXmlText(title)
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
  return `${cleaned || "研究定稿"}-v${version}`;
}

/**
 * 导出定稿：version 可传具体整数、active 或省略；format=md/docx/bundle。
 * 返回二进制响应体与 Content-Type / Content-Disposition 信息，供 API 直接回写。
 */
export async function exportMaster(
  deps: ExportDeps | Database,
  account: string,
  dossierId: string,
  version: number | "active" | string | null | undefined,
  format: string,
): Promise<MasterExportFile> {
  const db = databaseOf(deps);
  const fmt = parseFormat(format);
  const { rootDossierId, master } = await loadMaster(db, account, dossierId, version);
  const sources =
    fmt === "bundle"
      ? await loadCaseSources(db, account, rootDossierId, { includeAllRuns: true })
      : null;
  const extension = fmt === "md" ? "md" : fmt === "docx" ? "docx" : "zip";
  const contentType =
    fmt === "md"
      ? "text/markdown; charset=UTF-8"
      : fmt === "docx"
        ? "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        : "application/zip";
  const filename = `${safeFilenameStem(master.title, master.version)}.${extension}`;
  const asciiName = `research-master-v${master.version}.${extension}`;
  const contentDisposition = `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
  let body: Uint8Array;
  if (fmt === "md") body = ENCODER.encode(renderMasterMarkdown(master));
  else if (fmt === "docx") body = renderMasterDocx(master);
  else body = renderMasterBundle(master, sources);
  return {
    format: fmt,
    filename,
    contentType,
    mime: contentType,
    contentDisposition,
    body,
  };
}

export const exportCaseMaster = exportMaster;
