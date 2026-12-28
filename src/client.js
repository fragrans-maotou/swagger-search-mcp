import fs from "node:fs/promises";
import path from "node:path";
import {
  SWAGGER_URL,
  CACHE_FILE,
  CACHE_TTL,
  REQUEST_TIMEOUT,
  cacheFileFor
} from "./config.js";

const CACHE_VERSION = 2;

/** Strip trailing slashes / default ports so fingerprint comparison is stable. */
function normalizeUrl(raw) {
  try {
    const u = new URL(raw);
    u.hash = "";
    u.search = "";
    let p = u.pathname.replace(/\/+$/, "");
    if (p === "") p = "/";
    return `${u.protocol}//${u.host}${p}`;
  } catch {
    return String(raw || "").trim();
  }
}

/**
 * When the configured URL points at a Swagger UI page (index.html) instead of
 * the raw spec, derive the likely spec endpoints to try.
 */
export function candidateUrls(raw) {
  const ordered = [];
  const push = (u) => {
    if (u && !ordered.includes(u)) ordered.push(u);
  };

  push(raw);

  try {
    const u = new URL(raw);
    const isJson = /\.(json|yaml|yml)$/i.test(u.pathname);
    const dir = u.pathname.replace(/\/[^/]*$/, "/");
    const abs = (p) => new URL(p, u.origin).href;

    if (!isJson) {
      push(abs(`${dir}swagger.json`));
      push(abs(`${dir}v1/swagger.json`));
      push(abs(`${dir}swagger/v1/swagger.json`));
      push(abs("/v3/api-docs"));
      push(abs("/swagger.json"));
      push(abs("/openapi.json"));
    } else {
      push(abs("/v3/api-docs"));
    }
  } catch {
    // ignore malformed URL, keep the single candidate
  }

  return ordered;
}

/** Pull the spec URL out of a Swagger UI / Redoc HTML page. */
export function discoverSpecUrlFromHtml(html, baseUrl) {
  const text = String(html || "");
  const patterns = [
    /url\s*:\s*["']([^"']+\.(?:json|yaml|yml))["']/i,
    /spec-url\s*=\s*["']([^"']+)["']/i,
    /["']([^"']*(?:swagger|openapi)[^"']*\.(?:json|yaml|yml))["']/i
  ];

  for (const re of patterns) {
    const m = text.match(re);
    if (m && m[1]) {
      try {
        return new URL(m[1], baseUrl).href;
      } catch {
        return null;
      }
    }
  }
  return null;
}

export class SwaggerClient {
  constructor(options = {}) {
    this.url = options.url || SWAGGER_URL;
    this.sourceId = options.sourceId || null;
    // Explicit cacheFile wins; otherwise isolate per source id.
    this.cacheFile =
      options.cacheFile ||
      (this.sourceId ? cacheFileFor(this.sourceId) : CACHE_FILE);
    this.timeout = options.timeout || REQUEST_TIMEOUT;
    this.ttl = options.ttl ?? CACHE_TTL;
    this.disableDiskCache = Boolean(options.disableDiskCache);
    this.fetchFn = options.fetchFn || globalThis.fetch;
    this._memoryCache = null;
    this.lastFetchUrl = null;
  }

  async getSwaggerData(forceRefresh = false) {
    if (!forceRefresh && this._memoryCache) {
      return this._memoryCache;
    }

    if (!forceRefresh && !this.disableDiskCache) {
      try {
        const cached = await this._readCache();
        if (cached) {
          this._memoryCache = cached.data;
          this.lastFetchUrl = cached.meta?.resolved_url || this.url;
          return cached.data;
        }
      } catch {
        // Cache read failed, fallback to remote fetch
      }
    }

    const remoteData = await this._fetchRemote();
    if (!this.disableDiskCache) {
      await this._writeCache(remoteData);
    }
    this._memoryCache = remoteData;
    return remoteData;
  }

