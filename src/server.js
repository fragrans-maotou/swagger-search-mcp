import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema
} from "@modelcontextprotocol/sdk/types.js";

import { SwaggerClient } from "./client.js";
import { SwaggerParser } from "./parser.js";
import { SwaggerSearchIndex } from "./search.js";
import { SWAGGER_URL, sanitizeId } from "./config.js";

/**
 * 单个后端的服务封装。
 * 同时实现了注册表接口（ids / load / loadAll / describe），
 * 因此单后端模式下可以直接传给 createMCPServer。
 */
export class SwaggerService {
  constructor(options = {}) {
    this.id = options.id || "default";
    this.name = options.name || this.id;
    this.description = options.description || "";
    this.client = new SwaggerClient({ ...options, sourceId: options.id });
    this.data = null;
    this.parser = null;
    this.searchIndex = null;
  }

  get loaded() {
    return Boolean(this.searchIndex);
  }

  get endpointCount() {
    return this.searchIndex ? this.searchIndex.entries.length : null;
  }

  get url() {
    return this.client.url;
  }

  async init(forceRefresh = false) {
    this.data = await this.client.getSwaggerData(forceRefresh);
    this.parser = new SwaggerParser(this.data);
    this.searchIndex = new SwaggerSearchIndex(this.data);
    return this;
  }

  ids() {
    return [this.id];
  }

  has(id) {
    return id === this.id;
  }

  describe() {
    return [
      {
        id: this.id,
        name: this.name,
        description: this.description,
        spec_url: this.client.url,
        endpoints: this.endpointCount,
        status: this.loaded ? "loaded" : "idle"
      }
    ];
  }

  async load(id) {
    if (id && id !== this.id) {
      const err = new Error(`未知后端 "${id}"。可用后端: ${this.id}`);
      err.code = "UNKNOWN_BACKEND";
      throw err;
    }
    if (!this.loaded) await this.init();
    return this;
  }

  async loadAll() {
    try {
      await this.load();
      return { ok: [this], failed: [] };
    } catch (err) {
      return { ok: [], failed: [{ id: this.id, error: err.message }] };
    }
  }

