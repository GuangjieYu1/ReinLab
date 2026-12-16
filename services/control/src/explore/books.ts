/**
 * 两版计划书 PDF（06 §9、07 契约第 7 节与 7.1 格式规范）。
 *
 * 服务端直接排版，不渲染网页：A4 竖版、15mm 页边距、黑白为主、
 * 强调色只用莱茵橙 #FF6A00，页脚写「计划名 · 第 N 版 · 生成时间 · 页码」。
 * 地图快照来自页面导出的矢量底图（同修订），图下注来源署名。
 * 未知的规定、备选、天气一律写「未知」，不编造。
 */
import type { RefImage, Stop, WeatherHour } from "@reinlab/contracts";
import { LineCapStyle, PDFDocument, rgb, type PDFFont, type PDFImage, type PDFPage } from "pdf-lib";
import { POSE_LABEL, POSE_PATHS } from "@reinlab/contracts";
import fontkit from "@pdf-lib/fontkit";
import subsetFont from "subset-font";
import type { StoredPlan } from "./plan";
import type { SunDay } from "./sun";

export type BookVariant = "brief" | "full";

/** A4 与 15mm 页边距（pt）。 */
const PAGE = { width: 595.28, height: 841.89 } as const;
const MARGIN = 42.52;
const CONTENT = PAGE.width - MARGIN * 2;
const INK = rgb(0.08, 0.073, 0.074);
const FADED = rgb(0.42, 0.4, 0.4);
const RHINE_ORANGE = rgb(1, 0.416, 0);

export type SnapshotRecord = { key: string; bytes: Buffer; attribution: string };

export type BookInput = {
  dossierTitle: string;
  /** 字体是否再交给 pdf-lib 子集化（默认 false：调用方已按文档字符裁剪）。 */
  subset?: boolean;
  plan: StoredPlan;
  variant: BookVariant;
  /** overview + 每个已确认停留点各一张。 */
  snapshots: Map<string, SnapshotRecord>;
  refs: RefImage[];
  /** 参考图副本（拿不到就没有，页面上只有来源）。 */
  refImages: Map<string, Buffer>;
  weather: { byStop: { stopId: string; hours: WeatherHour[] }[]; fetchedAt: string | null } | null;
  sun: SunDay | null;
  fontBytes: Buffer;
  generatedAt: Date;
  version: number;
};

/** 这一版需要哪些快照：精简只用全程图；详细还要每个已确认停留点一张。 */
export function requiredSnapshotKeys(plan: StoredPlan, variant: BookVariant): string[] {
  const confirmed = plan.document.stops.filter((stop) => stop.state === "confirmed");
  return variant === "brief" ? ["overview"] : ["overview", ...confirmed.map((stop) => stop.id)];
}

