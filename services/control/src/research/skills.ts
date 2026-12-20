/**
 * 研究台 /Skill 模板（55a §3）。
 *
 * 5 个内置模板只读；用户自建 Skill 存在 research_skill 表：
 * 名称 NFKC / trim / 英文小写，只允许汉字、字母、数字、_、- 共 1–32 字；
 * 内置重名 409，内置改删 403；PUT 整体替换、slug 不变、revision CAS +1；
 * DELETE 软删，重建同名复活并递增 revision。
 */
import type pg from "pg";
import type { Research } from "@reinlab/contracts";
import { ApiFailure } from "../api/errors";
import type { Database } from "../db/database";

export type ResearchSkill = Research.Skill;
export type SkillTemplate = Research.Template;

type SkillMode = Research.Mode;

type BuiltinSkill = SkillTemplate & { slug: string; formatLabel: string };

const BUILTIN_LIST: readonly BuiltinSkill[] = Object.freeze([
  Object.freeze({
    slug: "提案",
    formatLabel: "提案",
    mode: "discovery" as const,
    sections: Object.freeze(["案由", "现实问题", "建议", "实施与评估"]) as unknown as string[],
    style: "公文，逐条可办",
    lenses: Object.freeze(["法规效力", "部委权责", "技术和成本"]) as unknown as string[],
    sample: "建议由〔部门〕牵头，在〔场景〕试点，以〔指标〕验收。",
  }),
  Object.freeze({
    slug: "调研报告",
    formatLabel: "调研报告",
    mode: "discovery" as const,
    sections: Object.freeze(["摘要", "范围与方法", "发现", "建议"]) as unknown as string[],
    style: "结论先行，比较表",
    lenses: Object.freeze(["样本偏差", "时效", "反例"]) as unknown as string[],
    sample: "方案｜适用条件｜一手依据｜风险",
  }),
  Object.freeze({
    slug: "开题报告",
    formatLabel: "开题报告",
    mode: "discovery" as const,
    sections: Object.freeze(["问题", "文献", "假设", "方法", "进度"]) as unknown as string[],
    style: "学术，可证伪",
    lenses: Object.freeze(["查新", "数据可得性", "对照"]) as unknown as string[],
    sample: "H1〔假设〕，以〔对照〕检验。",
  }),
  Object.freeze({
    slug: "决策备忘录",
    formatLabel: "决策备忘录",
    mode: "discovery" as const,
    sections: Object.freeze(["决策请求", "备选", "取舍", "行动"]) as unknown as string[],
    style: "短句，明确取舍",
    lenses: Object.freeze(["机会成本", "敏感性", "退出条件"]) as unknown as string[],
    sample: "首选〔A〕，若〔阈值〕触发则改选〔B〕。",
  }),
  Object.freeze({
    slug: "事实核查",
    formatLabel: "事实核查",
    mode: "audit" as const,
    sections: Object.freeze(["原说法", "出处", "正反证据", "判定"]) as unknown as string[],
    style: "逐条限定范围",
    lenses: Object.freeze(["原文", "时间", "语境", "反证"]) as unknown as string[],
    sample: "主张｜原始出处｜反例｜可信边界",
  }),
]);

/** 只读内置数组（顺序即列表展示顺序）。 */
export const BUILTIN_SKILLS: readonly ResearchSkill[] = Object.freeze(
  BUILTIN_LIST.map((entry) =>
    Object.freeze({
      slug: entry.slug,
      formatLabel: entry.formatLabel,
      sections: [...entry.sections],
      style: entry.style,
      lenses: [...entry.lenses],
      sample: entry.sample,
      mode: entry.mode,
      builtin: true,
      revision: 1,
    }),
  ),
);

export const builtinSkills = BUILTIN_SKILLS;
export const BUILTIN_SKILL_SLUGS: readonly string[] = Object.freeze(
  BUILTIN_LIST.map((entry) => entry.slug),
);

export type DbLike = Database | pg.PoolClient;

const isClient = (value: unknown): value is pg.PoolClient =>
  Boolean(value) && typeof (value as { query?: unknown }).query === "function";

async function withDb<T>(
  dbOrClient: DbLike,
  account: string,
  work: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  if (isClient(dbOrClient)) return work(dbOrClient);
  return dbOrClient.withAccount(account, work);
}

function cloneSkill<T extends ResearchSkill>(skill: T): T {
  return {
    ...skill,
    sections: [...skill.sections],
    lenses: [...skill.lenses],
  };
}

