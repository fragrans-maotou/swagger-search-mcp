import test from "node:test";
import assert from "node:assert/strict";
import { SwaggerSearchIndex } from "../src/search.js";

test("SwaggerSearchIndex tests", async (t) => {
  const mockSwagger = {
    paths: {
      "/api/auth/login": {
        post: {
          tags: ["Auth"],
          summary: "用户登录",
          description: "登录接口"
        }
      },
      "/api/auth/logout": {
        post: {
          tags: ["Auth"],
          summary: "退出登录"
        }
      },
      "/api/course/detail": {
        get: {
          tags: ["Course"],
          summary: "课程详情"
        }
      }
    }
  };

  const index = new SwaggerSearchIndex(mockSwagger);

  await t.test("searches by path", () => {
    const res = index.search("login");
    assert.equal(res.length, 1);
    assert.equal(res[0].path, "/api/auth/login");
    assert.equal(res[0].method, "POST");
  });

  await t.test("searches by Chinese summary", () => {
    const res = index.search("课程");
    assert.equal(res.length, 1);
    assert.equal(res[0].path, "/api/course/detail");
  });

  await t.test("filters by tag", () => {
    const res = index.search("", "Auth");
    assert.equal(res.length, 2);
    const paths = res.map((r) => r.path);
    assert.ok(paths.includes("/api/auth/login"));
    assert.ok(paths.includes("/api/auth/logout"));
  });

  await t.test("lists tags sorted by count", () => {
    const tags = index.listTags();
    assert.equal(tags.length, 2);
    assert.equal(tags[0].tag, "Auth");
    assert.equal(tags[0].count, 2);
    assert.equal(tags[1].tag, "Course");
    assert.equal(tags[1].count, 1);
  });

  await t.test("paginates by tag", () => {
    const page = index.listByTag("Auth", 1, 0);
    assert.equal(page.total, 2);
    assert.equal(page.items.length, 1);
    assert.equal(page.items[0].path, "/api/auth/login");
  });
});