  /**
   * Returns { data, meta } or null.
   * Rejects the cache when the fingerprint belongs to a different spec URL,
   * which is what prevents backend A's data leaking into backend B.
   */
  async _readCache() {
    let content;
    try {
      content = await fs.readFile(this.cacheFile, "utf-8");
    } catch {
      return null;
    }

    let parsed;
    try {
      parsed = JSON.parse(content);
    } catch {
      return null;
    }

    // Legacy plain-spec cache (no envelope) — accept for backward compatibility.
    if (!parsed || !parsed._meta || !parsed.data) {
      return { data: parsed, meta: null };
    }

    const meta = parsed._meta;
    if (meta.version !== CACHE_VERSION) return null;

    const expected = normalizeUrl(this.url);
    if (meta.spec_url && normalizeUrl(meta.spec_url) !== expected) {
      // Cache belongs to another backend / an old URL — treat as miss.
      return null;
    }

    if (this.ttl > 0 && meta.fetched_at) {
      const age = (Date.now() - Date.parse(meta.fetched_at)) / 1000;
      if (Number.isFinite(age) && age > this.ttl) return null;
    }

    return { data: parsed.data, meta };
  }

  async _writeCache(data) {
    const dir = path.dirname(this.cacheFile);
    await fs.mkdir(dir, { recursive: true });

    const envelope = {
      _meta: {
        version: CACHE_VERSION,
        source_id: this.sourceId,
        spec_url: normalizeUrl(this.url),
        resolved_url: this.lastFetchUrl || this.url,
        fetched_at: new Date().toISOString(),
        endpoints: countEndpoints(data)
      },
      data
    };

    const tempFile = `${this.cacheFile}.${Date.now()}.tmp`;
    await fs.writeFile(tempFile, JSON.stringify(envelope), "utf-8");
    await fs.rename(tempFile, this.cacheFile);
  }

  async _fetchRemote() {
    if (!this.url) {
      throw new Error("未配置 Swagger URL，请传入 url 或配置 SWAGGER_URL / swagger.sources.json");
    }
    const urls = candidateUrls(this.url);
    const errors = [];

    for (const url of urls) {
      try {
        const data = await this._fetchOne(url);
        this.lastFetchUrl = url;
        return data;
      } catch (err) {
        errors.push(`${url} -> ${err.message}`);
        // Only keep trying alternative spec locations for "wrong address" cases.
        if (!err.tryNext) break;
      }
    }

    throw new Error(
      `拉取 Swagger 失败，已尝试 ${errors.length} 个地址:\n${errors.join("\n")}`
    );
  }

  async _fetchOne(url, depth = 0) {
    const signal = AbortSignal.timeout(this.timeout);
    const resp = await this.fetchFn(url, {
      headers: {
        "User-Agent": "Swagger-MCP-Node-Client/2.0",
        Accept: "application/json, text/plain, */*"
      },
      signal
    });

    if (!resp.ok) {
      const err = new Error(`HTTP ${resp.status} ${resp.statusText || ""}`.trim());
      err.tryNext = resp.status === 404 || resp.status === 403 || resp.status === 400;
      throw err;
    }

    const contentType = String(resp.headers?.get?.("content-type") || "").toLowerCase();
    const looksJson = contentType.includes("json");

    // Mocks in tests only expose json(); real responses expose text().
    if (!looksJson && typeof resp.text === "function") {
      const text = await resp.text();

      try {
        return JSON.parse(text);
      } catch {
        if (depth < 2) {
          const discovered = discoverSpecUrlFromHtml(text, url);
          if (discovered && discovered !== url) {
            // Follow the spec URL advertised by the Swagger UI page.
            return await this._fetchOne(discovered, depth + 1);
          }
        }
        const err = new Error("返回内容不是合法 JSON（可能是 Swagger UI 页面）");
        err.tryNext = true;
        throw err;
      }
    }

    try {
      return await resp.json();
    } catch (err) {
      const wrapped = new Error(`解析 JSON 失败: ${err.message}`);
      wrapped.tryNext = true;
      throw wrapped;
    }
  }
}

function countEndpoints(spec) {
  const paths = spec?.paths || {};
  let n = 0;
  for (const item of Object.values(paths)) {
    if (!item || typeof item !== "object") continue;
    for (const key of Object.keys(item)) {
      if (["get", "post", "put", "delete", "patch", "options", "head"].includes(key.toLowerCase())) {
        n += 1;
      }
    }
  }
  return n;
}
