import { createHash } from "node:crypto";
import Ajv, { type ValidateFunction } from "ajv";
import type {
  JsonSchema,
  SwarmAssetKind,
  SwarmContract,
  SwarmJson,
  SwarmPlan,
  SwarmRosterEntry,
  SwarmRoutePlan,
} from "@reinlab/contracts";
import { ApiFailure } from "../api/errors";

/** 契约校验错误：统一收集后一次抛出，字段路径便于调用台定位。 */
export type ContractError = { path: string; message: string };

const ASSET_KINDS: readonly SwarmAssetKind[] = [
  "direct_pdf",
  "git_repo",
  "captioned_video",
  "high_res_image",
  "geo_point",
  "readable_webpage",
];
const REQUIREMENT_COMMON_KEYS = ["id", "kind", "minCount", "maxCount", "dimensionId", "tag"];
const REQUIREMENT_KIND_KEYS: Record<SwarmAssetKind, readonly string[]> = {
  direct_pdf: [],
  git_repo: [],
  captioned_video: ["requireCaptions", "language"],
  high_res_image: ["minWidth", "minHeight", "maxBytes", "maxAspectRatio"],
  geo_point: [],
  readable_webpage: ["minChars"],
};
const MODES = ["discovery", "audit", "supplement"] as const;
const POLICIES = ["autonomous", "confirm_plan"] as const;
const SCHEMA_TYPES = ["object", "array", "string", "number", "integer", "boolean", "null"] as const;

const MAX_SCHEMA_DEPTH = 12;
const MAX_SCHEMA_NODES = 2000;
const MAX_SCHEMA_KEYS = 256;
const MAX_ENUM_VALUES = 512;
const MAX_PATTERN_LENGTH = 240;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "";
const isLibraryKey = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length >= 1 &&
  value.length <= 200 &&
  value === value.trim();
const isPositiveInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

function contractInvalid(errors: ContractError[], message = "契约不合法。"): never {
  throw new ApiFailure("CONTRACT_INVALID", 422, message, { errors });
}

const addError = (errors: ContractError[], path: string, message: string) => {
  errors.push({ path, message });
};

/** 只接受 JSON 值：拒绝 undefined、函数、Symbol、BigInt、NaN/Infinity 与类实例。 */
const collectJsonErrors = (value: unknown, path: string, errors: ContractError[]): void => {
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) addError(errors, path, "数字必须是有限值。");
    return;
  }
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1)
      collectJsonErrors(value[index], `${path}[${index}]`, errors);
    return;
  }
  if (isPlainObject(value)) {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      addError(errors, path, "只接受普通 JSON 对象。");
      return;
    }
    for (const [key, entry] of Object.entries(value))
      collectJsonErrors(entry, `${path}.${key}`, errors);
    return;
  }
  addError(errors, path, "包含不支持的 JSON 值。");
};

