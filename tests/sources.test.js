import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import os from "node:os";

// 把缓存目录指到临时目录，避免测试污染项目内的 cache/
const sharedCacheDir = fsSync.mkdtempSync(path.join(os.tmpdir(), "mcp-src-cache-"));
process.env.SWAGGER_CACHE_DIR = sharedCacheDir;
process.on("exit", () => {
  try {
    fsSync.rmSync(sharedCacheDir, { recursive: true, force: true });
  } catch {
    // ignore
  }
});

const {
  parseSourceString,
  sourcesFromNumberedEnv,
  mergeSources,
  loadSources,
  sanitizeId
} = await import("../src/config.js");
const { SourceStore } = await import("../src/store.js");
const { SwaggerRegistry } = await import("../src/registry.js");

const specX = {
  openapi: "3.0.1",
  paths: { "/api/x": { get: { summary: "X", tags: ["X"] } } },
  components: { schemas: {} }
};

const mockFetch = async (url) =>
  url.includes("/swagger.json")
    ? { ok: true, status: 200, json: async () => specX }
    : { ok: false, status: 404, statusText: "Not Found" };

test("环境变量配置多个后端", async (t) => {
  await t.test("parseSourceString 支持多种写法", () => {
    assert.deepEqual(parseSourceString("a|A端|http://h/a.json|说明"), {
      id: "a",
      name: "A端",
      description: "说明",
      url: "http://h/a.json"
    });
    assert.equal(parseSourceString("a|http://h/a.json").name, "a");
    assert.equal(parseSourceString("http://h/a.json").url, "http://h/a.json");
    assert.equal(parseSourceString("只有id没有url"), null);
  });

  await t.test("SWAGGER_SOURCE_1/_2/_3 可配任意多个，按序号排序", () => {
    const env = {
      SWAGGER_SOURCE_10: "c|C端|http://h/c.json",
      SWAGGER_SOURCE_2: "b|B端|http://h/b.json",
      SWAGGER_SOURCE_1: "a|A端|http://h/a.json|医疗"
    };
    const sources = sourcesFromNumberedEnv(env);
    assert.deepEqual(
      sources.map((s) => s.id),
      ["a", "b", "c"]
    );
    assert.equal(sources[0].description, "医疗");
    assert.equal(sources[0].from, "env");
  });

  await t.test("SWAGGER_SOURCE_ID / _NAME 不会被误当成列表项", () => {
    const sources = sourcesFromNumberedEnv({
      SWAGGER_SOURCE_ID: "legacy",
      SWAGGER_SOURCE_NAME: "旧模式",
      SWAGGER_SOURCE_1: "a|A|http://h/a.json"
    });
    assert.equal(sources.length, 1);
    assert.equal(sources[0].id, "a");
  });

  await t.test("格式写错时报错信息里带上变量名", () => {
    assert.throws(
      () => sourcesFromNumberedEnv({ SWAGGER_SOURCE_1: "没有url" }),
      /SWAGGER_SOURCE_1/
    );
  });
});

test("分层覆盖", async (t) => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-src-"));
  const baseFile = path.join(tempDir, "swagger.sources.json");
  const runtimeFile = path.join(tempDir, "runtime.json");

  await fs.writeFile(
    baseFile,
    JSON.stringify({
      sources: [
        { id: "a", name: "A(基线)", url: "http://h/a.json" },
        { id: "b", name: "B(基线)", url: "http://h/b.json" }
      ]
    })
  );

  await t.test("环境变量按 id 覆盖基线，其余保留", () => {
    const sources = loadSources({
      baseFile,
      runtimeFile,
      env: { SWAGGER_SOURCE_1: "b|B(环境变量)|http://h/b2.json" }
    });
    assert.equal(sources.length, 2);
    assert.equal(sources.find((s) => s.id === "b").url, "http://h/b2.json");
    assert.equal(sources.find((s) => s.id === "b").from, "env");
    assert.equal(sources.find((s) => s.id === "a").from, "file");
  });

  await t.test("运行时文件优先级高于基线、低于环境变量", () => {
    const sources = loadSources({
      baseFile,
      runtimeFile,
      env: {
        SWAGGER_SOURCES: JSON.stringify([
          { id: "a", name: "A(基线)", url: "http://h/a.json" },
          { id: "b", name: "B(基线)", url: "http://h/b.json" }
        ]),
        SWAGGER_SOURCE_1: "c|C|http://h/c.json"
      }
    });
    assert.deepEqual(
      sources.map((s) => s.id),
      ["a", "b", "c"]
    );
  });

  await t.test("SWAGGER_SOURCES 整体替代基线文件", () => {
    const sources = loadSources({
      baseFile,
      runtimeFile,
      env: {
        SWAGGER_SOURCES: JSON.stringify([{ id: "only", url: "http://h/only.json" }])
      }
    });
    assert.deepEqual(
      sources.map((s) => s.id),
      ["only"]
    );
  });

  await t.test("mergeSources 同 id 后者覆盖", () => {
    const merged = mergeSources([
      [{ id: "a", name: "old" }],
      [{ id: "a", name: "new" }]
    ]);
    assert.equal(merged.length, 1);
    assert.equal(merged[0].name, "new");
  });

  await fs.rm(tempDir, { recursive: true, force: true });
});

