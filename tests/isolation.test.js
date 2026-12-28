import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";

// Must be set before config.js is imported (it reads env at module init).
const tempCacheDir = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-iso-"));
process.env.SWAGGER_CACHE_DIR = tempCacheDir;

const { SwaggerClient } = await import("../src/client.js");
const { SwaggerRegistry } = await import("../src/registry.js");
const { cacheFileFor } = await import("../src/config.js");

const specA = {
  openapi: "3.0.1",
  info: { title: "Backend A", version: "1.0.0" },
  paths: {
    "/api/a/only": { get: { summary: "A 独有接口", tags: ["A"] } },
    "/api/shared/detail": { get: { summary: "共享接口(来自A)", tags: ["Shared"] } }
  },
  components: { schemas: {} }
};

const specB = {
  openapi: "3.0.1",
  info: { title: "Backend B", version: "1.0.0" },
  paths: {
    "/api/b/only": { get: { summary: "B 独有接口", tags: ["B"] } },
    "/api/shared/detail": { get: { summary: "共享接口(来自B)", tags: ["Shared"] } }
  },
  components: { schemas: {} }
};

function mockFetch(map) {
  return async (url) => {
    const spec = map[url];
    if (!spec) {
      return { ok: false, status: 404, statusText: "Not Found" };
    }
    return { ok: true, status: 200, json: async () => spec };
  };
}

test("多后端隔离", async (t) => {
  await t.test("每个后端拥有独立的缓存文件", () => {
    assert.notEqual(cacheFileFor("telemed"), cacheFileFor("teaching"));
    assert.ok(cacheFileFor("telemed").endsWith("telemed.json"));
    // 中文 id 也要能安全落盘
    assert.ok(cacheFileFor("远程医疗").endsWith(".json"));
  });

  await t.test("缓存指纹不匹配时拒绝复用（防止 A 的数据被 B 读到）", async () => {
    const cacheFile = path.join(tempCacheDir, "fingerprint.json");

    const clientA = new SwaggerClient({
      url: "http://a.test/swagger.json",
      sourceId: "a",
      cacheFile,
      fetchFn: mockFetch({ "http://a.test/swagger.json": specA })
    });
    await clientA.getSwaggerData();
    assert.equal(clientA._memoryCache.info.title, "Backend A");

    // 同一个缓存文件，但换了后端地址 -> 必须重新拉取，而不是返回 A 的数据
    let fetched = null;
    const clientB = new SwaggerClient({
      url: "http://b.test/swagger.json",
      sourceId: "b",
      cacheFile,
      fetchFn: async (url) => {
        fetched = url;
        return { ok: true, status: 200, json: async () => specB };
      }
    });

    const data = await clientB.getSwaggerData();
    assert.equal(data.info.title, "Backend B");
    assert.equal(fetched, "http://b.test/swagger.json");
  });

  await t.test("注册表按 id 隔离索引，跨后端搜索带 backend 标识", async () => {
    const registry = new SwaggerRegistry(
      [
        { id: "a", name: "后端A", url: "http://a.test/swagger.json" },
        { id: "b", name: "后端B", url: "http://b.test/swagger.json" }
      ],
      {
        fetchFn: mockFetch({
          "http://a.test/swagger.json": specA,
          "http://b.test/swagger.json": specB
        })
      }
    );

    const a = await registry.load("a");
    const b = await registry.load("b");

    assert.equal(a.endpointCount, 2);
    assert.equal(b.endpointCount, 2);

    // A 的索引里绝不能出现 B 的接口
    assert.equal(a.searchIndex.search("only", "", 10).length, 1);
    assert.equal(a.searchIndex.search("only", "", 10)[0].path, "/api/a/only");
    assert.equal(b.searchIndex.search("only", "", 10)[0].path, "/api/b/only");

    // 同名接口在两个后端各自独立存在
    assert.equal(a.parser.getEndpointDetail("/api/shared/detail", "get").summary, "共享接口(来自A)");
    assert.equal(b.parser.getEndpointDetail("/api/shared/detail", "get").summary, "共享接口(来自B)");

    // 两个缓存文件互不覆盖
    const files = await fs.readdir(tempCacheDir);
    assert.ok(files.includes("a.json"));
    assert.ok(files.includes("b.json"));

    // 未知后端要明确报错
    await assert.rejects(() => registry.load("nope"), /未知后端/);
  });

  await t.test("单个后端挂掉不影响其他后端", async () => {
    const registry = new SwaggerRegistry(
      [
        { id: "good", name: "正常", url: "http://good.test/swagger.json" },
        { id: "dead", name: "宕机", url: "http://dead.test/swagger.json" }
      ],
      {
        fetchFn: mockFetch({ "http://good.test/swagger.json": specA })
      }
    );

    const { ok, failed } = await registry.loadAll();
    assert.equal(ok.length, 1);
    assert.equal(ok[0].id, "good");
    assert.equal(failed.length, 1);
    assert.equal(failed[0].id, "dead");

    const snapshot = registry.describe();
    assert.equal(snapshot.find((s) => s.id === "good").status, "loaded");
    assert.equal(snapshot.find((s) => s.id === "dead").status, "error");
  });

  await fs.rm(tempCacheDir, { recursive: true, force: true });
});
