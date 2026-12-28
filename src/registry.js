import { SwaggerService } from "./server.js";

/**
 * 多后端注册表（支持运行时热更新）。
 *
 * 设计要点：
 *  - 一个进程同时持有 N 个后端，每个后端一个 SwaggerService 实例。
 *  - 每个后端独立缓存文件（cache/<id>.json），互不覆盖。
 *  - 懒加载：只有 agent 真正问到某个后端时才去拉它的 spec，
 *    某个后端宕机不会阻塞 MCP 启动，也不会影响其他后端。
 *  - 热更新：setSources / addSource / removeSource 立即生效；
 *    配置文件改动会在下一次调用时被 refreshIfChanged() 自动发现。
 */
export class SwaggerRegistry {
  constructor(sources = [], options = {}) {
    this.sources = sources;
    this.options = options;
    this.store = options.store || null;
    this.services = new Map();
    this.errors = new Map();
    this._pending = new Map();
    this._stamp = this.store ? this.store.stamp() : null;
  }

  // -------------------------------------------------------------------------
  // 热更新
  // -------------------------------------------------------------------------

  /** 配置有变化时重新加载来源列表，返回是否发生了变更。 */
  refreshIfChanged() {
    if (!this.store) return false;
    let stamp;
    try {
      stamp = this.store.stamp();
    } catch {
      return false;
    }
    if (stamp === this._stamp) return false;
    this._stamp = stamp;
    try {
      this.setSources(this.store.load());
      return true;
    } catch {
      // 配置文件写坏了就保持现状，不要因为一次误编辑让服务不可用
      return false;
    }
  }

  /** 主动同步指纹（外部已自行 setSources 后调用，避免立刻重复重载）。 */
  syncStamp() {
    if (this.store) this._stamp = this.store.stamp();
  }

  /** 整体替换来源列表；url 变了的后端会失效并在下次调用时重新拉取。 */
  setSources(sources) {
    this.sources = sources;

    const keep = new Set(sources.map((s) => s.id));
    for (const id of [...this.services.keys()]) {
      if (!keep.has(id)) this.services.delete(id);
    }
    for (const id of [...this.errors.keys()]) {
      if (!keep.has(id)) this.errors.delete(id);
    }

    for (const source of sources) {
      const svc = this.services.get(source.id);
      if (svc && svc.url !== source.url) {
        this.services.delete(source.id);
        this.errors.delete(source.id);
      }
    }
  }

  /** 运行时新增/更新一个后端，立即生效。 */
  addSource(source) {
    const existed = this.sources.some((s) => s.id === source.id);
    const next = existed
      ? this.sources.map((s) => (s.id === source.id ? source : s))
      : [...this.sources, source];
    this.setSources(next);
    return existed ? "updated" : "added";
  }

  /** 运行时移除一个后端，立即生效。 */
  removeSource(id) {
    if (!this.sources.some((s) => s.id === id)) return false;
    this.setSources(this.sources.filter((s) => s.id !== id));
    this.services.delete(id);
    this.errors.delete(id);
    return true;
  }

  // -------------------------------------------------------------------------
  // 查询
  // -------------------------------------------------------------------------

  ids() {
    this.refreshIfChanged();
    return this.sources.map((s) => s.id);
  }

  has(id) {
    this.refreshIfChanged();
    return this.sources.some((s) => s.id === id);
  }

  /** Sync snapshot for tool descriptions: no network, only what's loaded. */
  describe() {
    this.refreshIfChanged();
    return this.sources.map((s) => {
      const svc = this.services.get(s.id);
      return {
        id: s.id,
        name: s.name,
        description: s.description,
        spec_url: s.url,
        from: s.from || "file",
        endpoints: svc ? svc.endpointCount : null,
        status: svc ? "loaded" : this.errors.has(s.id) ? "error" : "idle",
        error: this.errors.get(s.id) || undefined
      };
    });
  }

  // -------------------------------------------------------------------------
  // 加载
  // -------------------------------------------------------------------------

  async load(id) {
    this.refreshIfChanged();

    if (!this.sources.some((s) => s.id === id)) {
      const err = new Error(
        `未知后端 "${id}"。可用后端: ${this.ids().join(", ") || "(无)"}`
      );
      err.code = "UNKNOWN_BACKEND";
      throw err;
    }

    const existing = this.services.get(id);
    if (existing) return existing;

    const inflight = this._pending.get(id);
    if (inflight) return inflight;

    const source = this.sources.find((s) => s.id === id);
    const task = (async () => {
      const service = new SwaggerService({ ...this.options, ...source, id: source.id });
      await service.init();
      this.services.set(id, service);
      this.errors.delete(id);
      return service;
    })();

    this._pending.set(id, task);
    try {
      return await task;
    } catch (err) {
      this.errors.set(id, err.message);
      throw err;
    } finally {
      this._pending.delete(id);
    }
  }

  async loadAll() {
    const ids = this.ids();
    const settled = await Promise.allSettled(ids.map((id) => this.load(id)));
    const ok = [];
    const failed = [];
    settled.forEach((res, i) => {
      if (res.status === "fulfilled") ok.push(res.value);
      else failed.push({ id: ids[i], error: res.reason?.message || String(res.reason) });
    });
    return { ok, failed };
  }

  /** Load the requested backend, or all of them when backend is empty / '*'. */
  async resolve(backend) {
    const target = String(backend || "").trim();
    if (!target || target === "*" || target === "all") {
      return this.loadAll();
    }
    try {
      return { ok: [await this.load(target)], failed: [] };
    } catch (err) {
      if (err.code === "UNKNOWN_BACKEND") throw err;
      return { ok: [], failed: [{ id: target, error: err.message }] };
    }
  }
}