test("运行时热更新", async (t) => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-hot-"));
  const baseFile = path.join(tempDir, "base.json");
  const runtimeFile = path.join(tempDir, "runtime.json");
  const cacheDir = path.join(tempDir, "cache");

  await fs.writeFile(
    baseFile,
    JSON.stringify({ sources: [{ id: "a", url: "http://a.test/swagger.json" }] })
  );

  await t.test("add_backend 写入运行时文件后立即被识别", async () => {
    const store = new SourceStore({ baseFile, runtimeFile, env: {} });
    const registry = new SwaggerRegistry(store.load(), {
      store,
      fetchFn: mockFetch,
      cacheFile: undefined
    });

    assert.deepEqual(registry.ids(), ["a"]);

    store.upsertRuntime({ id: "b", name: "B", url: "http://b.test/swagger.json" });

    // 无需重启，下次访问自动发现配置变化
    assert.deepEqual(registry.ids(), ["a", "b"]);

    const svc = await registry.load("b");
    assert.equal(svc.endpointCount, 1);
    assert.equal(svc.searchIndex.search("", "", 5)[0].path, "/api/x");
  });

  await t.test("remove_backend 后索引与缓存一起消失", async () => {
    const store = new SourceStore({ baseFile, runtimeFile, env: {} });
    const registry = new SwaggerRegistry(store.load(), { store, fetchFn: mockFetch });

    await registry.load("b");
    registry.removeSource("b");
    store.removeRuntime("b");

    assert.deepEqual(registry.ids(), ["a"]);
    assert.equal(registry.services.has("b"), false);
    await assert.rejects(() => registry.load("b"), /未知后端/);
  });

  await t.test("外部改 url 会让旧索引失效并重新拉取", async () => {
    const store = new SourceStore({ baseFile, runtimeFile, env: {} });
    const registry = new SwaggerRegistry(store.load(), { store, fetchFn: mockFetch });

    const first = await registry.load("a");
    assert.equal(first.url, "http://a.test/swagger.json");

    // 改掉 a 的地址
    store.upsertRuntime({ id: "a", url: "http://a2.test/swagger.json" });
    assert.equal(registry.ids().length, 1);

    const second = await registry.load("a");
    assert.notEqual(second, first, "url 变了必须换实例");
    assert.equal(second.url, "http://a2.test/swagger.json");
  });

  await t.test("配置文件写坏时保持现状而不是崩溃", async () => {
    const store = new SourceStore({ baseFile, runtimeFile, env: {} });
    const registry = new SwaggerRegistry(store.load(), { store, fetchFn: mockFetch });

    await fs.writeFile(runtimeFile, "{ 这不是合法 JSON");
    assert.doesNotThrow(() => registry.ids());
    assert.deepEqual(registry.ids(), ["a"]);
  });

  await fs.rm(tempDir, { recursive: true, force: true });
});

test("sanitizeId 保证 id 可安全用作文件名", () => {
  // 中文 id 原样保留，不同中文 id 不会撞成同一个
  assert.equal(sanitizeId("远程医疗"), "远程医疗");
  assert.equal(sanitizeId("远程教学"), "远程教学");
  assert.equal(sanitizeId("a b/c"), "a-b-c");
  // 路径穿越被消除
  assert.equal(sanitizeId("../etc/passwd"), "etc-passwd");
  assert.notEqual(sanitizeId(".."), "..");
  assert.ok(sanitizeId("***").length > 0);
});
