import http from "node:http";
import { randomUUID } from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { createMCPServer, SERVER_VERSION } from "./server.js";
import { SessionRegistry } from "./registry.js";
import { parseSourceString, sanitizeId, DISABLE_PERSIST } from "./config.js";

function headerString(req, name) {
  const val = req.headers[name.toLowerCase()];
  if (typeof val === "string" && val.trim()) return val.trim();
  if (Array.isArray(val) && val[0]?.trim()) return val[0].trim();
  return undefined;
}

function normalizeExtraSource(item) {
  if (!item || typeof item !== "object") return null;
  const url = String(item.url || item.spec_url || "").trim();
  if (!/^https?:\/\//i.test(url)) return null;
  const id = sanitizeId(item.id || item.name || url, url);
  return {
    id,
    name: String(item.name || item.label || id),
    description: String(item.description || ""),
    url,
    from: "session"
  };
}

/**
 * 从 HTTP 请求头或 URL 查询参数提取当前客户端/会话专属的 Swagger 后端。
 * 支持：
 * 1. Header `X-Swagger-Sources`: JSON 数组，或分号 `;` 分隔的 "id|name|url|desc" 列表
 * 2. Header `X-Swagger-Source`:  单条 "id|name|url|desc" / "id|url" / "url"
 * 3. Query  `?source=...`:       可重复传多个，格式同上
 * 4. Query  `?url=http://...`:   单后端简写（可选配合 `id`, `name`, `description`）
 */
export function extractSourcesFromReq(req, urlObj) {
  const out = [];
  const push = (item) => {
    const norm = normalizeExtraSource(item);
    if (norm) out.push(norm);
  };

  // 1. Header: X-Swagger-Sources (JSON array or ';'-separated strings)
  const rawSources = headerString(req, "x-swagger-sources");
  if (rawSources) {
    if (rawSources.startsWith("[") || rawSources.startsWith("{")) {
      try {
        const parsed = JSON.parse(rawSources);
        const list = Array.isArray(parsed) ? parsed : parsed?.sources;
        if (Array.isArray(list)) {
          for (const item of list) push(item);
        }
      } catch {
        // 忽略非法 JSON 头，避免一次客户端配置错误导致整个请求崩溃
      }
    } else {
      for (const seg of rawSources.split(";")) {
        const parsed = parseSourceString(seg.trim());
        if (parsed) push(parsed);
      }
    }
  }

  // 2. Header: X-Swagger-Source (single string)
  const rawSingle = headerString(req, "x-swagger-source");
  if (rawSingle) {
    const parsed = parseSourceString(rawSingle);
    if (parsed) push(parsed);
  }

  // 3. Query: ?source=... (repeatable)
  for (const val of urlObj.searchParams.getAll("source")) {
    const parsed = parseSourceString(val);
    if (parsed) push(parsed);
  }

  // 4. Query: ?url=http://... (optional id, name, description)
  const qUrl = urlObj.searchParams.get("url")?.trim();
  if (qUrl) {
    push({
      id: urlObj.searchParams.get("id")?.trim(),
      name: urlObj.searchParams.get("name")?.trim(),
      description: urlObj.searchParams.get("description")?.trim(),
      url: qUrl
    });
  }

  return out;
}

function setCorsHeaders(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization, X-MCP-Token, mcp-session-id, Last-Event-ID, X-Swagger-Sources, X-Swagger-Source"
  );
  res.setHeader("Access-Control-Expose-Headers", "mcp-session-id");
}

function checkAuth(req, expectedToken) {
  const token = String(expectedToken ?? process.env.MCP_AUTH_TOKEN ?? "").trim();
  if (!token) return true;

  const authHeader = headerString(req, "authorization");
  if (authHeader) {
    const bearer = authHeader.replace(/^Bearer\s+/i, "").trim();
    if (bearer === token) return true;
  }
  const mcpToken = headerString(req, "x-mcp-token");
  if (mcpToken === token) return true;

  return false;
}