const FORMATS: Record<string, RegExp> = {
  uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  date: /^\d{4}-\d{2}-\d{2}$/,
  time: /^\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?$/,
  "date-time": /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/,
  email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
  uri: /^[a-zA-Z][a-zA-Z0-9+.-]*:\S+$/,
  "uri-reference": /^\S+$/,
  hostname: /^(?=.{1,253}$)[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/,
};

/** 允许的关键字：有限深度的 object/array/scalar/enum/required/nullable/数值与长度界限。 */
const ALLOWED_SCHEMA_KEYS = new Set([
  "$schema",
  "$ref",
  "$defs",
  "definitions",
  "type",
  "nullable",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "enum",
  "const",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
  "uniqueItems",
  "minProperties",
  "maxProperties",
  "pattern",
  "format",
  "oneOf",
  "anyOf",
  "allOf",
  "description",
  "title",
  "default",
  "examples",
]);

const DISALLOWED_SCHEMA_KEYS = new Set([
  "$id",
  "$anchor",
  "$dynamicRef",
  "$dynamicAnchor",
  "$recursiveRef",
  "$recursiveAnchor",
  "$vocabulary",
  "$async",
  "$data",
  "$comment",
  "transform",
  "contentEncoding",
  "contentMediaType",
  "contentSchema",
  "if",
  "then",
  "else",
  "not",
  "patternProperties",
  "dependencies",
  "dependentRequired",
  "dependentSchemas",
  "propertyNames",
  "unevaluatedProperties",
  "unevaluatedItems",
  "contains",
  "minContains",
  "maxContains",
  "prefixItems",
  "additionalItems",
  "maxDepth",
  "definitionsRef",
]);

const collectDeliverySchemaErrors = (
  schema: unknown,
  path: string,
  errors: ContractError[],
  state: { depth: number; nodes: number } = { depth: 0, nodes: 0 },
): void => {
  if (state.depth > MAX_SCHEMA_DEPTH) {
    addError(errors, path, `交付 schema 嵌套过深（上限 ${MAX_SCHEMA_DEPTH} 层）。`);
    return;
  }
  state.nodes += 1;
  if (state.nodes > MAX_SCHEMA_NODES) {
    addError(errors, path, `交付 schema 节点过多（上限 ${MAX_SCHEMA_NODES} 个）。`);
    return;
  }
  if (!isPlainObject(schema)) {
    addError(errors, path, "交付 schema 必须是 JSON 对象。");
    return;
  }
  const keys = Object.keys(schema);
  if (keys.length > MAX_SCHEMA_KEYS) {
    addError(errors, path, `交付 schema 字段过多（上限 ${MAX_SCHEMA_KEYS} 个）。`);
    return;
  }
  for (const key of keys) {
    const value = schema[key];
    const keyPath = `${path}.${key}`;
    if (DISALLOWED_SCHEMA_KEYS.has(key)) {
      addError(errors, keyPath, "不支持该关键字（拒绝可执行扩展与远程解析）。");
      continue;
    }
    if (!ALLOWED_SCHEMA_KEYS.has(key)) {
      addError(errors, keyPath, "不支持的 JSON Schema 关键字。");
      continue;
    }
    switch (key) {
      case "$schema":
        if (typeof value !== "string" || value.length > 300)
          addError(errors, keyPath, "$schema 必须是最多 300 字符的字符串。");
        break;
      case "$ref": {
        if (typeof value !== "string" || value.trim() === "")
          addError(errors, keyPath, "$ref 必须是非空字符串。");
        else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value) || value.startsWith("//"))
          addError(errors, keyPath, "拒绝远程 $ref。");
        else if (!/^#\//.test(value))
          addError(errors, keyPath, "只允许本地 JSON Pointer $ref（#/...）。");
        break;
      }
      case "$defs":
      case "definitions":
        if (!isPlainObject(value)) {
          addError(errors, keyPath, "必须是对象。");
          break;
        }
        for (const [name, child] of Object.entries(value)) {
          if (!isNonEmptyString(name) || name.length > 120)
            addError(errors, `${keyPath}.${name}`, "定义名必须非空且不超过 120 字符。");
          collectDeliverySchemaErrors(child, `${keyPath}.${name}`, errors, {
            depth: state.depth + 1,
            nodes: state.nodes,
          });
        }
        break;
      case "type":
        if (typeof value === "string") {
          if (!(SCHEMA_TYPES as readonly string[]).includes(value))
            addError(errors, keyPath, "type 只能是 object/array/string/number/integer/boolean/null。");
        } else if (Array.isArray(value)) {
          if (!value.length) addError(errors, keyPath, "type 数组不能为空。");
          const seen = new Set<string>();
          for (let index = 0; index < value.length; index += 1) {
            const entry = value[index];
            if (typeof entry !== "string" || !(SCHEMA_TYPES as readonly string[]).includes(entry))
              addError(errors, `${keyPath}[${index}]`, "不支持的 type。");
            else if (seen.has(entry)) addError(errors, `${keyPath}[${index}]`, "type 重复。");
            else seen.add(entry);
          }
        } else addError(errors, keyPath, "type 必须是字符串或字符串数组。");
        break;
      case "nullable":
        if (typeof value !== "boolean") addError(errors, keyPath, "nullable 必须是布尔值。");
        break;
      case "properties":
        if (!isPlainObject(value)) {
          addError(errors, keyPath, "properties 必须是对象。");
          break;
        }
        for (const [name, child] of Object.entries(value)) {
          if (name.length === 0) addError(errors, `${keyPath}.${name}`, "属性名不能为空。");
          collectDeliverySchemaErrors(child, `${keyPath}.${name}`, errors, {
            depth: state.depth + 1,
            nodes: state.nodes,
          });
        }
        break;
      case "required":
        if (!Array.isArray(value)) {
          addError(errors, keyPath, "required 必须是字符串数组。");
          break;
        }
        if (value.length > 256) addError(errors, keyPath, "required 过多。");
        {
          const seen = new Set<string>();
          for (let index = 0; index < value.length; index += 1) {
            const entry = value[index];
            if (!isNonEmptyString(entry)) addError(errors, `${keyPath}[${index}]`, "required 项必须是非空字符串。");
            else if (seen.has(entry)) addError(errors, `${keyPath}[${index}]`, "required 重复。");
            else seen.add(entry);
          }
        }
        break;
      case "additionalProperties":
        if (typeof value !== "boolean")
          collectDeliverySchemaErrors(value, keyPath, errors, {
            depth: state.depth + 1,
            nodes: state.nodes,
          });
        break;
      case "items":
        if (Array.isArray(value)) {
          for (let index = 0; index < value.length; index += 1)
            collectDeliverySchemaErrors(value[index], `${keyPath}[${index}]`, errors, {
              depth: state.depth + 1,
              nodes: state.nodes,
            });
        } else {
          collectDeliverySchemaErrors(value, keyPath, errors, {
            depth: state.depth + 1,
            nodes: state.nodes,
          });
        }
        break;
      case "enum":
        if (!Array.isArray(value) || value.length === 0)
          addError(errors, keyPath, "enum 必须是非空数组。");
        else if (value.length > MAX_ENUM_VALUES)
          addError(errors, keyPath, `enum 最多 ${MAX_ENUM_VALUES} 项。`);
        else collectJsonErrors(value, keyPath, errors);
        break;
      case "const":
        collectJsonErrors(value, keyPath, errors);
        break;
      case "minimum":
      case "maximum":
      case "exclusiveMinimum":
      case "exclusiveMaximum":
        if (!isFiniteNumber(value)) addError(errors, keyPath, "必须是有限数字。");
        break;
      case "multipleOf":
        if (!isFiniteNumber(value) || value <= 0) addError(errors, keyPath, "必须是大于 0 的有限数字。");
        break;
      case "minLength":
      case "maxLength":
      case "minItems":
      case "maxItems":
      case "minProperties":
      case "maxProperties":
        if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
          addError(errors, keyPath, "必须是非负整数。");
        break;
      case "uniqueItems":
        if (typeof value !== "boolean") addError(errors, keyPath, "uniqueItems 必须是布尔值。");
        break;
      case "pattern":
        if (typeof value !== "string" || value.length > MAX_PATTERN_LENGTH) {
          addError(errors, keyPath, `pattern 必须是长度不超过 ${MAX_PATTERN_LENGTH} 的字符串。`);
          break;
        }
        try {
          new RegExp(value);
        } catch {
          addError(errors, keyPath, "pattern 不是有效的正则表达式。");
        }
        break;
      case "format":
        if (typeof value !== "string" || !Object.hasOwn(FORMATS, value))
          addError(errors, keyPath, "只允许内置安全 format。");
        break;
      case "oneOf":
      case "anyOf":
      case "allOf":
        if (!Array.isArray(value) || value.length === 0) {
          addError(errors, keyPath, "必须是非空 schema 数组。");
          break;
        }
        for (let index = 0; index < value.length; index += 1)
          collectDeliverySchemaErrors(value[index], `${keyPath}[${index}]`, errors, {
            depth: state.depth + 1,
            nodes: state.nodes,
          });
        break;
      case "description":
      case "title":
        if (typeof value !== "string") addError(errors, keyPath, "必须是字符串。");
        else if (value.length > 4000) addError(errors, keyPath, "字符串过长。");
        break;
      case "default":
        collectJsonErrors(value, keyPath, errors);
        break;
      case "examples":
        if (!Array.isArray(value)) addError(errors, keyPath, "examples 必须是数组。");
        else collectJsonErrors(value, keyPath, errors);
        break;
    }
  }
  // 成对的上下界：避免 schema 自身矛盾。
  const pair = (minKey: string, maxKey: string) => {
    const min = schema[minKey];
    const max = schema[maxKey];
    if (typeof min === "number" && typeof max === "number" && min > max)
      addError(errors, path, `${minKey} 不能大于 ${maxKey}。`);
  };
  pair("minLength", "maxLength");
  pair("minItems", "maxItems");
  pair("minProperties", "maxProperties");
  if (
    typeof schema.minimum === "number" &&
    typeof schema.maximum === "number" &&
    schema.minimum > schema.maximum
  )
    addError(errors, path, "minimum 不能大于 maximum。");
};