/** 取数时间按拍摄地点时区显示成本地「MM月DD日 HH:mm」，不甩 ISO。 */
const localStamp = (iso: string | null | undefined, timezone: string | null | undefined): string => {
  if (!iso) return "未知";
  const when = new Date(iso);
  if (Number.isNaN(when.getTime())) return iso;
  try {
    const parts = new Intl.DateTimeFormat("zh-CN", {
      timeZone: timezone || "UTC",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(when);
    const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
    return `${get("month")}月${get("day")}日 ${get("hour")}:${get("minute")}`;
  } catch {
    return iso;
  }
};

const clock = (iso: string | null | undefined): string => {
  if (!iso) return "未知";
  const match = /T(\d{2}:\d{2})/.exec(iso);
  return match ? match[1] : iso;
};

/**
 * 时间表与详细版页序：按开拍时间（window.start）排，没有时段的排最后，其余保持原顺序。
 * 页面和地图快照就是这么编号的，PDF 必须对得上，否则「1 号点」在两边指的不是同一个地方。
 */
export function orderedStops<T extends { window?: { start: string } | null }>(stops: T[]): T[] {
  const key = (stop: T) => {
    const start = stop.window?.start;
    if (!start) return Number.POSITIVE_INFINITY;
    const at = Date.parse(start);
    return Number.isNaN(at) ? Number.POSITIVE_INFINITY : at;
  };
  return stops
    .map((stop, index) => ({ stop, index, key: key(stop) }))
    .sort((a, b) => (a.key === b.key ? a.index - b.index : a.key - b.key))
    .map((entry) => entry.stop);
}

const kindText = (kind: Stop["kind"]): string =>
  kind === "area" ? "街区" : kind === "waypoint" ? "顺路点" : "机位";

const windowText = (stop: Stop): string =>
  stop.window ? `${clock(stop.window.start)}–${clock(stop.window.end)}` : "未定";

const stampText = (at: Date): string =>
  `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")} ${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;

/** 按字符折行（中文没有空格，按宽度逐字累加）。 */
/** 按实际渲染宽度截断到 maxWidth，超出加省略号。 */
function clip(value: string, font: PDFFont, size: number, maxWidth: number): { text: string; clipped: boolean } {
  if (font.widthOfTextAtSize(value, size) <= maxWidth) return { text: value, clipped: false };
  let cut = value;
  while (cut.length > 1 && font.widthOfTextAtSize(cut + "…", size) > maxWidth) cut = cut.slice(0, -1);
  return { text: cut + "…", clipped: true };
}

function wrap(text: string, font: PDFFont, size: number, maxWidth: number): string[] {
  const lines: string[] = [];
  let current = "";
  // 拉丁字母/数字/常见单位与时间符号当成一个整体，避免「24mm」被拆成「2 4 mm」。
  const glue = /[0-9A-Za-z:./+\-–—%°℃mmcmlb′″]/;
  for (const char of text) {
    if (char === "\n") {
      lines.push(current);
      current = "";
      continue;
    }
    const next = current + char;
    const over = font.widthOfTextAtSize(next, size) > maxWidth && current;
    if (over) {
      // 断点落在一段连续拉丁/数字里：整段挪到下一行，别从中间切。
      const match = /[0-9A-Za-z:./+\-–—%°℃′″]+$/.exec(current);
      if (match && glue.test(char) && match[0].length > 1) {
        lines.push(current.slice(0, current.length - match[0].length));
        current = match[0] + char;
      } else {
        lines.push(current);
        current = char;
      }
    } else current = next;
  }
  if (current) lines.push(current);
  return lines;
}

type Cursor = { page: PDFPage; y: number };

/** 第一遍只记录要画的字符串（不落笔），用来决定字体子集。 */
let collector: ((text: string) => void) | null = null;
const emit = (value: string) => {
  if (collector) collector(value);
};

/** 「建议起点」里的机身 / 镜头名：先认快照，再按计划所选器材的 id 取名字。 */
export function gearNamesOf(
  settings: { bodyId?: string; lensId?: string; snapshot?: { body?: string; lens?: string } },
  gear: StoredPlan["document"]["gear"],
): { body?: string; lens?: string } {
  const nameOf = (id?: string): string | undefined =>
    id ? (gear.find((row) => row.profileId === id)?.data as { name?: string } | undefined)?.name : undefined;
  return {
    ...(settings.snapshot?.body ?? nameOf(settings.bodyId)
      ? { body: settings.snapshot?.body ?? nameOf(settings.bodyId) }
      : {}),
    ...(settings.snapshot?.lens ?? nameOf(settings.lensId)
      ? { lens: settings.snapshot?.lens ?? nameOf(settings.lensId) }
      : {}),
  };
}

export async function buildBookPdf(
  input: BookInput & { collect?: (text: string) => void; dryRun?: boolean },
): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  // 字体先由 harfbuzz 裁到这份文档用到的字（3 万字形的原字体直接交给 pdf-lib 子集会掉字），
  // 再让 pdf-lib 做一次子集嵌入：整份嵌入时 fontkit 会把数字/字母的 glyph 映射错（实测「24mm」变「2 4 mm」）。
  const font = await doc.embedFont(input.fontBytes, { subset: input.subset ?? true });
  const title = input.dossierTitle.trim() || "旅拍计划";
  const confirmed = input.plan.document.stops.filter((stop) => stop.state === "confirmed");
  const stops = orderedStops(confirmed.length ? confirmed : input.plan.document.stops);
  const destination = input.plan.document.destination;
  const days = input.plan.document.days;

  /** 姿势小人：只描边、墨色、线宽 2、圆头（和页面同一份路径）。 */
  const poseGlyph = (page: PDFPage, pose: string, x: number, top: number, scale = 0.5) => {
    const path = (POSE_PATHS as Record<string, string>)[pose];
    if (!path) return 0;
    page.drawSvgPath(path, {
      x,
      // SVG 的 y 向下：把 40×50 的视框整体放到这一行文字的上方。
      y: top,
      scale,
      borderColor: INK,
      // 线宽按视框单位给 2（和页面同一份路径同一个观感）。
      borderWidth: 2,
      borderLineCap: LineCapStyle.Round,
    });
    return 50 * scale;
  };

  /**
   * 一整行引导词：有姿势就在左边画小人，右边排文字。
   * 行高按「小人和文字谁高取谁」，否则几个小人会叠在一起、压住下一块标题。
   */
  const guidanceRow = (
    cursor: Cursor,
    body: string,
    pose: string | null,
    options: { size?: number; indent?: number; gap?: number; overflow?: (cursor: Cursor) => boolean } = {},
  ) => {
    const size = options.size ?? 9.5;
    const lineHeight = size + 3;
    const indent = options.indent ?? (pose ? 32 : 0);
    const glyphScale = 0.42; // 约 21pt 高，一行半字高，够看清又不抢行
    const glyphHeight = pose ? 50 * glyphScale : 0;
    const lines = wrap(body, font, size, CONTENT - indent);
    const rowHeight = Math.max(glyphHeight, lines.length * lineHeight);
    if (cursor.y - rowHeight < MARGIN + 20 && !options.overflow?.(cursor)) return false;
    const top = cursor.y;
    if (pose && !input.dryRun) poseGlyph(cursor.page, pose, MARGIN + 1, top - 1, glyphScale);
    lines.forEach((line, index) => {
      emit(line);
      if (!input.dryRun)
        cursor.page.drawText(line, {
          x: MARGIN + indent,
          y: top - lineHeight * (index + 1),
          size,
          font,
          color: INK,
        });
    });
    cursor.y = top - rowHeight - (options.gap ?? 1);
    return true;
  };

  /** 受光状态一句话：此刻（计划开拍时）+ 下一次见光；未知就写原因。 */
  const lightTextOf = (entry: NonNullable<Stop["light2"]>["camera"], at: number) => {
    const state = { night: "夜间", terrain: "山挡", building: "楼挡", maybe_lit: "预计有光", unknown: "未知" } as const;
    const segment = entry.segments.find((row) => {
      const start = Date.parse(row.start);
      const end = Date.parse(row.end);
      return Number.isFinite(start) && Number.isFinite(end) && at >= start && at < end;
    });
    const label = state[(segment?.state ?? "unknown") as keyof typeof state] ?? "未知";
    const next = entry.litWindows.find((window) => Date.parse(window.end) > at);
    const when = next ? `下次见光 ${clock(next.start)}–${clock(next.end)}` : "今天没有预计见光时段";
    const assumed = entry.heightAssumed ? `按离地 ${entry.heightM} 米假设` : "";
    const reason = segment?.cause?.note ?? (label === "楼挡" ? `被 ${segment?.cause?.buildingIds?.length ?? 0} 栋楼挡住` : "");
    return { label, when, assumed, reason };
  };

  const pages: PDFPage[] = [];
  const newPage = (): Cursor => {
    const page = doc.addPage([PAGE.width, PAGE.height]);
    pages.push(page);
    const cursor: Cursor = { page, y: PAGE.height - MARGIN };
    // 页脚在收尾时统一补页码。
    return cursor;
  };

  const text = (
    cursor: Cursor,
    value: string,
    options: {
      size?: number;
      color?: typeof INK;
      gap?: number;
      indent?: number;
      /** 空间不够时换到续页；给了就续着写，不给就照旧停下（第一个参数返回 false）。 */
      overflow?: (cursor: Cursor) => boolean;
    } = {},
  ) => {
    const size = options.size ?? 10;
    const indent = options.indent ?? 0;
    for (const line of wrap(value, font, size, CONTENT - indent)) {
      if (cursor.y < MARGIN + 28) {
        if (!options.overflow?.(cursor)) return false;
      }
      cursor.y -= size + 3;
      emit(line);
      if (input.dryRun) continue;
      cursor.page.drawText(line, {
        x: MARGIN + indent,
        y: cursor.y,
        size,
        font,
        color: options.color ?? INK,
      });
    }
    cursor.y -= options.gap ?? 2;
    return true;
  };

  const rule = (cursor: Cursor, color = INK, thickness = 0.6) => {
    cursor.page.drawLine({
      start: { x: MARGIN, y: cursor.y },
      end: { x: PAGE.width - MARGIN, y: cursor.y },
      thickness,
      color,
    });
    cursor.y -= 6;
  };

  const image = async (cursor: Cursor, snapshot: SnapshotRecord | undefined, maxHeight: number) => {
    if (!snapshot) {
      text(cursor, "（这一版没有对应的地图快照）", { size: 9, color: FADED });
      return;
    }
    const png = await doc.embedPng(snapshot.bytes).catch(() => null);
    if (!png) {
      text(cursor, "（地图快照读不出来）", { size: 9, color: FADED });
      return;
    }
    const scale = Math.min(CONTENT / png.width, maxHeight / png.height);
    const width = png.width * scale;
    const height = png.height * scale;
    cursor.y -= height;
    cursor.page.drawImage(png, { x: MARGIN, y: cursor.y, width, height });
    cursor.y -= 4;
    text(cursor, snapshot.attribution || "地图来源：页面导出的矢量底图", {
      size: 7.5,
      color: FADED,
    });
  };

  // ── 页头：计划名、地点、日期、拍法、模特 ──────────────────────
  const header = (cursor: Cursor) => {
    text(cursor, title, { size: 19, gap: 4 });
    rule(cursor, RHINE_ORANGE, 1.6);
    const kinds = input.plan.document.kinds
      .map((kind) => ({ portrait: "人像", landscape: "风光", travel: "旅行顺路", street: "街拍" })[kind])
      .join(" / ");
    const people = input.plan.document.people.map((person) => person.data.name).join("、");
    text(
      cursor,
      [
        destination ? `地点：${destination.name}` : "地点：未知",
        days.length ? `日期：${days.join("、")}` : "日期：未知",
        kinds ? `拍法：${kinds}` : "拍法：未知",
        people ? `模特：${people}` : "",
        `修订：第 ${input.plan.revision} 版计划`,
      ]
        .filter(Boolean)
        .join(" · "),
      { size: 9.5, color: FADED, gap: 6 },
    );
  };

  // ── 精简版：一页 ─────────────────────────────────────────────
  if (input.variant === "brief") {
    const cursor = newPage();
    header(cursor);
    await image(cursor, input.snapshots.get("overview"), 300);

    text(cursor, "时间表", { size: 12, gap: 2 });
    rule(cursor, INK, 0.4);
    const columns = [MARGIN + 2, MARGIN + 26, MARGIN + 140, MARGIN + 186, MARGIN + 246, MARGIN + 324, MARGIN + 376];
    const row = (values: string[], size = 9, color = INK) => {
      if (cursor.y < MARGIN + 60) return false;
      cursor.y -= size + 6;
      for (const [index, value] of values.entries())
        if (value) {
          emit(String(value));
          if (!input.dryRun) cursor.page.drawText(value, { x: columns[index], y: cursor.y, size, font, color });
        }
      return true;
    };
    row(["#", "名称", "类型", "日期", "时段", "焦段", "要点"], 8.5, FADED);
    let shown = 0;
    for (const [index, stop] of stops.entries()) {
      // 引导词第二版可能是 { id, text, pose }：PDF 只用文字，姿势不画。
      const firstLine = stop.detail?.guidance?.[0];
      const point =
        stop.detail?.composition ??
        (typeof firstLine === "string" ? firstLine : firstLine?.text) ??
        stop.reason ??
        (stop.light?.lit?.length ? "地形见光见详细版" : "光线见详细版");
      const ok = row([
        String(index + 1),
        stop.name.slice(0, 10),
        kindText(stop.kind),
        stop.day.slice(5),
        windowText(stop),
        stop.focal?.length
          ? clip(`${stop.focal[0]}mm`, font, 9, columns[6] - columns[5] - 6).text
          : "—",
        clip(point, font, 9, PAGE.width - MARGIN - columns[6]).text,
      ]);
      if (!ok) break;
      shown += 1;
    }
    if (shown < stops.length)
      text(cursor, `其余 ${stops.length - shown} 个停留点见详细版。`, { size: 8.5, color: FADED });
    // 要点放不下就截短：按 PRD 7.1 在页脚说明，别硬塞。
    if (stops.some((stop) => {
      const firstLine = stop.detail?.guidance?.[0];
      const point =
        stop.detail?.composition ??
        (typeof firstLine === "string" ? firstLine : firstLine?.text) ??
        stop.reason ??
        "";
      return clip(point, font, 9, PAGE.width - MARGIN - columns[6]).clipped;
    }))
      text(cursor, "要点放不下的已截短，完整内容见详细版。", { size: 8.5, color: FADED });

    cursor.y -= 10;
    text(cursor, "光线与天气", { size: 12, gap: 2 });
    rule(cursor, INK, 0.4);
    if (input.sun) {
      const golden = input.sun.golden
        .map((window) => `${clock(window.start)}–${clock(window.end)}`)
        .join("、");
      text(
        cursor,
        `日出 ${clock(input.sun.sunrise)} · 日落 ${clock(input.sun.sunset)} · 金色时刻 ${golden || "无"}`,
        { size: 9 },
      );
    } else text(cursor, "日出 / 日落：未知（没有地点时区）", { size: 9, color: FADED });
    const firstWeather = input.weather?.byStop.flatMap((entry) => entry.hours)[0];
    if (firstWeather)
      text(
        cursor,
        `天气（${localStamp(input.weather?.fetchedAt, input.plan.document.destination?.timezone)} 取）：云量 ${firstWeather.cloud ?? "未知"}% · 降水概率 ${firstWeather.precipProb ?? "未知"}% · 降水 ${firstWeather.precipMm ?? "未知"} mm/h · 风 ${firstWeather.wind ?? "未知"} m/s · ${firstWeather.temp ?? "未知"}°C`,
        { size: 9 },
      );
    else text(cursor, "天气：未知（还没有取到这份计划的预报）", { size: 9, color: FADED });

    const gear = input.plan.document.gear
      .map((item) => {
        const data = item.data as { name: string; focal?: [number, number] };
        return data.focal ? `${data.name}（${data.focal[0]}–${data.focal[1]}mm）` : data.name;
      })
      .join("、");
    text(cursor, `装备：${gear || "未知（还没有在计划里选器材）"}`, { size: 9, gap: 0 });
  } else {
    // ── 详细版：总览 + 每个停留点一页 + 末页 ────────────────────
    const overview = newPage();
    header(overview);
    await image(overview, input.snapshots.get("overview"), 250);
    const feel = input.plan.document.feel;
    text(overview, "想要的感觉", { size: 12, gap: 2 });
    rule(overview, INK, 0.4);
    if (feel?.observations?.length) {
      for (const observation of feel.observations)
        text(overview, `· ${observation.text}`, { size: 9 });
      for (const guess of feel.guesses ?? [])
        text(overview, `· 推测 · ${guess.text}`, { size: 9, color: FADED });
    } else text(overview, "未知（还没有记下参考图的感觉）", { size: 9, color: FADED });

    for (const [index, stop] of stops.entries()) {
      const cursor = newPage();
      /** 这一点的内容超过一页时续到下一页：页眉写明是哪个点的续页，不丢内容。 */
      const continued = () => {
        const page = doc.addPage([PAGE.width, PAGE.height]);
        pages.push(page);
        cursor.page = page;
        cursor.y = PAGE.height - MARGIN;
        const heading = `${index + 1}. ${stop.name}（续）`;
        emit(heading);
        if (!input.dryRun) page.drawText(heading, { x: MARGIN, y: cursor.y - 12, size: 10, font, color: FADED });
        cursor.y -= 22;
        return true;
      };
      const flow = (value: string, options: Record<string, unknown> = {}): boolean =>
        text(cursor, value, { ...options, overflow: continued } as never);
      const guidance = (body: string, pose: string | null) =>
        guidanceRow(cursor, body, pose, { overflow: continued });
      flow( `${index + 1}. ${stop.name}`, { size: 16, gap: 2 });
      rule(cursor, RHINE_ORANGE, 1.2);
      await image(cursor, input.snapshots.get(stop.id), 210);
      flow(
        `类型：${kindText(stop.kind)} · 日期：${stop.day} · 时段：${windowText(stop)}${stop.facing !== undefined ? ` · 朝向 ${stop.facing}°` : ""}`,
        { size: 9.5, gap: 4 },
      );

      flow( "光线", { size: 11, gap: 1 });
      if (stop.light?.lit?.length)
        flow( `地形见光：${stop.light.lit.map((window) => `${clock(window.start)}–${clock(window.end)}`).join("、")}`, { size: 9 });
      else
        flow( "地形见光：未知（没有高程数据，只有天文时段）", { size: 9, color: FADED });
      flow( stop.light?.basis ? `计算依据：${stop.light.basis.dem} · 半径 ${stop.light.basis.radiusKm}km` : "计算依据：无", {
        size: 8.5,
        color: FADED,
      });

      if (stop.detail?.composition) flow( `构图：${stop.detail.composition}`, { size: 9.5 });
      if (stop.focal?.length) flow( `焦段：${stop.focal[0]}–${stop.focal[stop.focal.length - 1]}mm`, { size: 9.5 });

      // 引导词：每行前面画姿势小人（有姿势才画），没有字段就整块不出现。
      if (stop.detail?.guidance?.length) {
        flow( "引导词", { size: 11, gap: 1 });
        // 不再截到 6 条：写多少出多少，超过一页就续页（极端长的时候留个保险上限）。
        for (const line of stop.detail.guidance.slice(0, 60)) {
          const body = typeof line === "string" ? line : line.text;
          const pose = typeof line === "string" ? null : line.pose;
          if (!body) continue;
          // 姿势名放在文字开头（小人只是示意，别让读者去猜）
          if (!guidance(pose ? `${POSE_LABEL[pose]} ${body}` : body, pose)) break;
        }
        if (stop.detail.guidance.length > 60)
          flow(`另有 ${stop.detail.guidance.length - 60} 条引导词没排进计划书，见页面。`, { size: 9, color: FADED });
      }

      // 参数行：建议起点，未知写「—」，后面带机身 + 镜头。
      if (stop.detail?.settings) {
        const settings = stop.detail.settings;
        const mm = settings.focalMm !== null ? `${settings.focalMm}mm` : "—";
        const aperture = settings.aperture !== null ? `f/${settings.aperture}` : "—";
        const shutter =
          settings.shutterS === null
            ? "—"
            : settings.shutterS >= 1
              ? `${settings.shutterS}s`
              : `1/${Math.round(1 / settings.shutterS)}s`;
        const iso = settings.iso !== null ? `ISO ${settings.iso}` : "—";
        const names = gearNamesOf(settings, input.plan.document.gear);
        const gear = [names.body, names.lens].filter(Boolean).join(" + ");
        flow( "建议起点", { size: 11, gap: 1 });
        flow( `${mm} · ${aperture} · ${shutter} · ${iso}${gear ? ` · ${gear}` : ""}`, { size: 9.5 });
      }

      // 构图框：按画幅画 3:2 / 2:3，加三分线、主体框、地平线；没有 frame 就不画。
      if (stop.detail?.frame) {
        const frame = stop.detail.frame;
        const landscape = frame.orientation === "landscape";
        const boxW = landscape ? 168 : 112;
        const boxH = landscape ? 112 : 168;
        if (cursor.y - boxH - 26 <= MARGIN + 20) continued();
        {
          flow( `构图框（${landscape ? "横 3:2" : "竖 2:3"}）`, { size: 11, gap: 1 });
          const left = MARGIN;
          const top = cursor.y - 4;
          const bottom = top - boxH;
          if (!input.dryRun) {
            cursor.page.drawRectangle({
              x: left,
              y: bottom,
              width: boxW,
              height: boxH,
              borderColor: INK,
              borderWidth: 0.8,
            });
            for (const part of [1 / 3, 2 / 3]) {
              cursor.page.drawLine({
                start: { x: left + boxW * part, y: bottom },
                end: { x: left + boxW * part, y: top },
                thickness: 0.3,
                color: FADED,
              });
              cursor.page.drawLine({
                start: { x: left, y: bottom + boxH * part },
                end: { x: left + boxW, y: top - boxH * (1 - part) },
                thickness: 0.3,
                color: FADED,
              });
            }
            if (frame.subject) {
              const subject = frame.subject;
              cursor.page.drawRectangle({
                x: left + (subject.x - subject.w / 2) * boxW,
                y: bottom + (1 - subject.y - subject.h / 2) * boxH,
                width: subject.w * boxW,
                height: subject.h * boxH,
                borderColor: RHINE_ORANGE,
                borderWidth: 1.2,
                opacity: 0,
                borderOpacity: 1,
              });
            }
            if (frame.horizon !== null) {
              const y = bottom + (1 - frame.horizon) * boxH;
              cursor.page.drawLine({
                start: { x: left - 4, y },
                end: { x: left + boxW + 4, y },
                thickness: 1,
                color: RHINE_ORANGE,
                dashArray: [3, 2],
              });
            }
          }
          cursor.y = bottom - 12;
        }
      }

      // 受光提示框：机位 / 模特分两行，写此刻状态、下一次见光、未知原因。
      if (stop.light2) {
        const reference = stop.window?.start ? Date.parse(stop.window.start) : input.generatedAt.getTime();
        flow( "受光（已知数据下的估算）", { size: 11, gap: 1 });
        for (const [label, entry] of [
          ["机位", stop.light2.camera],
          ["模特", stop.light2.subject],
        ] as const) {
          if (!entry) continue;
          const detail = lightTextOf(entry, reference);
          flow(
            `${label}：${detail.label} · ${detail.when}${detail.assumed ? ` · ${detail.assumed}` : ""}${detail.reason ? ` · ${detail.reason}` : ""}`,
            { size: 9 },
          );
        }
        const missing = [...new Set([...stop.light2.camera.missing, ...(stop.light2.subject?.missing ?? [])])];
        if (missing.length) flow( `缺项：${missing.slice(0, 3).join("；")}`, { size: 8.5, color: FADED });
      }
      if (stop.detail?.outfit)
        flow(
          `服饰：${[stop.detail.outfit.palette?.join(" / "), stop.detail.outfit.notes].filter(Boolean).join(" · ") || "未知"}`,
          { size: 9.5 },
        );

      const refs = input.refs.filter((ref) => stop.refs.includes(ref.id) || ref.stopId === stop.id).slice(0, 3);
      if (refs.length) {
        flow( "参考图", { size: 11, gap: 1 });
        for (const ref of refs) {
          const bytes = input.refImages.get(ref.id);
          const png = bytes ? await doc.embedPng(bytes).catch(() => null) : null;
          if (png) {
            const scale = Math.min(110 / png.width, 110 / png.height);
            cursor.y -= png.height * scale;
            cursor.page.drawImage(png, {
              x: MARGIN,
              y: cursor.y,
              width: png.width * scale,
              height: png.height * scale,
            });
            cursor.y -= 2;
          }
          flow(
            `[${ref.kind === "same-spot" ? "该机位实拍" : "风格参考"}] ${ref.author ?? "作者未知"} · ${ref.platform ?? "平台未知"} · ${ref.page?.url ?? "无原网页"}${png ? "" : " · 没拿到图，只有来源"}`,
            { size: 7.5, color: FADED, gap: 3 },
          );
        }
      }

      if (Array.isArray(stop.detail?.rules) && stop.detail.rules.length)
        flow(
          `规定：${stop.detail.rules.map((entry) => entry.text + (entry.source?.name ? `（${entry.source.name}）` : "")).join("；")}`,
          { size: 9.5 },
        );
      else flow( "规定：未知", { size: 9.5, color: FADED });
      flow( `雨天备选：${stop.detail?.fallback ?? "未知"}`, { size: 9.5 });
    }

    const last = newPage();
    text(last, "天气预案 · 装备 · 来源", { size: 15, gap: 2 });
    rule(last, RHINE_ORANGE, 1.2);
    text(last, `预报获取时间：${localStamp(input.weather?.fetchedAt, input.plan.document.destination?.timezone)}（当地）`, { size: 9, color: FADED, gap: 4 });
    for (const [index, stop] of stops.entries()) {
      const hours = input.weather?.byStop.find((entry) => entry.stopId === stop.id)?.hours ?? [];
      const slice = hours.slice(0, 4);
      text(
        last,
        `${index + 1}. ${stop.name}（${windowText(stop)}）：${
          slice.length
            ? slice
                .map(
                  (hour) =>
                    `${clock(hour.at)} 云${hour.cloud ?? "未知"}% 降水${hour.precipProb ?? "未知"}%/${hour.precipMm ?? "未知"}mm 风${hour.wind ?? "未知"}m/s ${hour.temp ?? "未知"}°C`,
                )
                .join("；")
            : "未知（没有这份计划的预报）"
        }`,
        { size: 8.5 },
      );
    }
    const gear = input.plan.document.gear.map((item) => {
      const data = item.data as { name: string; focal?: [number, number] };
      return data.focal ? `${data.name}（${data.focal[0]}–${data.focal[1]}mm）` : data.name;
    });
    text(last, `装备：${gear.length ? gear.join("、") : "未知"}`, { size: 9.5, gap: 4 });
    text(last, "参考来源", { size: 11, gap: 1 });
    if (!input.refs.length) text(last, "无", { size: 9, color: FADED });
    for (const ref of input.refs)
      text(
        last,
        `· ${ref.page?.url ?? "无原网页"}${ref.author ? " · " + ref.author : ""}${ref.platform ? " · " + ref.platform : ""}${ref.image ? "" : "（没拿到图，只有来源）"}`,
        { size: 8.5 },
      );
  }

  // ── 页脚：计划名 · 第 N 版 · 生成时间 · 页码 ──────────────────
  pages.forEach((page, index) => {
    const footer = `${title} · 第 ${input.version} 版 · ${stampText(input.generatedAt)} · ${index + 1}/${pages.length}`;
    page.drawLine({
      start: { x: MARGIN, y: MARGIN - 8 },
      end: { x: PAGE.width - MARGIN, y: MARGIN - 8 },
      thickness: 0.4,
      color: FADED,
    });
    emit(footer);
    if (!input.dryRun) page.drawText(footer, { x: MARGIN, y: MARGIN - 20, size: 7.5, font, color: FADED });
  });

  return doc.save();
}

/** 给页面用的素材清单：这一版还缺哪几张快照。 */
export function missingSnapshots(
  plan: StoredPlan,
  variant: BookVariant,
  available: Set<string>,
): string[] {
  return requiredSnapshotKeys(plan, variant).filter((key) => !available.has(key));
}

/** 详细版每页最多容纳的参考图（契约：最多 3 张）。 */
export const MAX_REFS_PER_STOP = 3;

/**
 * 生成计划书 PDF：先空跑一遍收集这份文档用到的字符，用 harfbuzz 把字体裁到这些字，
 * 再正式渲染并整份嵌入。这样既不会掉字形（pdf-lib 自带的子集化对大字体会丢），
 * 体积也保持在几十 KB。
 */
export async function renderBookPdf(input: BookInput): Promise<Uint8Array> {
  const chars = new Set<string>();
  collector = (text) => {
    for (const ch of text) chars.add(ch);
  };
  try {
    await buildBookPdf({ ...input, dryRun: true });
  } finally {
    collector = null;
  }
  const text = [...chars].join("");
  try {
    const subset = await subsetFont(input.fontBytes, text, { targetFormat: "truetype" });
    return await buildBookPdf({ ...input, fontBytes: subset });
  } catch (error) {
    // 裁剪失败就退回整份嵌入（字体有 10 MB，宁可大一点也别丢字）。
    console.error(
      JSON.stringify({
        code: "PDF_FONT_SUBSET_FAILED",
        message: String((error as Error)?.message ?? error).slice(0, 200),
      }),
    );
    return buildBookPdf({ ...input });
  }
}
