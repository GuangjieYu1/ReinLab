/**
 * 56 · AUTO 常驻调度：纯 TS、零第三方依赖的 5 段 UTC Cron 解析与槽位计算。
 *
 * 只接受标准 5 段（分 / 时 / 日 / 月 / 周），最小分辨率 1 分钟；不接收 6 段秒字段。
 * 日与周同时受限时采用标准 cron 的 OR 语义，只受限一个时使用 AND 语义。
 */

export type CronSpec = {
  raw: string;
  minutes: number[];
  hours: number[];
  daysOfMonth: number[];
  months: number[];
  daysOfWeek: number[];
  domRestricted: boolean;
  dowRestricted: boolean;
};

export type CronValidation = { ok: true; spec: CronSpec } | { ok: false; error: string };

const MONTH_NAMES: Record<string, number> = {
  JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6,
  JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12,
};
const DOW_NAMES: Record<string, number> = {
  SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6,
};

function parseValue(
  raw: string,
  min: number,
  max: number,
  names?: Record<string, number>,
): number | null {
  const token = raw.trim().toUpperCase();
  if (token === "") return null;
  if (names && names[token] !== undefined) return names[token]!;
  if (!/^\d+$/.test(token)) return null;
  const value = Number(token);
  if (!Number.isInteger(value) || value < min || value > max) return null;
  return value;
}

function parseField(
  field: string,
  min: number,
  max: number,
  names?: Record<string, number>,
  normalize?: (value: number) => number,
): { values: number[]; wildcard: boolean } | null {
  const wildcard = field === "*";
  const values = new Set<number>();
  for (const part of field.split(",")) {
    if (part === "") return null;
    const [rangePart, stepPart, ...rest] = part.split("/");
    if (rest.length > 0 || !rangePart) return null;
    let step = 1;
    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart)) return null;
      step = Number(stepPart);
      if (!Number.isInteger(step) || step < 1) return null;
    }
    let start: number;
    let end: number;
    if (rangePart === "*") {
      start = min;
      end = max;
    } else if (rangePart.includes("-")) {
      const pieces = rangePart.split("-");
      if (pieces.length !== 2) return null;
      const a = parseValue(pieces[0]!, min, max, names);
      const b = parseValue(pieces[1]!, min, max, names);
      if (a === null || b === null || a > b) return null;
      start = a;
      end = b;
    } else {
      const value = parseValue(rangePart, min, max, names);
      if (value === null) return null;
      start = value;
      // "5/2" 在标准 cron 里表示从 5 起到字段上界每 2 一步。
      end = stepPart !== undefined ? max : value;
    }
    for (let value = start; value <= end; value += step) {
      const normalized = normalize ? normalize(value) : value;
      values.add(normalized);
    }
  }
  if (!values.size) return null;
  return {
    values: [...values].sort((a, b) => a - b),
    wildcard,
  };
}

export function parseCronUtc(expression: string): CronValidation {
  if (typeof expression !== "string") return { ok: false, error: "Cron 表达式必须是字符串。" };
  const raw = expression.trim();
  if (!raw) return { ok: false, error: "Cron 表达式不能为空。" };
  if (/[\r\n\t]/.test(raw)) return { ok: false, error: "Cron 表达式不能包含控制字符。" };
  const fields = raw.split(/\s+/);
  if (fields.length !== 5)
    return {
      ok: false,
      error: "只接受标准 5 段 UTC Cron（分 时 日 月 周），最小步长 1 分钟，不支持秒字段。",
    };
  const minutes = parseField(fields[0]!, 0, 59);
  const hours = parseField(fields[1]!, 0, 23);
  const daysOfMonth = parseField(fields[2]!, 1, 31);
  const months = parseField(fields[3]!, 1, 12, MONTH_NAMES);
  const daysOfWeek = parseField(fields[4]!, 0, 7, DOW_NAMES, (v) => (v === 7 ? 0 : v));
  if (!minutes || !hours || !daysOfMonth || !months || !daysOfWeek) {
    const label =
      !minutes ? "分钟" : !hours ? "小时" : !daysOfMonth ? "日" : !months ? "月" : "周";
    return { ok: false, error: `Cron 的${label}字段不合法。` };
  }
  // 日和周的原始字段是否为通配：带步长的 "*" 视为受限（标准 cron 的 OR 语义只在两者都受限时生效）。
  const domRestricted = fields[2] !== "*";
  const dowRestricted = fields[4] !== "*";
  return {
    ok: true,
    spec: {
      raw,
      minutes: minutes.values,
      hours: hours.values,
      daysOfMonth: daysOfMonth.values,
      months: months.values,
      daysOfWeek: daysOfWeek.values,
      domRestricted,
      dowRestricted,
    },
  };
}

export function validateCronUtc(expression: string): { ok: boolean; error?: string } {
  const parsed = parseCronUtc(expression);
  if (!parsed.ok) return { ok: false, error: parsed.error };
  return { ok: true };
}