function sendJson(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

export async function startHttpServer(baseRegistry, options = {}) {
  const port =
    options.port ??
    (process.env.MCP_HTTP_PORT !== undefined
      ? Number(process.env.MCP_HTTP_PORT)
      : process.env.PORT !== undefined
        ? Number(process.env.PORT)
        : 3000);
  const host = options.host ?? process.env.MCP_HTTP_HOST ?? "0.0.0.0";
  const sessionTtlMs =
    options.sessionTtlMs ??
    Number(process.env.MCP_SESSION_TTL_MS ?? 2 * 60 * 60 * 1000);

  // 远程中心模式下默认禁止写入磁盘配置，每个会话的增删互不干扰
  const disablePersist =
    options.disablePersist !== undefined
      ? Boolean(options.disablePersist)
      : process.env.SWAGGER_DISABLE_PERSIST !== undefined
        ? DISABLE_PERSIST
        : true;

  const httpSessions = new Map();
  const sseSessions = new Map();

  // 定期清理长时间闲置的断开会话，防止中心服务器长期运行内存泄漏
  const cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [sid, entry] of httpSessions.entries()) {
      if (now - entry.lastActiveAt > sessionTtlMs) {
        httpSessions.delete(sid);
        entry.transport.close().catch(() => {});
      }
    }
    for (const [sid, entry] of sseSessions.entries()) {
      if (now - entry.lastActiveAt > sessionTtlMs) {
        sseSessions.delete(sid);
        entry.transport.close().catch(() => {});
      }
    }
  }, Math.min(sessionTtlMs, 60_000));
  cleanupTimer.unref();

  const server = http.createServer(async (req, res) => {
    setCorsHeaders(res);

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const urlObj = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const pathname = urlObj.pathname;

    // 1. 健康检查端点（无需鉴权，供 Docker / K8s / 负载均衡探测）
    if (req.method === "GET" && (pathname === "/health" || pathname === "/healthz")) {
      const backendIds = baseRegistry.ids();
      sendJson(res, 200, {
        status: "ok",
        service: "swagger-search-mcp",
        version: SERVER_VERSION,
        transports: ["streamable-http", "sse"],
        endpoints: {
          streamableHttp: "/mcp",
          sse: "/sse",
          messages: "/messages"
        },
        backends: {
          count: backendIds.length,
          ids: backendIds
        },
        activeSessions: {
          streamableHttp: httpSessions.size,
          sse: sseSessions.size
        }
      });
      return;
    }

    // 2. 鉴权校验（当配置了 MCP_AUTH_TOKEN 时强制校验）
    if (!checkAuth(req, options.authToken)) {
      sendJson(res, 401, {
        error:
          "Unauthorized: 缺少或无效的 MCP_AUTH_TOKEN（请通过 Authorization: Bearer <token> 或 X-MCP-Token 传入）"
      });
      return;
    }

    try {
      // 3. 标准 Streamable HTTP 端点 (/mcp)
      if (pathname === "/mcp") {
        const reqSessionId = headerString(req, "mcp-session-id");

        if (reqSessionId) {
          const existing = httpSessions.get(reqSessionId);
          if (!existing) {
            sendJson(res, 404, {
              jsonrpc: "2.0",
              error: { code: -32001, message: `Session not found: ${reqSessionId}` },
              id: null
            });
            return;
          }
          existing.lastActiveAt = Date.now();
          const extra = extractSourcesFromReq(req, urlObj);
          if (extra.length > 0) existing.registry.upsertSessionSources(extra);

          await existing.transport.handleRequest(req, res);
          return;
        }

        // 无 mcp-session-id：创建新 Streamable HTTP 会话（通常为 initialize 请求）
        const newSessionId = randomUUID();
        const sessionRegistry = new SessionRegistry(baseRegistry, {
          extraSources: extractSourcesFromReq(req, urlObj),
          disablePersist
        });

        const mcpServer = createMCPServer(sessionRegistry);
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => newSessionId,
          onsessioninitialized: (sid) => {
            httpSessions.set(sid, {
              server: mcpServer,
              transport,
              registry: sessionRegistry,
              lastActiveAt: Date.now()
            });
          },
          onsessionclosed: (sid) => {
            httpSessions.delete(sid);
          }
        });

        transport.onclose = () => {
          if (transport.sessionId) {
            httpSessions.delete(transport.sessionId);
          }
        };

        await mcpServer.connect(transport);
        await transport.handleRequest(req, res);
        return;
      }

      // 4. 传统 SSE 端点：GET /sse 建立长连接
      if (req.method === "GET" && pathname === "/sse") {
        const sessionRegistry = new SessionRegistry(baseRegistry, {
          extraSources: extractSourcesFromReq(req, urlObj),
          disablePersist
        });
        const mcpServer = createMCPServer(sessionRegistry);
        const transport = new SSEServerTransport("/messages", res);
        const sid = transport.sessionId;

        sseSessions.set(sid, {
          server: mcpServer,
          transport,
          registry: sessionRegistry,
          lastActiveAt: Date.now()
        });

        transport.onclose = () => {
          sseSessions.delete(sid);
        };

        await mcpServer.connect(transport);
        return;
      }

      // 5. 传统 SSE 消息投递端点：POST /messages?sessionId=xxx
      if (req.method === "POST" && pathname === "/messages") {
        const sid =
          urlObj.searchParams.get("sessionId") ?? headerString(req, "mcp-session-id") ?? "";
        const entry = sseSessions.get(sid);
        if (!entry) {
          sendJson(res, 404, {
            error: `未找到对应的 SSE 会话 (sessionId=${sid})，请先连接 GET /sse`
          });
          return;
        }
        entry.lastActiveAt = Date.now();
        const extra = extractSourcesFromReq(req, urlObj);
        if (extra.length > 0) entry.registry.upsertSessionSources(extra);

        await entry.transport.handlePostMessage(req, res);
        return;
      }

      sendJson(res, 404, {
        error: "Not Found",
        endpoints: ["/mcp", "/sse", "/messages", "/health"]
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!res.headersSent) {
        sendJson(res, 500, { error: `Internal Server Error: ${msg}` });
      }
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;

  return {
    server,
    host,
    port: actualPort,
    close: async () => {
      clearInterval(cleanupTimer);
      for (const entry of httpSessions.values()) {
        await entry.transport.close().catch(() => {});
      }
      for (const entry of sseSessions.values()) {
        await entry.transport.close().catch(() => {});
      }
      httpSessions.clear();
      sseSessions.clear();
      await new Promise((resolve) => server.close(() => resolve()));
    }
  };
}
