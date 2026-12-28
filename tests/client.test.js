import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";

import { SwaggerClient } from "../src/client.js";

test("SwaggerClient caching and fetching tests", async (t) => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-test-"));
  const tempCache = path.join(tempDir, "test_cache.json");

  const mockSwagger = {
    openapi: "3.0.1",
    info: { title: "Test Node Swagger", version: "1.0.0" },
    paths: {
      "/api/node/test": {
        get: {
          summary: "Node测试接口",
          tags: ["NodeTest"]
        }
      }
    },
    components: { schemas: {} }
  };

  await t.test("uses disk cache when available", async () => {
    await fs.writeFile(tempCache, JSON.stringify(mockSwagger), "utf-8");
    let fetchCalled = false;
    const client = new SwaggerClient({
      url: "http://fake-url/swagger.json",
      cacheFile: tempCache,
      fetchFn: async () => {
        fetchCalled = true;
        return { ok: true, json: async () => mockSwagger };
      }
    });

    const data = await client.getSwaggerData();
    assert.equal(data.info.title, "Test Node Swagger");
    assert.equal(fetchCalled, false, "Should not have called fetch when cache exists");
  });

  await t.test("fetches from remote when cache is missing", async () => {
    let fetchCalled = false;
    const client = new SwaggerClient({
      url: "http://fake-url/swagger.json",
      cacheFile: tempCache + ".missing.json",
      fetchFn: async () => {
        fetchCalled = true;
        return {
          ok: true,
          status: 200,
          json: async () => mockSwagger
        };
      }
    });

    const data = await client.getSwaggerData();
    assert.equal(data.info.title, "Test Node Swagger");
    assert.equal(fetchCalled, true, "Should call fetch when cache missing");
  });

  await t.test("forceRefresh re-fetches and updates cache", async () => {
    const updatedSwagger = {
      ...mockSwagger,
      info: { title: "Updated Node Swagger", version: "2.0.0" }
    };
    let fetchCalled = false;
    const client = new SwaggerClient({
      url: "http://fake-url/swagger.json",
      cacheFile: tempCache,
      fetchFn: async () => {
        fetchCalled = true;
        return {
          ok: true,
          status: 200,
          json: async () => updatedSwagger
        };
      }
    });

    const data = await client.getSwaggerData(true);
    assert.equal(data.info.title, "Updated Node Swagger");
    assert.equal(fetchCalled, true);

    const onDisk = JSON.parse(await fs.readFile(tempCache, "utf-8"));
    // Cache is now written as an envelope: { _meta, data }
    const onDiskData = onDisk.data || onDisk;
    assert.equal(onDiskData.info.title, "Updated Node Swagger");
    assert.equal(onDisk._meta.version, 2);
    assert.ok(onDisk._meta.fetched_at);
  });

  // Cleanup temp dir
  await fs.rm(tempDir, { recursive: true, force: true });
});
