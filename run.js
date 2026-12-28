#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createMCPServer } from "./src/server.js";
import { startHttpServer } from "./src/httpServer.js";
import { SwaggerRegistry } from "./src/registry.js";
import { SourceStore } from "./src/store.js";
import { CACHE_DIR, BASE_SOURCES_FILE, RUNTIME_SOURCES_FILE } from "./src/config.js";

async function main() {
  const args = process.argv.slice(2);
  const store = new SourceStore();
  const sources = store.load();

  // 懒加载：启动时只登记后端，不拉取 spec。某个后端宕机不会拖垮整个 MCP。
  // 配置改动（文件 mtime 变化）会在下次工具调用时被自动发现并热更新。
  const registry = new SwaggerRegistry(sources, { store });

  if (args.includes("--test")) {
    console.log("=== Swagger MCP (multi-source) Self-Test ===");
    console.log(`配置来源: base=${BASE_SOURCES_FILE}`);
    console.log(`          runtime=${RUNTIME_SOURCES_FILE}`);
    console.log(`后端数量: ${sources.length}`);
    console.log(`缓存目录: ${CACHE_DIR}`);
    if (sources.length === 0) {
      console.log("\n未配置任何 Swagger 后端。请设置 SWAGGER_SOURCE_1，或提供 swagger.sources.json。");
      process.exit(1);
    }
    for (const s of sources) {
      console.log(`  - ${s.id} (${s.name}) [${s.from}] -> ${s.url}`);
    }

    const { ok, failed } = await registry.loadAll();
    console.log(`\n加载成功 ${ok.length} / 失败 ${failed.length}`);

    for (const svc of ok) {
      console.log(`\n[${svc.id}] ${svc.name}`);
      console.log(`  接口总数: ${svc.endpointCount}`);
      console.log(`  实际 spec: ${svc.client.lastFetchUrl || svc.client.url}`);
      console.log(`  缓存文件: ${svc.client.cacheFile}`);
      const tags = svc.searchIndex.listTags().slice(0, 5);
      console.log(`  Top tags: ${tags.map((t) => `${t.tag}(${t.count})`).join(", ")}`);
    }

    for (const f of failed) {
      console.log(`\n[${f.id}] 加载失败: ${f.error}`);
    }

    if (ok.length > 0) {
      console.log("\n搜索验证 ('page'):");
      for (const svc of ok) {
        const res = svc.searchIndex.search("page", "", 3);
        console.log(`  [${svc.id}] ${res.length} 条`);
        for (const r of res) console.log(`    ${r.method} ${r.path} - ${r.summary}`);
      }
    }

    console.log("\nServer verification OK!");
    process.exit(ok.length > 0 ? 0 : 1);
  }

  const portArgIdx = args.findIndex((a) => a === "--port" || a === "-p");
  const cliPort =
    portArgIdx >= 0 && args[portArgIdx + 1] ? Number(args[portArgIdx + 1]) : undefined;

  const useHttp =
    args.includes("--http") ||
    args.includes("--sse") ||
    cliPort !== undefined ||
    /^(http|sse)$/i.test((process.env.MCP_TRANSPORT ?? "").trim()) ||
    Boolean(process.env.MCP_HTTP_PORT);

  if (useHttp) {
    process.env.MCP_TRANSPORT = "http";
    const handle = await startHttpServer(registry, {
      ...(cliPort !== undefined && Number.isFinite(cliPort) ? { port: cliPort } : {})
    });
    console.error(
      `[swagger-search-mcp] 远程中心服务已启动: http://${handle.host}:${handle.port}\n` +
        `  - Streamable HTTP: http://${handle.host}:${handle.port}/mcp\n` +
        `  - SSE Endpoint:    http://${handle.host}:${handle.port}/sse\n` +
        `  - Health Check:    http://${handle.host}:${handle.port}/health\n` +
        `  - Shared Backends: ${sources.length > 0 ? sources.map((s) => s.id).join(", ") : "(暂无，可通过客户端 Header/URL 或 add_backend 接入)"}`
    );

    const shutdown = async () => {
      await handle.close();
      process.exit(0);
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
    return;
  }

  if (sources.length === 0) {
    console.error(
      "[swagger-search-mcp] 当前未配置初始后端，已以空列表启动；可通过 add_backend 运行时添加，或设置 SWAGGER_SOURCE_1 / swagger.sources.json。"
    );
  }

  const server = createMCPServer(registry);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("Fatal error starting Swagger MCP Server:", err);
  process.exit(1);
});
