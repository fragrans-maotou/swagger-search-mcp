import test from "node:test";
import assert from "node:assert/strict";
import { SwaggerParser } from "../src/parser.js";

test("SwaggerParser tests", async (t) => {
  const mockSwagger = {
    openapi: "3.0.1",
    info: { title: "Test Node System", version: "1.0.0" },
    paths: {
      "/api/node/user": {
        post: {
          tags: ["UserModule"],
          summary: "创建节点用户",
          description: "详细描述",
          parameters: [
            {
              name: "traceId",
              in: "header",
              description: "追踪ID",
              required: false,
              schema: { type: "string" }
            }
          ],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/UserCreateReq" }
              }
            }
          },
          responses: {
            "200": {
              description: "成功",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/UserResp" }
                }
              }
            }
          }
        }
      }
    },
    components: {
      schemas: {
        UserCreateReq: {
          type: "object",
          properties: {
            username: { type: "string", description: "用户名" },
            profile: { $ref: "#/components/schemas/ProfileDto" }
          }
        },
        ProfileDto: {
          type: "object",
          properties: {
            bio: { type: "string", description: "个性签名" }
          }
        },
        UserResp: {
          type: "object",
          properties: {
            id: { type: "integer" }
          }
        },
        UnrelatedGiantSchema: {
          type: "object",
          properties: { secret: { type: "string" } }
        }
      }
    }
  };

  const parser = new SwaggerParser(mockSwagger);

  await t.test("extracts and dereferences single endpoint", () => {
    const detail = parser.getEndpointDetail("/api/node/user", "POST");
    assert.ok(detail);
    assert.equal(detail.path, "/api/node/user");
    assert.equal(detail.method, "POST");
    assert.equal(detail.summary, "创建节点用户");
    assert.deepEqual(detail.tags, ["UserModule"]);

    // Parameter check
    assert.equal(detail.parameters.length, 1);
    assert.equal(detail.parameters[0].name, "traceId");

    // Request body dereference check
    const reqSchema = detail.request_body.schema;
    assert.equal(reqSchema.type, "object");
    assert.ok(reqSchema.properties.username);
    assert.equal(reqSchema.properties.profile.properties.bio.type, "string");

    // Response check
    assert.equal(detail.responses["200"].schema.properties.id.type, "integer");

    // Ensure unrelated schema was NOT bundled
    const str = JSON.stringify(detail);
    assert.ok(!str.includes("UnrelatedGiantSchema"));
  });

  await t.test("handles circular references gracefully", () => {
    const circularSwagger = {
      paths: {
        "/tree": {
          get: {
            responses: {
              "200": {
                content: {
                  "application/json": {
                    schema: { $ref: "#/components/schemas/TreeDto" }
                  }
                }
              }
            }
          }
        }
      },
      components: {
        schemas: {
          TreeDto: {
            type: "object",
            properties: {
              id: { type: "string" },
              child: { $ref: "#/components/schemas/TreeDto" }
            }
          }
        }
      }
    };

    const circParser = new SwaggerParser(circularSwagger);
    const detail = circParser.getEndpointDetail("/tree", "get");
    assert.ok(detail);
    const child = detail.responses["200"].schema.properties.child;
    assert.ok(child.$ref || child._circular);
  });
});