/**
 * 用 control 已有的 Ajv 校验本地交付 schema 并返回编译后的校验器。
 * 只允许有限深度的 object/array/scalar/enum/required/nullable/数值与长度界限；
 * 拒绝远程 $ref、可执行扩展与未知关键字。
 */
export function validateDeliverySchema(schema: unknown): ValidateFunction {
  const errors: ContractError[] = [];
  collectDeliverySchemaErrors(schema, "deliverySchema", errors);
  if (errors.length) contractInvalid(errors, "交付 schema 不合法。");
  const ajv = new Ajv({ strict: true, validateFormats: true, allErrors: true });
  for (const [name, pattern] of Object.entries(FORMATS)) ajv.addFormat(name, pattern);
  try {
    return ajv.compile(schema as Record<string, unknown>);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    contractInvalid([{ path: "deliverySchema", message: `交付 schema 无法编译：${message.slice(0, 300)}` }], "交付 schema 不合法。");
  }
}

/** 校验 v2 契约；任何非法输入抛 CONTRACT_INVALID(422)，错误带字段路径，不静默补齐或抬升预算。 */
export function validateSwarmContract(raw: unknown): SwarmContract {
  const errors: ContractError[] = [];
  if (!isPlainObject(raw)) contractInvalid([{ path: "", message: "契约必须是 JSON 对象。" }], "契约不合法。");
  const input = raw as Record<string, unknown>;

  if (input.version !== 2) addError(errors, "version", "version 必须等于 2。");
  if (!isNonEmptyString(input.question)) addError(errors, "question", "question 必须是非空字符串。");
  if (input.context !== undefined) collectJsonErrors(input.context, "context", errors);

  if (input.materials !== undefined) {
    if (!Array.isArray(input.materials)) addError(errors, "materials", "materials 必须是数组。");
    else {
      input.materials.forEach((entry, index) => {
        const path = `materials[${index}]`;
        if (!isPlainObject(entry)) {
          addError(errors, path, "材料项必须是对象。");
          return;
        }
        if (!isNonEmptyString(entry.ref)) addError(errors, `${path}.ref`, "ref 必须是非空字符串。");
        if (entry.version !== undefined && typeof entry.version !== "string")
          addError(errors, `${path}.version`, "version 必须是字符串。");
      });
    }
  }

  const mode = input.mode;
  if (typeof mode !== "string" || !(MODES as readonly string[]).includes(mode))
    addError(errors, "mode", "mode 只能是 discovery / audit / supplement。");
  if (
    input.interactionPolicy !== undefined &&
    (typeof input.interactionPolicy !== "string" ||
      !(POLICIES as readonly string[]).includes(input.interactionPolicy))
  )
    addError(errors, "interactionPolicy", "interactionPolicy 只能是 autonomous / confirm_plan。");

  // coverageDimensions
  const dimensionIds = new Set<string>();
  if (!Array.isArray(input.coverageDimensions)) {
    addError(errors, "coverageDimensions", "coverageDimensions 必须是数组。");
  } else {
    if (input.coverageDimensions.length === 0)
      addError(errors, "coverageDimensions", "至少需要一项可验收维度。");
    input.coverageDimensions.forEach((entry, index) => {
      const path = `coverageDimensions[${index}]`;
      if (!isPlainObject(entry)) {
        addError(errors, path, "维度必须是对象。");
        return;
      }
      if (!isLibraryKey(entry.id)) addError(errors, `${path}.id`, "id 必须是 1–200 字符且首尾无空白。");
      else if (dimensionIds.has(entry.id)) addError(errors, `${path}.id`, "维度 id 在集合内必须唯一。");
      else dimensionIds.add(entry.id);
      if (!isNonEmptyString(entry.label)) addError(errors, `${path}.label`, "label 必须是非空字符串。");
      if (!isPositiveInteger(entry.minVerified) || entry.minVerified < 1)
        addError(errors, `${path}.minVerified`, "minVerified 必须是大于等于 1 的正整数。");
    });
  }

  // assetRequirements
  const assetRequirementIds = new Set<string>();
  if (!Array.isArray(input.assetRequirements)) {
    addError(errors, "assetRequirements", "assetRequirements 必须是数组。");
  } else {
    input.assetRequirements.forEach((entry, index) => {
      const path = `assetRequirements[${index}]`;
      if (!isPlainObject(entry)) {
        addError(errors, path, "资产要求必须是对象。");
        return;
      }
      if (!isLibraryKey(entry.id))
        addError(errors, `${path}.id`, "id 必须是 1–200 字符且首尾无空白。");
      else if (assetRequirementIds.has(entry.id))
        addError(errors, `${path}.id`, "资产要求 id 在集合内必须唯一。");
      else assetRequirementIds.add(entry.id);
      const kindValid =
        typeof entry.kind === "string" && (ASSET_KINDS as readonly string[]).includes(entry.kind);
      if (!kindValid)
        addError(errors, `${path}.kind`, "kind 不是支持的资产类型。");
      if (!isPositiveInteger(entry.minCount)) addError(errors, `${path}.minCount`, "minCount 必须是正整数。");
      if (entry.maxCount !== undefined) {
        if (!isPositiveInteger(entry.maxCount))
          addError(errors, `${path}.maxCount`, "maxCount 必须是正整数。");
        else if (isPositiveInteger(entry.minCount) && entry.maxCount < entry.minCount)
          addError(errors, `${path}.maxCount`, "maxCount 必须大于等于 minCount。");
      }
      if (!isLibraryKey(entry.dimensionId))
        addError(errors, `${path}.dimensionId`, "dimensionId 必须是 1–200 字符且首尾无空白。");
      else if (!dimensionIds.has(entry.dimensionId))
        addError(errors, `${path}.dimensionId`, "dimensionId 必须引用合法的 coverageDimensions.id。");
      if (kindValid) {
        const allowed = new Set([
          ...REQUIREMENT_COMMON_KEYS,
          ...REQUIREMENT_KIND_KEYS[entry.kind as SwarmAssetKind],
        ]);
        for (const key of Object.keys(entry)) {
          if (!allowed.has(key))
            addError(errors, `${path}.${key}`, `该参数不适用于资产类型 ${String(entry.kind)}。`);
        }
      }
      if (entry.minWidth !== undefined && !isPositiveInteger(entry.minWidth))
        addError(errors, `${path}.minWidth`, "minWidth 必须是正整数。");
      if (entry.minHeight !== undefined && !isPositiveInteger(entry.minHeight))
        addError(errors, `${path}.minHeight`, "minHeight 必须是正整数。");
      if (entry.maxBytes !== undefined && !isPositiveInteger(entry.maxBytes))
        addError(errors, `${path}.maxBytes`, "maxBytes 必须是正整数。");
      if (
        entry.maxAspectRatio !== undefined &&
        (!isFiniteNumber(entry.maxAspectRatio) || entry.maxAspectRatio < 1)
      )
        addError(errors, `${path}.maxAspectRatio`, "maxAspectRatio 必须是大于等于 1 的有限数字。");
      if (entry.minChars !== undefined && !isPositiveInteger(entry.minChars))
        addError(errors, `${path}.minChars`, "minChars 必须是正整数。");
      if (entry.requireCaptions !== undefined && typeof entry.requireCaptions !== "boolean")
        addError(errors, `${path}.requireCaptions`, "requireCaptions 必须是布尔值。");
      if (entry.language !== undefined) {
        if (typeof entry.language !== "string" || entry.language.trim() === "")
          addError(errors, `${path}.language`, "language 必须是非空字符串。");
        else if (entry.requireCaptions === false)
          addError(errors, `${path}.language`, "requireCaptions=false 时不能声明 language。");
      }
      if (entry.tag !== undefined) {
        if (typeof entry.tag !== "string" || entry.tag.trim() === "")
          addError(errors, `${path}.tag`, "tag 必须是非空字符串。");
      }
    });
  }

  // targets
  const targetIds = new Set<string>();
  if (input.targets !== undefined) {
    if (!Array.isArray(input.targets)) addError(errors, "targets", "targets 必须是数组。");
    else {
      input.targets.forEach((entry, index) => {
        const path = `targets[${index}]`;
        if (!isPlainObject(entry)) {
          addError(errors, path, "目标必须是对象。");
          return;
        }
        if (!isLibraryKey(entry.targetId)) addError(errors, `${path}.targetId`, "targetId 必须是 1–200 字符且首尾无空白。");
        else if (entry.targetId === "__global__") addError(errors, `${path}.targetId`, "targetId 不能使用保留键 __global__。");
        else if (targetIds.has(entry.targetId))
          addError(errors, `${path}.targetId`, "targetId 在集合内必须唯一。");
        else targetIds.add(entry.targetId);
        if (!isNonEmptyString(entry.label)) addError(errors, `${path}.label`, "label 必须是非空字符串。");
        if (entry.context !== undefined) collectJsonErrors(entry.context, `${path}.context`, errors);
        if (entry.requiredDimensions !== undefined) {
          if (!Array.isArray(entry.requiredDimensions) || entry.requiredDimensions.length === 0) {
            addError(errors, `${path}.requiredDimensions`, "requiredDimensions 必须是非空数组（可省略以继承全部维度）。");
          } else {
            const seen = new Set<string>();
            entry.requiredDimensions.forEach((dim, dimIndex) => {
              const dimPath = `${path}.requiredDimensions[${dimIndex}]`;
              if (!isNonEmptyString(dim)) addError(errors, dimPath, "维度 id 必须是非空字符串。");
              else if (!dimensionIds.has(dim))
                addError(errors, dimPath, "requiredDimensions 必须是 coverageDimensions 的子集。");
              else if (seen.has(dim)) addError(errors, dimPath, "requiredDimensions 不能重复。");
              else seen.add(dim);
            });
          }
        }
      });
    }
  }
  if ((mode === "audit" || mode === "supplement") && (!Array.isArray(input.targets) || input.targets.length === 0))
    addError(errors, "targets", `${String(mode)} 必须提供非空 targets。`);

  // budget
  if (!isPlainObject(input.budget)) {
    addError(errors, "budget", "budget 必须是对象。");
  } else {
    const budget = input.budget;
    if (!isPositiveInteger(budget.rounds)) addError(errors, "budget.rounds", "rounds 必须是正整数。");
    if (!isPositiveInteger(budget.minutes)) addError(errors, "budget.minutes", "minutes 必须是正整数。");
    if (!isPositiveInteger(budget.maxConcurrent))
      addError(errors, "budget.maxConcurrent", "maxConcurrent 必须是正整数。");
    else if (mode === "discovery" && budget.maxConcurrent < 2)
      addError(errors, "budget.maxConcurrent", "discovery 的 maxConcurrent 必须大于等于 2。");
    if (!isFiniteNumber(budget.maxCny) || budget.maxCny <= 0)
      addError(errors, "budget.maxCny", "maxCny 必须是大于 0 的有限数字。");
  }

  // deliverySchema：先做本地关键字/深度白名单检查，再交给 Ajv 实际编译，
  // 以拦住悬空 $ref、非法组合等无法在运行时校验的 schema。
  if (input.deliverySchema === undefined) addError(errors, "deliverySchema", "缺少 deliverySchema。");
  else {
    const before = errors.length;
    collectDeliverySchemaErrors(input.deliverySchema, "deliverySchema", errors);
    if (errors.length === before) {
      try {
        validateDeliverySchema(input.deliverySchema);
      } catch (error) {
        if (error instanceof ApiFailure && error.code === "CONTRACT_INVALID") {
          const detail = (error.extra as { errors?: ContractError[] } | undefined)?.errors;
          if (detail?.length) errors.push(...detail);
          else addError(errors, "deliverySchema", error.message);
        } else {
          throw error;
        }
      }
    }
  }

  if (errors.length) contractInvalid(errors, "契约不合法。");

  const contract: SwarmContract = {
    version: 2,
    question: (input.question as string).trim(),
    ...(input.context !== undefined ? { context: input.context as SwarmJson } : {}),
    ...(input.materials !== undefined
      ? {
          materials: (input.materials as { ref: string; version?: string }[]).map((entry) => ({
            ref: entry.ref,
            ...(entry.version !== undefined ? { version: entry.version } : {}),
          })),
        }
      : {}),
    mode: mode as SwarmContract["mode"],
    ...(input.interactionPolicy !== undefined
      ? { interactionPolicy: input.interactionPolicy as SwarmContract["interactionPolicy"] }
      : {}),
    ...(input.targets !== undefined
      ? {
          targets: (input.targets as NonNullable<SwarmContract["targets"]>).map((entry) => ({
            targetId: entry.targetId,
            label: entry.label,
            ...(entry.context !== undefined ? { context: entry.context } : {}),
            ...(entry.requiredDimensions !== undefined
              ? { requiredDimensions: [...entry.requiredDimensions] }
              : {}),
          })),
        }
      : {}),
    coverageDimensions: (input.coverageDimensions as SwarmContract["coverageDimensions"]).map((entry) => ({
      id: entry.id,
      label: entry.label,
      minVerified: entry.minVerified,
    })),
    assetRequirements: (input.assetRequirements as SwarmContract["assetRequirements"]).map((entry) => ({
      id: entry.id,
      kind: entry.kind,
      minCount: entry.minCount,
      dimensionId: entry.dimensionId,
      ...(entry.maxCount !== undefined ? { maxCount: entry.maxCount } : {}),
      ...(entry.minWidth !== undefined ? { minWidth: entry.minWidth } : {}),
      ...(entry.minHeight !== undefined ? { minHeight: entry.minHeight } : {}),
      ...(entry.maxBytes !== undefined ? { maxBytes: entry.maxBytes } : {}),
      ...(entry.maxAspectRatio !== undefined ? { maxAspectRatio: entry.maxAspectRatio } : {}),
      ...(entry.minChars !== undefined ? { minChars: entry.minChars } : {}),
      ...(entry.requireCaptions !== undefined ? { requireCaptions: entry.requireCaptions } : {}),
      ...(entry.language !== undefined ? { language: entry.language.trim() } : {}),
      ...(entry.tag !== undefined ? { tag: entry.tag.trim() } : {}),
    })),
    budget: {
      rounds: (input.budget as SwarmContract["budget"]).rounds,
      minutes: (input.budget as SwarmContract["budget"]).minutes,
      maxConcurrent: (input.budget as SwarmContract["budget"]).maxConcurrent,
      maxCny: (input.budget as SwarmContract["budget"]).maxCny,
    },
    deliverySchema: input.deliverySchema as JsonSchema,
  };
  return contract;
}