  /** Registry-compatible: single source always resolves to itself. */
  async resolve(backend) {
    const target = String(backend || "").trim();
    if (target && target !== "*" && target !== "all" && target !== this.id) {
      const err = new Error(`未知后端 "${target}"。可用后端: ${this.id}`);
      err.code = "UNKNOWN_BACKEND";
      throw err;
    }
    return this.loadAll();
  }
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function text(payload) {
  return {
    content: [
      {
        type: "text",
        text: typeof payload === "string" ? payload : JSON.stringify(payload, null, 2)
      }
    ]
  };
}

/** Round-robin merge so one huge backend doesn't starve the others. */
function interleave(lists, cap) {
  const out = [];
  let i = 0;
  while (out.length < cap && lists.some((l) => l.length > i)) {
    for (const list of lists) {
      if (list[i]) out.push(list[i]);
      if (out.length >= cap) break;
    }
    i += 1;
  }
  return out;
}

export const SERVER_VERSION = "2.2.0";

export const SWAGGER_MCP_INSTRUCTIONS = `Swagger Search MCP 高效操作规范：
1. 两步查询最省 Token（禁止要求全量 swagger.json）：
   - 先用 search_apis(keyword, tag?, backend?) 或 list_api_tags(backend?) 定位候选接口（轻量列表）。
   - 找到目标后，再调用 get_api_detail(path, method, backend?) 获取单接口完整规格（自动递归内联展开 $ref Schema）。
2. 多后端区分规则：
   - 不确定接口属于哪个后端时，先调用 list_backends 查看各后端 id、名称与业务说明。
   - 当同一个 path 在多个后端都存在时，get_api_detail 会返回 ambiguous: true 与候选列表，请带上明确的 backend 参数重新调用，绝不猜测。
3. 缓存与动态管理：
   - 后端发版更新了接口定义时，调用 refresh_api_cache(backend?) 强制拉取最新 spec。
   - 需要临时接入新的 Swagger/OpenAPI 地址时，调用 add_backend(id, url, name?, description?)，无需重启服务。`;

function backendCatalog(registry) {
  const list = registry.describe();
  if (list.length === 0) return "(暂无后端，请先调用 add_backend 添加)";
  return list
    .map((s) => {
      const bits = [`${s.id}（${s.name}）`];
      if (s.description) bits.push(s.description);
      if (s.endpoints != null) bits.push(`${s.endpoints} 个接口`);
      return bits.join(" - ");
    })
    .join("；");
}

function backendHint(registry) {
  const ids = registry.ids();
  if (ids.length <= 1) return "";
  return `\n\n【必须区分后端】本服务聚合了多个后端，backend 参数可选值: ${ids.join(
    " | "
  )}。不传 backend 时会在全部后端中搜索，返回的每条结果都会带 backend 字段；确认具体接口时请带上 backend，避免多个后端路径相同导致调错。`;
}

function failedNote(failed) {
  if (!failed || failed.length === 0) return undefined;
  return failed.map((f) => `${f.id}: ${f.error}`);
}

// ---------------------------------------------------------------------------
// MCP server
// ---------------------------------------------------------------------------

export function createMCPServer(serviceOrRegistry) {
  const registry = serviceOrRegistry;
  const initialMulti = registry.ids().length > 1;

  const server = new Server(
    {
      name: initialMulti ? "swagger-api-multi" : `swagger-api-${registry.ids()[0] || "default"}`,
      version: SERVER_VERSION
    },
    {
      capabilities: {
        tools: {}
      },
      instructions: SWAGGER_MCP_INSTRUCTIONS
    }
  );

  /** 后端增删后通知客户端刷新工具列表（描述里的 backend 枚举会变）。 */
  async function notifyToolsChanged() {
    try {
      await server.sendToolListChanged();
    } catch {
      // 客户端不支持该通知时忽略
    }
  }

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const multi = registry.ids().length > 1;
    const catalog = backendCatalog(registry);
    const hint = backendHint(registry);
    const backendProp = multi
      ? {
          type: "string",
          description: `目标后端 id，可选值: ${registry.ids().join(
            " | "
          )}（以 list_backends 的实时结果为准）。留空表示跨全部后端操作。`
        }
      : {
          type: "string",
          description: `目标后端 id（当前仅 ${registry.ids().join(", ")}，可省略）`
        };

    return {
      tools: [
        {
          name: "list_backends",
          description: `列出本 MCP 聚合的所有 Swagger 后端（id、名称、说明、接口总数、加载状态、配置来源 file/runtime/env）。当你不确定某个功能属于哪个后端时，先调用它。当前可用: ${catalog}`,
          inputSchema: { type: "object", properties: {} }
        },
        {
          name: "add_backend",
          description:
            "运行时新增一个 Swagger 后端，立即生效，无需重启 MCP 进程。会先尝试拉取 spec 验证地址是否可用。默认持久化到本机运行时配置（.swagger.sources.local.json），下次启动自动带上；persist=false 则只在本次进程内有效。",
          inputSchema: {
            type: "object",
            properties: {
              id: {
                type: "string",
                description: "后端唯一标识（字母数字 . _ -），后续所有工具都用它作为 backend 参数"
              },
              url: {
                type: "string",
                description: "spec 地址，如 http://host:port/swagger/v1/swagger.json"
              },
              name: { type: "string", description: "中文名称，便于识别" },
              description: {
                type: "string",
                description: "这个后端负责什么业务，写清楚能显著提升后续选后端的准确率"
              },
              persist: {
                type: "boolean",
                description: "是否写入本机运行时配置文件，默认 true"
              }
            },
            required: ["id", "url"]
          }
        },
        {
          name: "remove_backend",
          description:
            "运行时移除一个 Swagger 后端，立即生效，无需重启。同时会从本机运行时配置中删除它（不影响团队共享的 swagger.sources.json）。",
          inputSchema: {
            type: "object",
            properties: {
              id: { type: "string", description: "要移除的后端 id" }
            },
            required: ["id"]
          }
        },
        {
          name: "reload_backends",
          description:
            "重新读取所有配置来源（swagger.sources.json + 本机运行时配置 + 环境变量），热更新后端列表，无需重启进程。手工改完配置文件后调用它即可生效（不改文件的话，改动也会在下一次工具调用时被自动发现）。",
          inputSchema: { type: "object", properties: {} }
        },
        {
          name: "search_apis",
          description: `【多后端 Swagger】按关键词搜索接口列表，支持路径 / 中文摘要 / 描述 / 分类模糊匹配。返回轻量列表（method、path、summary、tags、operation_id、backend），大幅节约 Token。每个后端独立索引、互不污染。${hint}`,
          inputSchema: {
            type: "object",
            properties: {
              keyword: {
                type: "string",
                description: "搜索关键词（如 'column'、'用户'、'page'）"
              },
              tag: {
                type: "string",
                description: "可选的业务分类模块（如 'BasicSetting'）"
              },
              limit: {
                type: "number",
                description: "返回结果数量限制（默认 15）"
              },
              backend: backendProp
            }
          }
        },
        {
          name: "get_api_detail",
          description: `【多后端 Swagger】获取单个接口的完整自包含规格，自动递归内联展开请求体与响应体的 Schema 定义，剥离无关接口，以极小 Token 呈现全部可用信息。若同一 path 在多个后端都存在，会返回歧义提示要求你指定 backend。${hint}`,
          inputSchema: {
            type: "object",
            properties: {
              path: {
                type: "string",
                description: "接口路径（如 '/api/basic-setting/column/page'）"
              },
              method: {
                type: "string",
                description: "请求方法（如 'get', 'post', 'put', 'delete'，默认 'get'）"
              },
              backend: backendProp
            },
            required: ["path"]
          }
        },
        {
          name: "list_api_tags",
          description: `【多后端 Swagger】列出业务分类模块（Tags）及接口数统计，按 backend 分组。用于快速了解某个后端包含哪些模块。${hint}`,
          inputSchema: {
            type: "object",
            properties: { backend: backendProp }
          }
        },
        {
          name: "list_apis_by_tag",
          description: `【多后端 Swagger】按业务分类模块分页浏览接口轻量列表，结果带 backend 字段。${hint}`,
          inputSchema: {
            type: "object",
            properties: {
              tag: {
                type: "string",
                description: "模块分类名称（可通过 list_api_tags 获取）"
              },
              limit: { type: "number", description: "每页数量（默认 20）" },
              offset: { type: "number", description: "分页偏移量（默认 0）" },
              backend: backendProp
            },
            required: ["tag"]
          }
        },
        {
          name: "refresh_api_cache",
          description: `【多后端 Swagger】强制从远程重新拉取最新 spec 并更新本地缓存。后端接口更新后调用。不传 backend 时刷新全部后端。${hint}`,
          inputSchema: {
            type: "object",
            properties: { backend: backendProp }
          }
        }
      ]
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args = {} } = request.params;

    try {
      // -------------------------------------------------------------------
      if (name === "add_backend") {
        if (typeof registry.addSource !== "function") {
          return text({ error: "当前为单后端模式，不支持运行时新增后端" });
        }

        const id = sanitizeId(args.id, args.url);
        const url = String(args.url || "").trim();
        if (!url) return text({ error: "url 不能为空" });

        const source = {
          id,
          name: String(args.name || id),
          description: String(args.description || ""),
          url,
          from: registry.isSessionScoped && registry.disablePersist ? "session" : "runtime"
        };

        // 备份旧状态，探测失败时能够安全回滚（避免覆盖失败把原本正常的后端弄丢）
        const prevExtra = registry.isSessionScoped ? registry.extraSources?.get(id) : undefined;
        const prevExtraSvc = registry.isSessionScoped ? registry.extraServices?.get(id) : undefined;
        const prevHidden = registry.isSessionScoped ? registry.hiddenIds?.has(id) : false;

        const action = registry.addSource(source);

        // 先验证地址真的能拉到 spec，失败则回滚，避免塞进一个坏后端
        let probe;
        try {
          const svc = await registry.load(id);
          await svc.init(true);
          probe = {
            status: "ok",
            endpoints: svc.endpointCount,
            resolved_spec_url: svc.client.lastFetchUrl || url,
            cache_file: svc.client.disableDiskCache ? null : svc.client.cacheFile
          };
        } catch (err) {
          if (registry.isSessionScoped) {
            if (prevExtra) {
              registry.extraSources.set(id, prevExtra);
              if (prevExtraSvc) registry.extraServices.set(id, prevExtraSvc);
            } else {
              registry.extraSources.delete(id);
              registry.extraServices.delete(id);
            }
            if (prevHidden) registry.hiddenIds.add(id);
            registry.extraErrors.delete(id);
          } else if (action === "added") {
            registry.removeSource(id);
          }
          return text({
            error: `后端地址不可用，已回滚: ${err.message}`,
            backend: id,
            url
          });
        }

        const isSessionOnly = Boolean(registry.isSessionScoped && registry.disablePersist);
        let persisted = false;
        if (!isSessionOnly && args.persist !== false && registry.store) {
          registry.store.upsertRuntime(source);
          persisted = true;
        }

        await notifyToolsChanged();

        return text({
          status: action,
          backend: id,
          name: source.name,
          scope: isSessionOnly ? "session" : "global",
          probe,
          persisted,
          persisted_to: persisted ? registry.store.runtimeFile : null,
          available_backends: registry.ids(),
          note: isSessionOnly
            ? "远程中心模式下已仅对当前会话生效（服务端已开启 SWAGGER_DISABLE_PERSIST，不影响其他用户）"
            : persisted
              ? "已写入本机运行时配置，重启后自动生效"
              : "仅本次进程有效，重启后丢失"
        });
      }

      // -------------------------------------------------------------------
      if (name === "remove_backend") {
        if (typeof registry.removeSource !== "function") {
          return text({ error: "当前为单后端模式，不支持运行时移除后端" });
        }
        const id = String(args.id || "").trim();
        if (!registry.ids().includes(id)) {
          return text({
            error: `后端 "${id}" 不存在`,
            available_backends: registry.ids()
          });
        }
        if (!registry.isSessionScoped && registry.ids().length <= 1) {
          return text({ error: "至少要保留一个后端，拒绝移除" });
        }

        const isSessionOnly = Boolean(registry.isSessionScoped && registry.disablePersist);
        registry.removeSource(id);
        const removedFromRuntime =
          !isSessionOnly && registry.store ? registry.store.removeRuntime(id) : false;
        await notifyToolsChanged();

        return text({
          status: "removed",
          backend: id,
          scope: isSessionOnly ? "session" : "global",
          removed_from_runtime_file: removedFromRuntime,
          available_backends: registry.ids()
        });
      }

      // -------------------------------------------------------------------
      if (name === "reload_backends") {
        const hasBaseStore = Boolean(registry.store || registry.baseRegistry?.store);
        if (!hasBaseStore || (typeof registry.setSources !== "function" && typeof registry.reloadFromStore !== "function")) {
          return text({ error: "当前为单后端模式，不支持重载" });
        }
        const before = registry.ids();
        if (typeof registry.reloadFromStore === "function") {
          registry.reloadFromStore();
        } else {
          const sources = registry.store.load();
          registry.setSources(sources);
          if (typeof registry.syncStamp === "function") registry.syncStamp();
        }
        const after = registry.ids();

        await notifyToolsChanged();

        return text({
          status: "reloaded",
          before,
          after,
          added: after.filter((id) => !before.includes(id)),
          removed: before.filter((id) => !after.includes(id)),
          backends: registry.describe()
        });
      }

      // -------------------------------------------------------------------
      if (name === "list_backends") {
        if (registry.ids().length === 0) {
          return text({
            total: 0,
            backends: [],
            hint: "当前未配置任何 Swagger 后端，可调用 add_backend 添加，或在连接时通过 X-Swagger-Sources / ?source= 传入。"
          });
        }
        const { failed } = await registry.loadAll();
        return text({
          total: registry.ids().length,
          backends: registry.describe(),
          failed: failedNote(failed)
        });
      }

      // -------------------------------------------------------------------
      if (name === "search_apis") {
        if (registry.ids().length === 0) {
          return text({
            error: "尚未配置任何 Swagger 后端",
            hint: "请先调用 add_backend 添加后端，或在连接时通过 X-Swagger-Sources / ?source= 传入。"
          });
        }
        const { ok, failed } = await registry.resolve(args.backend);
        if (ok.length === 0) {
          return text({
            error: "没有可用的后端（全部加载失败）",
            failed: failedNote(failed),
            hint: "检查后端地址是否可达，或调用 list_backends 查看状态"
          });
        }

        const limit = Math.min(Math.max(1, Number(args.limit) || 15), 50);
        const perBackend = ok.map((svc) => {
          const items = svc.searchIndex.search(args.keyword || "", args.tag || "", limit);
          return { backend: svc.id, name: svc.name, items };
        });

        const flat = perBackend.map((b) =>
          b.items.map((it) => ({ backend: b.backend, ...it }))
        );
        const merged = ok.length === 1 ? flat[0].slice(0, limit) : interleave(flat, limit);

        return text({
          backends_searched: perBackend.map((b) => ({
            backend: b.backend,
            name: b.name,
            matched: b.items.length
          })),
          count: merged.length,
          items: merged,
          failed: failedNote(failed)
        });
      }

      // -------------------------------------------------------------------
      if (name === "get_api_detail") {
        if (registry.ids().length === 0) {
          return text({
            error: "尚未配置任何 Swagger 后端",
            hint: "请先调用 add_backend 添加后端，或在连接时通过 X-Swagger-Sources / ?source= 传入。"
          });
        }
        const method = (args.method || "get").toLowerCase();
        const { ok, failed } = await registry.resolve(args.backend);

        if (ok.length === 0) {
          return text({
            error: "没有可用的后端（全部加载失败）",
            failed: failedNote(failed)
          });
        }

        const hits = [];
        for (const svc of ok) {
          const detail = svc.parser.getEndpointDetail(args.path, method);
          if (detail) {
            hits.push({
              backend: svc.id,
              name: svc.name,
              detail
            });
          }
        }

        if (hits.length === 0) {
          return text({
            error: `未找到接口: [${method.toUpperCase()}] ${args.path}`,
            searched_backends: ok.map((s) => s.id),
            hint: "请核对 path 和 method，或使用 search_apis 搜索正确路径",
            failed: failedNote(failed)
          });
        }

        if (hits.length === 1) {
          const hit = hits[0];
          return text({
            backend: hit.backend,
            backend_name: hit.name,
            ...hit.detail
          });
        }

        // 同一个 path 在多个后端都存在 -> 要求 agent 明确指定，绝不猜
        return text({
          ambiguous: true,
          message: `接口 [${method.toUpperCase()}] ${args.path} 在 ${hits.length} 个后端中都存在，请指定 backend 后重新调用。`,
          candidates: hits.map((h) => ({
            backend: h.backend,
            name: h.name,
            summary: h.detail.summary,
            tags: h.detail.tags,
            operation_id: h.detail.operation_id
          }))
        });
      }

      // -------------------------------------------------------------------
      if (name === "list_api_tags") {
        if (registry.ids().length === 0) {
          return text({
            error: "尚未配置任何 Swagger 后端",
            hint: "请先调用 add_backend 添加后端，或在连接时通过 X-Swagger-Sources / ?source= 传入。"
          });
        }
        const { ok, failed } = await registry.resolve(args.backend);
        if (ok.length === 0) {
          return text({ error: "没有可用的后端", failed: failedNote(failed) });
        }

        if (ok.length === 1) {
          const tags = ok[0].searchIndex.listTags();
          return text({
            backend: ok[0].id,
            backend_name: ok[0].name,
            total_tags: tags.length,
            tags
          });
        }

        return text({
          backends: ok.map((svc) => {
            const tags = svc.searchIndex.listTags();
            return {
              backend: svc.id,
              name: svc.name,
              total_tags: tags.length,
              tags
            };
          }),
          failed: failedNote(failed)
        });
      }

      // -------------------------------------------------------------------
      if (name === "list_apis_by_tag") {
        if (registry.ids().length === 0) {
          return text({
            error: "尚未配置任何 Swagger 后端",
            hint: "请先调用 add_backend 添加后端，或在连接时通过 X-Swagger-Sources / ?source= 传入。"
          });
        }
        const { ok, failed } = await registry.resolve(args.backend);
        if (ok.length === 0) {
          return text({ error: "没有可用的后端", failed: failedNote(failed) });
        }

        const limit = Number(args.limit) || 20;
        const offset = Number(args.offset) || 0;

        if (ok.length === 1) {
          const page = ok[0].searchIndex.listByTag(args.tag, limit, offset);
          return text({
            backend: ok[0].id,
            ...page,
            items: page.items.map((it) => ({ backend: ok[0].id, ...it }))
          });
        }

        const perBackend = ok.map((svc) => {
          const page = svc.searchIndex.listByTag(args.tag, limit, offset);
          return {
            backend: svc.id,
            name: svc.name,
            total: page.total,
            items: page.items.map((it) => ({ backend: svc.id, ...it }))
          };
        });

        return text({
          total: perBackend.reduce((n, b) => n + b.total, 0),
          backends: perBackend,
          failed: failedNote(failed)
        });
      }

      // -------------------------------------------------------------------
      if (name === "refresh_api_cache") {
        const target = String(args.backend || "").trim();
        const ids = !target || target === "*" || target === "all" ? registry.ids() : [target];

        const results = [];
        for (const id of ids) {
          try {
            const svc = await registry.load(id);
            await svc.init(true);
            results.push({
              backend: id,
              status: "success",
              total_endpoints: svc.endpointCount,
              cache_file: svc.client.cacheFile,
              spec_url: svc.client.lastFetchUrl || svc.client.url
            });
          } catch (err) {
            results.push({ backend: id, status: "error", message: err.message });
          }
        }

        const anyFailed = results.some((r) => r.status === "error");
        return text({
          status: anyFailed ? "partial" : "success",
          results
        });
      }

      throw new Error(`Unknown tool: ${name}`);
    } catch (err) {
      if (err.code === "UNKNOWN_BACKEND") {
        return text({
          error: err.message,
          available_backends: registry.ids()
        });
      }
      return text({
        error: err.message,
        tool: name,
        hint: "可调用 list_backends 查看后端状态"
      });
    }
  });

  return server;
}

export { SWAGGER_URL };
