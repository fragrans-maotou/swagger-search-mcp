import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { SwaggerService } from "../src/server.js";

test("MCP Server Tool Handler tests", async (t) => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-server-test-"));
  const tempCache = path.join(tempDir, "mock_cache.json");

  const mockSwagger = {
    openapi: "3.0.1",
    paths: {
      "/api/node/article": {
        get: {
          summary: "文章详情",
          tags: ["Article"],
          responses: {
            "200": {
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ArticleDto" }
                }
              }
            }
          }
        }
      }
    },
    components: {
      schemas: {
        ArticleDto: {
          type: "object",
          properties: {
            id: { type: "integer" },
            title: { type: "string" }
          }
        }
      }
    }
  };

  try {
    const service = new SwaggerService({
      url: "http://mock.test/swagger.json",
      fetchFn: async () => ({
        ok: true,
        json: async () => mockSwagger
      }),
      cacheFile: tempCache
    });
    await service.init();

    await t.test("search_apis tool logic", () => {
      const results = service.searchIndex.search("article");
      assert.equal(results.length, 1);
      assert.equal(results[0].path, "/api/node/article");
    });

    await t.test("get_api_detail dereferences article DTO", () => {
      const detail = service.parser.getEndpointDetail("/api/node/article", "get");
      assert.ok(detail);
      assert.equal(detail.responses["200"].schema.properties.title.type, "string");
    });
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});