/**
 * 远程中心模式下的会话级注册表包装器。
 * 共享 baseRegistry 中的公共后端，同时将每个用户通过 Header/URL/add_backend
 * 注入或移除的后端完全隔离在当前会话内存中，绝不污染其他用户或磁盘缓存。
 */
export class SessionRegistry {
  constructor(baseRegistry, options = {}) {
    this.baseRegistry = baseRegistry;
    this.disablePersist = options.disablePersist !== false;
    this.store = this.disablePersist ? null : baseRegistry.store;
    this.isSessionScoped = true;
    this.extraSources = new Map();
    this.extraServices = new Map();
    this.extraErrors = new Map();
    this.extraPending = new Map();
    this.hiddenIds = new Set();

    if (Array.isArray(options.extraSources) && options.extraSources.length > 0) {
      this.upsertSessionSources(options.extraSources);
    }
  }

  upsertSessionSources(sources) {
    for (const source of sources || []) {
      if (!source || !source.id || !source.url) continue;
      const prev = this.extraSources.get(source.id);
      const next = { ...source, from: source.from || "session" };
      this.hiddenIds.delete(source.id);
      if (!prev || prev.url !== next.url) {
        this.extraSources.set(source.id, next);
        this.extraServices.delete(source.id);
        this.extraErrors.delete(source.id);
      } else {
        this.extraSources.set(source.id, { ...prev, ...next });
      }
    }
  }

  ids() {
    const out = [];
    const seen = new Set();
    for (const id of this.baseRegistry.ids()) {
      if (this.hiddenIds.has(id) || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
    for (const id of this.extraSources.keys()) {
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
    return out;
  }

  has(id) {
    return this.ids().includes(id);
  }

  describe() {
    const out = [];
    for (const item of this.baseRegistry.describe()) {
      if (this.hiddenIds.has(item.id) || this.extraSources.has(item.id)) continue;
      out.push(item);
    }
    for (const s of this.extraSources.values()) {
      const svc = this.extraServices.get(s.id);
      out.push({
        id: s.id,
        name: s.name,
        description: s.description,
        spec_url: s.url,
        from: s.from || "session",
        endpoints: svc ? svc.endpointCount : null,
        status: svc ? "loaded" : this.extraErrors.has(s.id) ? "error" : "idle",
        error: this.extraErrors.get(s.id) || undefined
      });
    }
    return out;
  }

  addSource(source) {
    if (!this.disablePersist) {
      this.hiddenIds.delete(source.id);
      this.extraSources.delete(source.id);
      this.extraServices.delete(source.id);
      this.extraErrors.delete(source.id);
      return this.baseRegistry.addSource(source);
    }
    const existed = this.has(source.id);
    this.hiddenIds.delete(source.id);
    this.extraSources.set(source.id, { ...source, from: source.from || "session" });
    this.extraServices.delete(source.id);
    this.extraErrors.delete(source.id);
    return existed ? "updated" : "added";
  }

  removeSource(id) {
    if (!this.disablePersist) {
      return this.baseRegistry.removeSource(id);
    }
    const had = this.has(id);
    this.extraSources.delete(id);
    this.extraServices.delete(id);
    this.extraErrors.delete(id);
    if (this.baseRegistry.has(id)) {
      this.hiddenIds.add(id);
    }
    return had;
  }

  reloadFromStore() {
    if (!this.baseRegistry.store) {
      throw new Error("当前模式未配置存储源，无法重载");
    }
    const sources = this.baseRegistry.store.load();
    this.baseRegistry.setSources(sources);
    if (typeof this.baseRegistry.syncStamp === "function") {
      this.baseRegistry.syncStamp();
    }
  }

  async load(id) {
    if (this.extraSources.has(id)) {
      const existing = this.extraServices.get(id);
      if (existing) return existing;

      const inflight = this.extraPending.get(id);
      if (inflight) return inflight;

      const source = this.extraSources.get(id);
      const task = (async () => {
        const service = new SwaggerService({
          ...this.baseRegistry.options,
          ...source,
          id: source.id,
          disableDiskCache: true
        });
        await service.init();
        this.extraServices.set(id, service);
        this.extraErrors.delete(id);
        return service;
      })();

      this.extraPending.set(id, task);
      try {
        return await task;
      } catch (err) {
        this.extraErrors.set(id, err.message);
        throw err;
      } finally {
        this.extraPending.delete(id);
      }
    }

    if (!this.hiddenIds.has(id) && this.baseRegistry.has(id)) {
      return this.baseRegistry.load(id);
    }

    const err = new Error(
      `未知后端 "${id}"。可用后端: ${this.ids().join(", ") || "(无)"}`
    );
    err.code = "UNKNOWN_BACKEND";
    throw err;
  }

  async loadAll() {
    const ids = this.ids();
    const settled = await Promise.allSettled(ids.map((id) => this.load(id)));
    const ok = [];
    const failed = [];
    settled.forEach((res, i) => {
      if (res.status === "fulfilled") ok.push(res.value);
      else failed.push({ id: ids[i], error: res.reason?.message || String(res.reason) });
    });
    return { ok, failed };
  }

  async resolve(backend) {
    const target = String(backend || "").trim();
    if (!target || target === "*" || target === "all") {
      return this.loadAll();
    }
    try {
      return { ok: [await this.load(target)], failed: [] };
    } catch (err) {
      if (err.code === "UNKNOWN_BACKEND") throw err;
      return { ok: [], failed: [{ id: target, error: err.message }] };
    }
  }
}
