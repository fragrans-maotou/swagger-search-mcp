import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Project root directory
export const ROOT_DIR = path.resolve(__dirname, "../");

// ---------------------------------------------------------------------------
// Legacy single-source settings (still supported for one-backend usage)
// ---------------------------------------------------------------------------
export const DEFAULT_SWAGGER_URL = "";
export const SWAGGER_URL = (process.env.SWAGGER_URL || DEFAULT_SWAGGER_URL).trim();

/** 远程中心模式下设为 true：禁用 add_backend / remove_backend 写入本机配置文件，改为会话级生效。 */
export const DISABLE_PERSIST = /^true$/i.test((process.env.SWAGGER_DISABLE_PERSIST || "").trim());

// ---------------------------------------------------------------------------
// Cache
// ---------------------------------------------------------------------------
export const CACHE_DIR = process.env.SWAGGER_CACHE_DIR
  ? path.resolve(process.env.SWAGGER_CACHE_DIR)
  : path.resolve(ROOT_DIR, "cache");

// Legacy fixed cache file. Only used when a client is constructed without a
// sourceId (single-source / backward compatible mode).
export const CACHE_FILE = path.resolve(CACHE_DIR, "swagger_cache.json");

// Cache TTL in seconds. 0 = never expire (use refresh_api_cache to force).
export const CACHE_TTL = parseInt(process.env.SWAGGER_CACHE_TTL || "0", 10);

// ---------------------------------------------------------------------------
// Runtime tuning
// ---------------------------------------------------------------------------
export const REQUEST_TIMEOUT = parseInt(process.env.SWAGGER_TIMEOUT || "10000", 10);
export const DEFAULT_SEARCH_LIMIT = 15;
export const MAX_SEARCH_LIMIT = 50;
export const MAX_REF_DEPTH = 6;

// ---------------------------------------------------------------------------
// Source config files
// ---------------------------------------------------------------------------

/** 团队共享的基线配置（可提交到 git）。 */
export const BASE_SOURCES_FILE = process.env.SWAGGER_SOURCES_FILE
  ? path.resolve(process.env.SWAGGER_SOURCES_FILE)
  : path.resolve(ROOT_DIR, "swagger.sources.json");

/** 运行时写入的本地覆盖层（add_backend 持久化落在这里，建议 gitignore）。 */
export const RUNTIME_SOURCES_FILE = process.env.SWAGGER_RUNTIME_FILE
  ? path.resolve(process.env.SWAGGER_RUNTIME_FILE)
  : path.resolve(ROOT_DIR, ".swagger.sources.local.json");

// ---------------------------------------------------------------------------
// Multi-source helpers
// ---------------------------------------------------------------------------

/** Filesystem-safe id derived from arbitrary text (Chinese safe via hash). */
export function slugify(input) {
  const raw = String(input || "").trim();
  const ascii = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (ascii) return ascii;
  // Non-latin input (e.g. Chinese) -> stable short hash
  let h = 0;
  for (let i = 0; i < raw.length; i += 1) {
    h = (h * 31 + raw.charCodeAt(i)) | 0;
  }
  return `src-${Math.abs(h).toString(36)}`;
}

/**
 * Id must be usable in a filename and stable in tool arguments.
 * 允许 Unicode 字母/数字（中文 id 直接可用），去掉路径分隔符等危险字符。
 */
export function sanitizeId(input, fallback = "source") {
  const raw = String(input || "").trim();
  if (!raw) return slugify(fallback);

  const id = raw
    .replace(/[^\p{L}\p{N}._-]+/gu, "-")
    .replace(/^[-._]+|[-._]+$/g, "");

  // 全是符号（如 "***"）时用哈希兜底，保证不返回空值
  return id || slugify(raw);
}

function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch {
    return null;
  }
}

/**
 * @param {any[]} rawList
 * @param {string} from  来源标记：file / runtime / env
 */
function normalizeSources(rawList, from = "file") {
  const list = Array.isArray(rawList) ? rawList : [];
  const seen = new Set();
  const out = [];

  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    if (item.enabled === false) continue;

    const url = String(item.url || item.spec_url || "").trim();
    if (!url) continue;

    let id = sanitizeId(item.id || item.name || url, url);
    if (seen.has(id)) {
      let n = 2;
      while (seen.has(`${id}-${n}`)) n += 1;
      id = `${id}-${n}`;
    }
    seen.add(id);

    out.push({
      id,
      name: String(item.name || item.label || id),
      description: String(item.description || ""),
      url,
      from
    });
  }

  return out;
}

/**
 * 解析单条后端描述字符串。支持：
 *   "id|name|url|description"
 *   "id|url"
 *   "url"
 */