/** 规范 JSON（键排序、无多余空白）的 SHA-256；供 delegation 幂等键碰撞检测。 */
export function canonicalContractJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value))
      contractInvalid([{ path: "", message: "数字必须是有限值。" }], "请求内容无法规范化。");
    return JSON.stringify(value);
  }
  if (Array.isArray(value))
    return `[${value.map((entry) => (entry === undefined ? "null" : canonicalContractJson(entry))).join(",")}]`;
  if (isPlainObject(value)) {
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${keys
      .map((key) => `${JSON.stringify(key)}:${canonicalContractJson(value[key])}`)
      .join(",")}}`;
  }
  contractInvalid([{ path: "", message: "包含不支持的 JSON 值。" }], "请求内容无法规范化。");
}

export function contractRequestHash(payload: unknown): string {
  return createHash("sha256").update(canonicalContractJson(payload)).digest("hex");
}

/** 本批尚未实现的资产探针 / 结构化交付工具统一返回该错误码。 */
export function capabilityUnavailable(capability: string): never {
  throw new ApiFailure(
    "capability_unavailable",
    501,
    `能力 ${capability} 尚未在本批实现。`,
    { capability },
  );
}

function normalizeBlueprintRoutes(
  contract: SwarmContract,
  raw: unknown,
): SwarmRoutePlan[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 16) return null;
  const seenIds = new Set<string>();
  const normalized: SwarmRoutePlan[] = [];
  for (const entry of raw) {
    if (!isPlainObject(entry)) return null;
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    const title = typeof entry.title === "string" ? entry.title.trim() : "";
    const idea = typeof entry.idea === "string" ? entry.idea.trim() : "";
    const differsBy = typeof entry.differsBy === "string" ? entry.differsBy.trim() : "";
    if (!id || id.length > 100 || seenIds.has(id)) return null;
    if (!title || title.length > 200) return null;
    if (!idea || idea.length > 2000) return null;
    if (!differsBy || differsBy.length > 500) return null;
    let targetId: string | null | undefined;
    if (entry.targetId === null || entry.targetId === undefined) targetId = entry.targetId;
    else if (typeof entry.targetId === "string" && entry.targetId.trim() && entry.targetId.length <= 200)
      targetId = entry.targetId.trim();
    else return null;
    seenIds.add(id);
    normalized.push({
      id,
      title,
      idea,
      differsBy,
      ...(targetId !== undefined ? { targetId } : {}),
    });
  }
  if (contract.mode === "discovery") {
    if (normalized.length < 2) return null;
    // discovery 至少两条独立路线（不同路线名与差异说明）。
    const independent = new Set(
      normalized.map((route) => `${route.title}\u0000${route.differsBy}`),
    );
    if (independent.size < 2) return null;
    return normalized;
  }
  const targetIds = new Set((contract.targets ?? []).map((target) => target.targetId));
  if (!targetIds.size) return null;
  const covered = new Set<string>();
  for (const route of normalized) {
    if (typeof route.targetId !== "string" || !targetIds.has(route.targetId)) return null;
    covered.add(route.targetId);
  }
  // 其他模式按 targetId 覆盖全部目标。
  for (const targetId of targetIds) if (!covered.has(targetId)) return null;
  return normalized;
}

export function planFromContract(
  contract: SwarmContract,
  blueprintRoutes?: SwarmRoutePlan[] | null,
): SwarmPlan {
  const autonomous = (contract.interactionPolicy ?? "autonomous") === "autonomous";
  const limits = { rounds: contract.budget.rounds, minutes: contract.budget.minutes };
  const dimensionLabels = new Map(
    contract.coverageDimensions.map((dimension) => [dimension.id, dimension.label]),
  );
  const targetDimensions = (target: NonNullable<SwarmContract["targets"]>[number]): string[] =>
    (target.requiredDimensions?.length
      ? target.requiredDimensions
      : contract.coverageDimensions.map((dimension) => dimension.id)
    ).map((id) => `${dimensionLabels.get(id) ?? id}(${id})`);

  let routes: SwarmRoutePlan[];
  let scope: string;
  if (contract.mode === "discovery") {
    const candidates: Omit<SwarmRoutePlan, "id">[] = [
      {
        title: "一手原始来源直查",
        idea: "直接核对官方原文、原始数据与可直读原件，逐条记录来源与定位。",
        differsBy: "只走一手原件与原始材料，不依赖二手转述",
      },
      {
        title: "独立视角与反例核查",
        idea: "从独立来源与反例出发交叉验证，主动寻找冲突、失效与边界条件。",
        differsBy: "主动找反例与冲突，不重复一手直查",
      },
      ...(contract.budget.maxConcurrent > 2
        ? [
            {
              title: "上下文与约束条件核查",
              idea: "补查时间窗口、地域、适用对象与限制条件，标注未知与缺口。",
              differsBy: "关注上下文约束与时效，不重复原件直查",
            },
          ]
        : []),
    ];
    // discovery 至少两条不同路线；禁止单人先搜再给全队定方向。
    routes = candidates.slice(0, Math.max(2, Math.min(3, contract.budget.maxConcurrent))).map((route, index) => ({
      id: `r${index + 1}`,
      title: route.title,
      idea: route.idea,
      differsBy: route.differsBy,
    }));
    scope = `发现模式：${contract.question}`;
  } else {
    const targets = contract.targets ?? [];
    routes = targets.map((target, index) => {
      const dims = targetDimensions(target).join("、");
      return {
        id: `r${index + 1}`,
        title: `${target.label}（${target.targetId}）`,
        idea:
          contract.mode === "audit"
            ? `逐项核查目标 ${target.targetId} 的 ${dims}，逐项给出判定与证据。`
            : `只补目标 ${target.targetId} 的缺口：${dims}，保留已有材料版本。`,
        differsBy: `目标 ${target.targetId}`,
        targetId: target.targetId,
      };
    });
    scope =
      contract.mode === "audit"
        ? `审计目标：${targets.map((target) => `${target.targetId} ${target.label}`).join("；")}`
        : `补充目标缺口：${targets.map((target) => `${target.targetId} ${target.label}`).join("；")}`;
  }

  const providedRoutes = normalizeBlueprintRoutes(contract, blueprintRoutes);
  if (providedRoutes) routes = providedRoutes;

  const qualityCriteria = [
    ...contract.coverageDimensions.map(
      (dimension, index) =>
        `${index + 1}. 覆盖维度「${dimension.label}」（${dimension.id}），至少核实 ${dimension.minVerified} 条。`,
    ),
    ...contract.assetRequirements.map(
      (requirement) =>
        `资产要求 ${requirement.id}（${requirement.kind}）挂维度 ${requirement.dimensionId}，每个相关单元格至少通过 ${requirement.minCount} 项。`,
    ),
    "按 deliverySchema 交付可校验的 data，并为事实字段提供同源证据引用与缺口说明。",
  ];

  const roster: SwarmRosterEntry[] = [
    { role: "lead", count: 1, model: "" },
    ...routes.slice(0, 16).map(
      (route): SwarmRosterEntry => ({
        role: "researcher",
        count: 1,
        model: "",
        routeIds: [route.id],
      }),
    ),
    { role: "critic", count: 1, model: "" },
    { role: "verifier", count: 1, model: "" },
  ];

  return {
    version: 1,
    question: contract.question,
    scope,
    qualityCriteria,
    routes,
    roster,
    limits,
    needsConfirm: !autonomous,
  };
}

export type ResolvedClaimBinding = {
  targetId: string | null;
  dimensionIds: string[];
  warnings: string[];
};

/**
 * 统一的轻量宿主归属解析：
 * - discovery 一律全局（targetId = null），主题目标仅作展示/检索标签；
 * - audit / supplement 优先继承明确任务目标，再看模型提供值，单目标自动补全，多目标歧义留 null；
 * - dimensionIds 自动清理契约外编号，允许任务维度子集与缺省；仅单维度时自动补全，绝不把缺省算成覆盖全部维度。
 */
export function resolveClaimBinding(
  contract: SwarmContract,
  task: { targetId?: unknown; dimensionIds?: unknown } | null | undefined,
  provided?: { targetId?: unknown; dimensionIds?: unknown } | null,
): ResolvedClaimBinding {
  const warnings: string[] = [];
  const validTargets = new Set((contract.targets ?? []).map((t) => t.targetId));
  const validDims = new Set(contract.coverageDimensions.map((d) => d.id));

  const cleanTarget = (raw: unknown, source: string): string | null => {
    if (raw === undefined || raw === null || raw === "") return null;
    if (typeof raw !== "string") {
      warnings.push(`${source}_target_ignored`);
      return null;
    }
    const trimmed = raw.trim();
    if (!trimmed || trimmed === "__global__") return null;
    if (!validTargets.has(trimmed)) {
      warnings.push(`${source}_target_outside_contract:${trimmed}`);
      return null;
    }
    return trimmed;
  };

  let targetId: string | null = null;
  if (contract.mode === "discovery") {
    targetId = null;
  } else {
    const taskTarget = cleanTarget(task?.targetId, "task");
    const providedTarget = cleanTarget(provided?.targetId, "provided");
    if (taskTarget) {
      if (providedTarget && providedTarget !== taskTarget) {
        warnings.push(`target_normalized_to_task:${taskTarget}`);
      }
      targetId = taskTarget;
    } else if (providedTarget) {
      targetId = providedTarget;
    } else if (validTargets.size === 1) {
      targetId = [...validTargets][0] ?? null;
    } else {
      targetId = null;
    }
  }

  const targetSpec =
    contract.mode !== "discovery" && targetId
      ? (contract.targets ?? []).find((t) => t.targetId === targetId)
      : undefined;
  const allowedDims = new Set(
    targetSpec?.requiredDimensions?.length
      ? targetSpec.requiredDimensions.filter((d) => validDims.has(d))
      : [...validDims],
  );

  const cleanDims = (raw: unknown, source: string): string[] => {
    if (!Array.isArray(raw)) return [];
    const out: string[] = [];
    for (const item of raw) {
      if (typeof item !== "string") continue;
      const trimmed = item.trim();
      if (!trimmed) continue;
      if (!allowedDims.has(trimmed)) {
        warnings.push(`${source}_dimension_ignored:${trimmed}`);
        continue;
      }
      if (!out.includes(trimmed)) out.push(trimmed);
    }
    return out;
  };

  const providedDims = cleanDims(provided?.dimensionIds, "provided");
  const taskDims = cleanDims(task?.dimensionIds, "task");

  let dimensionIds: string[] = [];
  if (providedDims.length > 0) {
    if (taskDims.length > 0) {
      const intersection = providedDims.filter((d) => taskDims.includes(d));
      dimensionIds = intersection.length > 0 ? intersection : providedDims;
    } else {
      dimensionIds = providedDims;
    }
  } else if (taskDims.length > 0) {
    dimensionIds = taskDims;
  } else if (allowedDims.size === 1) {
    dimensionIds = [...allowedDims];
  } else {
    dimensionIds = [];
  }

  return { targetId, dimensionIds, warnings };
}