export function parseCron(expression: string): CronSpec {
  const parsed = parseCronUtc(expression);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.spec;
}

function dayMatches(spec: CronSpec, date: Date): boolean {
  const dom = date.getUTCDate();
  const dow = date.getUTCDay();
  const domOk = spec.daysOfMonth.includes(dom);
  const dowOk = spec.daysOfWeek.includes(dow);
  if (spec.domRestricted && spec.dowRestricted) return domOk || dowOk;
  if (spec.domRestricted) return domOk;
  if (spec.dowRestricted) return dowOk;
  return true;
}

export function cronMatches(expression: string | CronSpec, date: Date): boolean {
  const spec = typeof expression === "string" ? parseCron(expression) : expression;
  if (Number.isNaN(date.getTime())) return false;
  if (date.getUTCSeconds() !== 0 || date.getUTCMilliseconds() !== 0) return false;
  if (!spec.months.includes(date.getUTCMonth() + 1)) return false;
  if (!dayMatches(spec, date)) return false;
  if (!spec.hours.includes(date.getUTCHours())) return false;
  return spec.minutes.includes(date.getUTCMinutes());
}

function nextMinuteFloor(date: Date): Date {
  const ms = Math.floor(date.getTime() / 60_000) * 60_000;
  return new Date(ms + 60_000);
}

/** 严格晚于 after 的下一个 UTC 槽位（秒和毫秒归零）；表达式永不命中返回 null。 */
export function nextCronSlot(expression: string | CronSpec, after: Date): Date | null {
  let spec: CronSpec;
  try {
    spec = typeof expression === "string" ? parseCron(expression) : expression;
  } catch {
    return null;
  }
  if (Number.isNaN(after.getTime())) return null;
  let t = nextMinuteFloor(after);
  const limit = t.getTime() + 5 * 366 * 86_400_000;
  while (t.getTime() <= limit) {
    const month = t.getUTCMonth() + 1;
    if (!spec.months.includes(month)) {
      t = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 1, 0, 0, 0, 0));
      continue;
    }
    if (!dayMatches(spec, t)) {
      t = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate() + 1, 0, 0, 0, 0));
      continue;
    }
    const hour = t.getUTCHours();
    const minute = t.getUTCMinutes();
    if (!spec.hours.includes(hour)) {
      const nextHour = spec.hours.find((h) => h > hour);
      if (nextHour !== undefined)
        t = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate(), nextHour, 0, 0, 0));
      else
        t = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate() + 1, 0, 0, 0, 0));
      continue;
    }
    if (!spec.minutes.includes(minute)) {
      const nextMinute = spec.minutes.find((m) => m > minute);
      if (nextMinute !== undefined)
        t = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate(), hour, nextMinute, 0, 0));
      else
        t = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate(), hour + 1, 0, 0, 0));
      continue;
    }
    return t;
  }
  return null;
}

/** 不晚于 at 的最近一个 UTC 槽位；找不到返回 null。 */
export function latestCronSlotAtOrBefore(expression: string | CronSpec, at: Date): Date | null {
  let spec: CronSpec;
  try {
    spec = typeof expression === "string" ? parseCron(expression) : expression;
  } catch {
    return null;
  }
  if (Number.isNaN(at.getTime())) return null;
  let candidate = new Date(Math.floor(at.getTime() / 60_000) * 60_000);
  const limit = candidate.getTime() - 5 * 366 * 86_400_000;
  while (candidate.getTime() >= limit) {
    if (cronMatches(spec, candidate)) return candidate;
    candidate = new Date(candidate.getTime() - 60_000);
  }
  return null;
}

export function slotKeyOf(date: Date): string {
  return new Date(Math.floor(date.getTime() / 60_000) * 60_000).toISOString();
}

/**
 * 从已排定的首个到期槽位 nextAt 起，列出到 now（含）为止的命中槽位；
 * 为避免极端停机刷爆内存，只保留最近一个与计数。
 */
export function dueSlotsUntil(
  expression: string | CronSpec,
  nextAt: Date,
  now: Date,
  maxScan = 1_000_000,
): { count: number; latest: Date | null } {
  let spec: CronSpec;
  try {
    spec = typeof expression === "string" ? parseCron(expression) : expression;
  } catch {
    return { count: 0, latest: null };
  }
  let cursor = new Date(nextAt.getTime());
  let count = 0;
  let latest: Date | null = null;
  for (let guard = 0; guard < maxScan; guard += 1) {
    if (cursor.getTime() > now.getTime()) break;
    if (cronMatches(spec, cursor)) {
      count += 1;
      latest = new Date(cursor.getTime());
      const next = nextCronSlot(spec, cursor);
      if (!next) break;
      cursor = next;
    } else {
      // nextAt 通常本身就是槽位；若被外部改乱，向前找下一个命中槽位。
      const next = nextCronSlot(spec, cursor);
      if (!next) break;
      cursor = next;
    }
  }
  return { count, latest };
}