export function parseSourceString(raw, hint = "") {
  const parts = String(raw || "")
    .split("|")
    .map((s) => s.trim());

  if (parts.length === 0 || !parts[0]) return null;

  const isUrl = (s) => /^https?:\/\//i.test(s || "");

  // "url" / "url|name"
  if (isUrl(parts[0])) {
    const url = parts[0];
    return {
      id: slugify(url),
      name: parts[1] || hint || url,
      description: parts[2] || "",
      url
    };
  }

  // "id|url|description"
  if (isUrl(parts[1])) {
    return {
      id: parts[0],
      name: parts[0],
      description: parts[2] || "",
      url: parts[1]
    };
  }

  // "id|name|url|description"
  if (isUrl(parts[2])) {
    return {
      id: parts[0],
      name: parts[1] || parts[0],
      description: parts[3] || "",
      url: parts[2]
    };
  }

  return null;
}

/**
 * 读取编号式环境变量，每个变量一个后端，支持任意多个：
 *   SWAGGER_SOURCE_1="telemed|远程医疗|http://host/swagger/v1/swagger.json|医疗后端"
 *   SWAGGER_SOURCE_2="teaching|远程教学|http://host/swagger/swagger.json|教学后端"
 */
export function sourcesFromNumberedEnv(env = process.env) {
  const reserved = new Set(["SWAGGER_SOURCE_ID", "SWAGGER_SOURCE_NAME"]);
  const keys = Object.keys(env)
    .filter((k) => /^SWAGGER_SOURCE_/i.test(k) && !reserved.has(k.toUpperCase()))
    .filter((k) => String(env[k] || "").trim());

  keys.sort((a, b) => {
    const na = a.match(/(\d+)$/);
    const nb = b.match(/(\d+)$/);
    if (na && nb) return Number(na[1]) - Number(nb[1]);
    if (na) return -1;
    if (nb) return 1;
    return a.localeCompare(b);
  });

  const out = [];
  for (const key of keys) {
    const parsed = parseSourceString(env[key], key);
    if (!parsed) {
      throw new Error(
        `${key} 格式不对，应为 "id|名称|url|说明" 或 "id|url"，当前值: ${env[key]}`
      );
    }
    out.push({ ...parsed, id: sanitizeId(parsed.id, parsed.url), from: "env" });
  }

  return normalizeSources(out, "env");
}

/**
 * 解析 SWAGGER_SOURCES：内联 JSON 数组，或一个 JSON 文件路径。
 * 一旦设置，它将**整体替代**基线文件（而不是叠加），语义更直观。
 */
export function sourcesFromInlineEnv(env = process.env) {
  const raw = String(env.SWAGGER_SOURCES || "").trim();
  if (!raw) return null;

  let parsed;
  if (raw.startsWith("[") || raw.startsWith("{")) {
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new Error(`SWAGGER_SOURCES 不是合法 JSON: ${err.message}`);
    }
  } else {
    const file = path.resolve(raw);
    parsed = readJsonFile(file);
    if (!parsed) throw new Error(`无法读取 SWAGGER_SOURCES 指向的文件: ${file}`);
  }

  return normalizeSources(parsed.sources || parsed, "env");
}

/** 合并多组来源，同 id 后者覆盖前者（保留首次出现的位置）。 */
export function mergeSources(groups) {
  const map = new Map();
  for (const group of groups) {
    for (const source of group || []) {
      map.set(source.id, source);
    }
  }
  return [...map.values()];
}

/** 读取一个 sources JSON 文件（兼容 `{sources:[...]}` 与裸数组两种结构）。 */
export function readSourceFile(file, from = "file") {
  const parsed = readJsonFile(file);
  if (!parsed) return [];
  return normalizeSources(parsed.sources || parsed, from);
}

/**
 * 分层加载后端列表，优先级从低到高：
 *   1. 基线文件 swagger.sources.json        （团队共享）
 *   2. 运行时覆盖 .swagger.sources.local.json（add_backend 持久化写入）
 *   3. SWAGGER_SOURCE_1 / _2 / ...           （环境变量增量注入，覆盖同 id）
 *
 * 若设置了 SWAGGER_SOURCES（内联 JSON 或文件路径），则**整体替代**第 1 层，
 * 第 2、3 层仍然生效。
 *
 * 若三层都没有，退回单后端兼容模式（SWAGGER_URL）。
 */
export function loadSources(options = {}) {
  const env = options.env || process.env;
  const baseFile = options.baseFile || BASE_SOURCES_FILE;
  const runtimeFile = options.runtimeFile || RUNTIME_SOURCES_FILE;

  const inline = sourcesFromInlineEnv(env);
  const base = inline || readSourceFile(baseFile, "file");
  const runtime = readSourceFile(runtimeFile, "runtime");
  const numbered = sourcesFromNumberedEnv(env);

  const merged = mergeSources([base, runtime, numbered]);
  if (merged.length > 0) return merged;

  // Legacy fallback: one source from SWAGGER_URL (if configured)
  const url = String(env.SWAGGER_URL || "").trim();
  if (!url) return [];
  const id = sanitizeId(env.SWAGGER_SOURCE_ID || slugify(url), url);
  return [
    {
      id,
      name: env.SWAGGER_SOURCE_NAME || id,
      description: "",
      url,
      from: "env"
    }
  ];
}

/** Per-source cache path — the core of multi-backend isolation. */
export function cacheFileFor(sourceId) {
  return path.resolve(CACHE_DIR, `${sanitizeId(sourceId, "source")}.json`);
}
