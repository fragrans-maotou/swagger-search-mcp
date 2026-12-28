import fs from "node:fs";
import path from "node:path";
import {
  BASE_SOURCES_FILE,
  RUNTIME_SOURCES_FILE,
  loadSources,
  readSourceFile,
  sanitizeId
} from "./config.js";

function statStamp(file) {
  try {
    const st = fs.statSync(file);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return "0:0";
  }
}

function envStamp(env) {
  const keys = Object.keys(env)
    .filter((k) => /^SWAGGER_(SOURCES|SOURCE_)/i.test(k))
    .sort();
  return keys.map((k) => `${k}=${env[k]}`).join("\u0001");
}

function writeJsonAtomic(file, payload) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), "utf-8");
  fs.renameSync(tmp, file);
}

/**
 * 配置存储：负责「从哪读」和「改完写哪」，并提供一个指纹用于热更新检测。
 *
 * 三层来源：
 *   base     swagger.sources.json            团队共享，手工维护
 *   runtime  .swagger.sources.local.json     add_backend 持久化，本机私有
 *   env      SWAGGER_SOURCE_1 / _2 / ...     环境变量注入，覆盖同 id
 */
export class SourceStore {
  constructor(options = {}) {
    this.baseFile = options.baseFile || BASE_SOURCES_FILE;
    this.runtimeFile = options.runtimeFile || RUNTIME_SOURCES_FILE;
    this.env = options.env || process.env;
  }

  load() {
    return loadSources({
      env: this.env,
      baseFile: this.baseFile,
      runtimeFile: this.runtimeFile
    });
  }

  /** 配置指纹：任一文件或相关环境变量变化都会变。 */
  stamp() {
    return [
      statStamp(this.baseFile),
      statStamp(this.runtimeFile),
      envStamp(this.env)
    ].join("|");
  }

  runtimeSources() {
    return readSourceFile(this.runtimeFile, "runtime");
  }

  /** 写入/更新运行时覆盖层（不碰团队共享的 base 文件）。 */
  upsertRuntime(source) {
    const entry = {
      id: sanitizeId(source.id, source.url),
      name: source.name || source.id,
      description: source.description || "",
      url: source.url
    };

    const list = this.runtimeSources().filter((s) => s.id !== entry.id);
    list.push(entry);
    writeJsonAtomic(this.runtimeFile, { sources: list });
    return entry;
  }

  removeRuntime(id) {
    const list = this.runtimeSources();
    const next = list.filter((s) => s.id !== id);
    if (next.length === list.length) return false;
    writeJsonAtomic(this.runtimeFile, { sources: next });
    return true;
  }
}