function builtinSkillOf(slug: string): ResearchSkill | null {
  const found = BUILTIN_SKILLS.find((entry) => entry.slug === slug);
  return found ? cloneSkill(found) : null;
}

/** 自建 Skill 名称规范化：NFKC、trim、英文小写。 */
export function normalizeSkillSlug(raw: unknown): string {
  return typeof raw === "string" ? raw.normalize("NFKC").trim().toLowerCase() : "";
}

const CUSTOM_SLUG_RE = /^[\p{Script=Han}\p{Letter}\p{Number}_-]{1,32}$/u;

export function isValidCustomSkillSlug(slug: string): boolean {
  if (BUILTIN_SKILL_SLUGS.includes(slug)) return false;
  if (!CUSTOM_SLUG_RE.test(slug)) return false;
  // 只允许汉字、字母（规范化后已小写）、数字、_、-。
  return [...slug].every((ch) => /[\p{Script=Han}a-z0-9_-]/u.test(ch));
}

/** 兼容 `/提案` 这类带斜杠的只读查询：仅内置名允许忽略一个前导斜杠。 */
function normalizeLookupSlug(raw: unknown): { slug: string; builtinSlug?: string } {
  const normalized = normalizeSkillSlug(raw);
  if (BUILTIN_SKILL_SLUGS.includes(normalized)) return { slug: normalized, builtinSlug: normalized };
  if (normalized.startsWith("/")) {
    const stripped = normalized.slice(1);
    if (BUILTIN_SKILL_SLUGS.includes(stripped))
      return { slug: stripped, builtinSlug: stripped };
  }
  return { slug: normalized };
}

function stringList(value: unknown, field: string, min: number, max: number): string[] {
  if (!Array.isArray(value))
    throw new ApiFailure("INVALID_INPUT", 400, `${field} 必须是字符串数组。`);
  if (value.length < min || value.length > max)
    throw new ApiFailure("INVALID_INPUT", 400, `${field} 需要 ${min}–${max} 项。`);
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.trim() === "")
      throw new ApiFailure("INVALID_INPUT", 400, `${field} 每一项都必须是非空字符串。`);
    if (item.length > 200)
      throw new ApiFailure("INVALID_INPUT", 400, `${field} 每一项不能超过 200 字。`);
    out.push(item.trim());
  }
  return out;
}

/** 校验并规范化模板输入（不含 slug / revision）。 */
export function validateSkillTemplate(input: unknown): Omit<SkillTemplate, "slug"> {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new ApiFailure("INVALID_INPUT", 400, "Skill 模板必须是对象。");
  const raw = input as Record<string, unknown>;
  const formatLabel = typeof raw.formatLabel === "string" ? raw.formatLabel.trim() : "";
  if (!formatLabel) throw new ApiFailure("INVALID_INPUT", 400, "formatLabel 不能为空。");
  if (formatLabel.length > 80)
    throw new ApiFailure("INVALID_INPUT", 400, "formatLabel 不能超过 80 字。");
  const sections = stringList(raw.sections, "sections", 1, 16);
  const lenses = stringList(raw.lenses ?? [], "lenses", 0, 16);
  const style = typeof raw.style === "string" ? raw.style.trim() : "";
  if (typeof raw.style !== "string")
    throw new ApiFailure("INVALID_INPUT", 400, "style 必须是字符串。");
  if (style.length > 2000)
    throw new ApiFailure("INVALID_INPUT", 400, "style 不能超过 2000 字。");
  const sample = typeof raw.sample === "string" ? raw.sample.trim() : "";
  if (typeof raw.sample !== "string")
    throw new ApiFailure("INVALID_INPUT", 400, "sample 必须是字符串。");
  if (sample.length > 20_000)
    throw new ApiFailure("INVALID_INPUT", 400, "sample 不能超过 20000 字。");
  const mode = raw.mode;
  if (mode !== "discovery" && mode !== "audit" && mode !== "supplement")
    throw new ApiFailure("INVALID_INPUT", 400, "mode 只能是 discovery / audit / supplement。");
  return {
    formatLabel,
    sections,
    style,
    lenses,
    sample,
    mode: mode as SkillMode,
  };
}

function parseJsonArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function skillOfRow(row: Record<string, unknown>): ResearchSkill {
  return {
    slug: String(row.slug),
    formatLabel: String(row.format_label ?? row.formatLabel ?? row.slug),
    sections: parseJsonArray(row.sections).map(String),
    style: String(row.style ?? ""),
    lenses: parseJsonArray(row.lenses).map(String),
    sample: String(row.sample ?? ""),
    mode: String(row.mode) as SkillMode,
    builtin: false,
    revision: Number(row.revision ?? 1),
  };
}

function getBuiltin(rawSlug: unknown): ResearchSkill | null {
  const normalized = normalizeSkillSlug(rawSlug);
  const direct = builtinSkillOf(normalized);
  if (direct) return direct;
  if (normalized.startsWith("/")) {
    const stripped = builtinSkillOf(normalized.slice(1));
    if (stripped) return stripped;
  }
  return null;
}

export async function listSkills(
  dbOrClient: DbLike,
  account: string,
): Promise<{ items: ResearchSkill[] }> {
  const custom = await withDb(dbOrClient, account, async (client) => {
    const rows = (
      await client.query(
        `select * from research_skill
          where account_id=$1 and deleted_at is null
          order by updated_at asc, slug asc`,
        [account],
      )
    ).rows as Array<Record<string, unknown>>;
    return rows.map(skillOfRow);
  });
  return {
    items: [...BUILTIN_SKILLS.map(cloneSkill), ...custom],
  };
}

export async function getSkill(
  dbOrClient: DbLike,
  account: string,
  rawSlug: unknown,
): Promise<ResearchSkill> {
  const builtin = getBuiltin(rawSlug);
  if (builtin) return builtin;
  const { slug } = normalizeLookupSlug(rawSlug);
  if (!slug) throw new ApiFailure("RESOURCE_NOT_FOUND", 404, "Skill 不存在。");
  const skill = await withDb(dbOrClient, account, async (client) => {
    const row = (
      await client.query(
        `select * from research_skill
          where account_id=$1 and slug=$2 and deleted_at is null`,
        [account, slug],
      )
    ).rows[0] as Record<string, unknown> | undefined;
    return row ? skillOfRow(row) : null;
  });
  if (!skill) throw new ApiFailure("RESOURCE_NOT_FOUND", 404, "Skill 不存在。");
  return skill;
}

export async function createSkill(
  dbOrClient: DbLike,
  account: string,
  input: Partial<SkillTemplate> & { slug?: unknown },
): Promise<ResearchSkill> {
  const rawSlug = input?.slug;
  if (typeof rawSlug !== "string")
    throw new ApiFailure("INVALID_INPUT", 400, "需要提供 Skill 名称 slug。");
  const slug = normalizeSkillSlug(rawSlug);
  if (BUILTIN_SKILL_SLUGS.includes(slug))
    throw new ApiFailure("SKILL_EXISTS", 409, "内置 Skill 重名，请换一个名称。");
  if (!isValidCustomSkillSlug(slug))
    throw new ApiFailure(
      "INVALID_INPUT",
      400,
      "Skill 名称只允许汉字、字母、数字、_、-，长度 1–32 字。",
    );
  const template = validateSkillTemplate({ ...input, slug });
  return withDb(dbOrClient, account, async (client) => {
    const existing = (
      await client.query(
        `select * from research_skill where account_id=$1 and slug=$2 for update`,
        [account, slug],
      )
    ).rows[0] as Record<string, unknown> | undefined;
    if (existing) {
      if (existing.deleted_at === null || existing.deleted_at === undefined)
        throw new ApiFailure("SKILL_EXISTS", 409, "同名 Skill 已存在。");
      const updated = (
        await client.query(
          `update research_skill
              set format_label=$3, style=$4, sections=$5::jsonb, lenses=$6::jsonb,
                  sample=$7, mode=$8, revision=revision+1, deleted_at=null, updated_at=now()
            where account_id=$1 and slug=$2
            returning *`,
          [
            account,
            slug,
            template.formatLabel,
            template.style,
            JSON.stringify(template.sections),
            JSON.stringify(template.lenses),
            template.sample,
            template.mode,
          ],
        )
      ).rows[0] as Record<string, unknown>;
      return skillOfRow(updated);
    }
    const inserted = (
      await client.query(
        `insert into research_skill(
           account_id, slug, format_label, style, sections, lenses, sample, mode, revision
         ) values($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7,$8,1)
         returning *`,
        [
          account,
          slug,
          template.formatLabel,
          template.style,
          JSON.stringify(template.sections),
          JSON.stringify(template.lenses),
          template.sample,
          template.mode,
        ],
      )
    ).rows[0] as Record<string, unknown>;
    return skillOfRow(inserted);
  });
}

