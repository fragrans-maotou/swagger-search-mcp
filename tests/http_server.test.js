import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-http-test-"));
const tempCacheDir = path.join(tempDir, "cache");
const tempRuntimeFile = path.join(tempDir, ".swagger.sources.local.json");
const tempBaseFile = path.join(tempDir, "swagger.sources.json");
process.env.SWAGGER_CACHE_DIR = tempCacheDir;

const { SourceStore } = await import("../src/store.js");
const { SwaggerRegistry } = await import("../src/registry.js");
const { startHttpServer } = await import("../src/httpServer.js");

const sharedSpec = {
  openapi: "3.0.1",
  info: { title: "Shared Service", version: "1.0.0" },
  paths: {
    "/api/shared/users": {
      get: {
        tags: ["Users"],
        summary: "获取共享用户列表",
        responses: {
          "200": {
            description: "ok",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/UserItem" }
              }
            }
          }
        }
      }
    }
  },
  components: {
    schemas: {
      UserItem: {
        type: "object",
        properties: {
          id: { type: "integer" },
          name: { type: "string" }
        }
      }
    }
  }
};

const devSpec = {
  openapi: "3.0.1",
  info: { title: "Dev Service", version: "1.0.0" },
  paths: {
    "/api/dev/orders": {
      post: {
        tags: ["Orders"],
        summary: "创建开发订单",
        responses: { "200": { description: "ok" } }
      }
    }
  },
  components: { schemas: {} }
};

function startMockSwaggerServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.url === "/shared/swagger.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(sharedSpec));
        return;
      }
      if (req.url === "/dev/swagger.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(devSpec));
        return;
      }
      res.writeHead(404);
      res.end("Not Found");
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test("远程 HTTP/SSE 中心服务支持 /health、鉴权、instructions、Streamable HTTP、SSE 及会话级隔离", {
  timeout: 25_000
}, async () => {
  const { server: mockSwagger, baseUrl: swaggerBase } = await startMockSwaggerServer();
  const sharedUrl = `${swaggerBase}/shared/swagger.json`;
  const devUrl = `${swaggerBase}/dev/swagger.json`;

  await fsPromises.writeFile(
    tempBaseFile,
    JSON.stringify({
      sources: [{ id: "shared", name: "共享后端", description: "公共接口", url: sharedUrl }]
    })
  );

  const store = new SourceStore({
    baseFile: tempBaseFile,
    runtimeFile: tempRuntimeFile,
    env: {}
  });
  const baseRegistry = new SwaggerRegistry(store.load(), { store });

  const httpHandle = await startHttpServer(baseRegistry, {
    host: "127.0.0.1",
    port: 0,
    authToken: "test-secret",
    disablePersist: true
  });
  const mcpBase = `http://127.0.0.1:${httpHandle.port}`;

  try {
    // 1. /health 健康检查无需鉴权即可访问
    const healthRes = await fetch(`${mcpBase}/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = await healthRes.json();
    assert.equal(healthJson.status, "ok");
    assert.equal(healthJson.service, "swagger-search-mcp");
    assert.equal(healthJson.backends.count, 1);
    assert.deepEqual(healthJson.backends.ids, ["shared"]);

    // 2. 未携带 MCP_AUTH_TOKEN 访问 /mcp 返回 401
    const unauthRes = await fetch(`${mcpBase}/mcp`, { method: "POST" });
    assert.equal(unauthRes.status, 401);

    // 3. Client A 通过 Streamable HTTP 连接共享服务
    const clientA = new Client({ name: "client-a", version: "1.0.0" });
    const transportA = new StreamableHTTPClientTransport(new URL(`${mcpBase}/mcp`), {
      requestInit: {
        headers: {
          Authorization: "Bearer test-secret"
        }
      }
    });
    await clientA.connect(transportA);

    // 4. Client B 通过传统 SSE 连接，并通过 URL ?source= 注入个人开发后端 dev
    const clientB = new Client({ name: "client-b", version: "1.0.0" });
    const sseUrl = new URL(`${mcpBase}/sse`);
    sseUrl.searchParams.set("source", `dev|开发服务|${devUrl}|B专属`);
    const transportB = new SSEClientTransport(sseUrl, {
      eventSourceInit: {
        fetch: (url, init) =>
          fetch(url, {
            ...init,
            headers: {
              ...(init?.headers ?? {}),
              Authorization: "Bearer test-secret"
            }
          })
      },
      requestInit: {
        headers: {
          Authorization: "Bearer test-secret"
        }
      }
    });
    await clientB.connect(transportB);

    try {
      // 验证握手下发 instructions
      const instructions = clientA.getInstructions();
      assert.ok(instructions && instructions.includes("search_apis") && instructions.includes("get_api_detail"));

      // Client A 查看后端列表、搜索、查单接口详情（$ref 自动解引用）
      const listA1 = JSON.parse((await clientA.callTool({ name: "list_backends", arguments: {} })).content[0].text);
      assert.deepEqual(listA1.backends.map((b) => b.id), ["shared"]);

      const searchA = JSON.parse(
        (await clientA.callTool({ name: "search_apis", arguments: { keyword: "users" } })).content[0].text
      );
      assert.equal(searchA.count, 1);
      assert.equal(searchA.items[0].path, "/api/shared/users");

      const detailA = JSON.parse(
        (
          await clientA.callTool({
            name: "get_api_detail",
            arguments: { path: "/api/shared/users", method: "get", backend: "shared" }
          })
        ).content[0].text
      );
      assert.equal(detailA.responses["200"].schema.properties.name.type, "string");

      // Client B 同时看到 shared 和自己注入的 dev，且能搜到 dev 的接口
      const listB1 = JSON.parse((await clientB.callTool({ name: "list_backends", arguments: {} })).content[0].text);
      assert.deepEqual(
        listB1.backends.map((b) => b.id).sort(),
        ["dev", "shared"]
      );

      const searchB = JSON.parse(
        (await clientB.callTool({ name: "search_apis", arguments: { keyword: "orders" } })).content[0].text
      );
      assert.equal(searchB.count, 1);
      assert.equal(searchB.items[0].backend, "dev");

      // Client A 绝不能看到 Client B 注入的 dev
      const listA2 = JSON.parse((await clientA.callTool({ name: "list_backends", arguments: {} })).content[0].text);
      assert.deepEqual(listA2.backends.map((b) => b.id), ["shared"]);

      // Client A 调用 add_backend(persist=true)：远程模式下仅当前会话生效，不落盘
      const addA = JSON.parse(
        (
          await clientA.callTool({
            name: "add_backend",
            arguments: { id: "personal", url: devUrl, name: "A专属", persist: true }
          })
        ).content[0].text
      );
      assert.equal(addA.scope, "session");
      assert.equal(addA.persisted, false);
      assert.equal(fs.existsSync(tempRuntimeFile), false);

      // Client B 看不到 A 的 personal
      const listB2 = JSON.parse((await clientB.callTool({ name: "list_backends", arguments: {} })).content[0].text);
      assert.equal(listB2.backends.some((b) => b.id === "personal"), false);

      // 验证会话专属后端没有在服务端 cache 目录生成文件
      assert.equal(fs.existsSync(path.join(tempCacheDir, "personal.json")), false);
      assert.equal(fs.existsSync(path.join(tempCacheDir, "dev.json")), false);

      // Client A 移除 shared，仅在 A 的会话隐藏，B 仍可见
      const rmA = JSON.parse(
        (await clientA.callTool({ name: "remove_backend", arguments: { id: "shared" } })).content[0].text
      );
      assert.equal(rmA.status, "removed");
      assert.equal(rmA.scope, "session");
      assert.equal(rmA.available_backends.includes("shared"), false);

      const listB3 = JSON.parse((await clientB.callTool({ name: "list_backends", arguments: {} })).content[0].text);
      assert.equal(listB3.backends.some((b) => b.id === "shared"), true);
    } finally {
      await clientA.close().catch(() => {});
      await clientB.close().catch(() => {});
    }
  } finally {
    await httpHandle.close();
    await new Promise((resolve) => mockSwagger.close(resolve));
    await fsPromises.rm(tempDir, { recursive: true, force: true });
  }
});