export async function updateSkill(
  dbOrClient: DbLike,
  account: string,
  rawSlug: unknown,
  input: Partial<SkillTemplate> & { revision?: unknown },
): Promise<ResearchSkill> {
  const builtin = getBuiltin(rawSlug);
  if (builtin)
    throw new ApiFailure("SKILL_READ_ONLY", 403, "内置 Skill 只读，不能修改。");
  const { slug } = normalizeLookupSlug(rawSlug);
  if (!slug || !CUSTOM_SLUG_RE.test(slug))
    throw new ApiFailure("RESOURCE_NOT_FOUND", 404, "Skill 不存在。");
  const template = validateSkillTemplate(input);
  const revision = Number(input?.revision);
  if (!Number.isSafeInteger(revision) || revision < 1)
    throw new ApiFailure("INVALID_INPUT", 400, "需要提供有效的 revision。");
  return withDb(dbOrClient, account, async (client) => {
    const row = (
      await client.query(
        `select * from research_skill
          where account_id=$1 and slug=$2 and deleted_at is null for update`,
        [account, slug],
      )
    ).rows[0] as Record<string, unknown> | undefined;
    if (!row) throw new ApiFailure("RESOURCE_NOT_FOUND", 404, "Skill 不存在。");
    const latest = skillOfRow(row);
    if (Number(row.revision) !== revision)
      throw new ApiFailure("STALE_REVISION", 409, "Skill 已被更新，请用最新版本再改。", {
        latest: latest.revision,
      });
    const updated = (
      await client.query(
        `update research_skill
            set format_label=$3, style=$4, sections=$5::jsonb, lenses=$6::jsonb,
                sample=$7, mode=$8, revision=revision+1, updated_at=now()
          where account_id=$1 and slug=$2 and revision=$9
          returning *`,
        [
          account,
          slug,
          template.formatLabel,
          template.style,
          JSON.stringify(template.sections),
          JSON.stringify(template.lenses),
          template.sample,
          template.mode,
          revision,
        ],
      )
    ).rows[0] as Record<string, unknown> | undefined;
    if (!updated) {
      const current = (
        await client.query(
          `select * from research_skill where account_id=$1 and slug=$2 and deleted_at is null`,
          [account, slug],
        )
      ).rows[0] as Record<string, unknown> | undefined;
      throw new ApiFailure("STALE_REVISION", 409, "Skill 已被更新，请用最新版本再改。", {
        latest: current ? skillOfRow(current).revision : null,
      });
    }
    return skillOfRow(updated);
  });
}

export async function deleteSkill(
  dbOrClient: DbLike,
  account: string,
  rawSlug: unknown,
  input: { revision?: unknown } | number,
): Promise<{ deleted: true }> {
  const builtin = getBuiltin(rawSlug);
  if (builtin)
    throw new ApiFailure("SKILL_READ_ONLY", 403, "内置 Skill 只读，不能删除。");
  const { slug } = normalizeLookupSlug(rawSlug);
  if (!slug || !CUSTOM_SLUG_RE.test(slug))
    throw new ApiFailure("RESOURCE_NOT_FOUND", 404, "Skill 不存在。");
  const revision = Number(
    typeof input === "number" ? input : (input as { revision?: unknown } | null)?.revision,
  );
  if (!Number.isSafeInteger(revision) || revision < 1)
    throw new ApiFailure("INVALID_INPUT", 400, "需要提供有效的 revision。");
  return withDb(dbOrClient, account, async (client) => {
    const row = (
      await client.query(
        `select * from research_skill
          where account_id=$1 and slug=$2 and deleted_at is null for update`,
        [account, slug],
      )
    ).rows[0] as Record<string, unknown> | undefined;
    if (!row) throw new ApiFailure("RESOURCE_NOT_FOUND", 404, "Skill 不存在。");
    if (Number(row.revision) !== revision)
      throw new ApiFailure("STALE_REVISION", 409, "Skill 已被更新，请用最新版本再删。", {
        latest: Number(row.revision),
      });
    await client.query(
      `update research_skill set deleted_at=now(), updated_at=now()
        where account_id=$1 and slug=$2 and revision=$3`,
      [account, slug, revision],
    );
    return { deleted: true as const };
  });
}
