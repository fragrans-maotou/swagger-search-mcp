import { MAX_REF_DEPTH } from "./config.js";

export class SwaggerParser {
  constructor(swaggerData) {
    this.rawData = swaggerData || {};
    this.componentsSchemas =
      swaggerData?.components?.schemas ||
      swaggerData?.definitions ||
      {};
    this.paths = swaggerData?.paths || {};
  }

  resolveSchema(schema, visited = new Set(), depth = 0) {
    if (!schema || typeof schema !== "object") {
      return schema;
    }

    if (Array.isArray(schema)) {
      return schema.map((item) => this.resolveSchema(item, visited, depth));
    }

    // Handle $ref
    if (schema.$ref) {
      const refStr = schema.$ref;
      if (depth >= MAX_REF_DEPTH) {
        return { $ref: refStr, _note: "max_depth_reached" };
      }

      const schemaName = refStr.split("/").pop();
      if (visited.has(schemaName)) {
        return { $ref: refStr, _circular: true };
      }

      const target = this.componentsSchemas[schemaName];
      if (!target) {
        return { $ref: refStr, _error: "reference_not_found" };
      }

      const newVisited = new Set(visited);
      newVisited.add(schemaName);

      // Deep clone target to avoid mutating original
      const clonedTarget = JSON.parse(JSON.stringify(target));
      const resolvedTarget = this.resolveSchema(clonedTarget, newVisited, depth + 1);

      // Merge sibling properties
      for (const [k, v] of Object.entries(schema)) {
        if (k !== "$ref" && !(k in resolvedTarget)) {
          resolvedTarget[k] = v;
        }
      }
      return resolvedTarget;
    }

    const result = {};
    for (const [k, v] of Object.entries(schema)) {
      if (k === "properties" && v && typeof v === "object" && !Array.isArray(v)) {
        result.properties = {};
        for (const [propName, propDef] of Object.entries(v)) {
          result.properties[propName] = this.resolveSchema(propDef, visited, depth);
        }
      } else if (k === "items" && v) {
        result.items = this.resolveSchema(v, visited, depth);
      } else if (["allOf", "anyOf", "oneOf"].includes(k) && Array.isArray(v)) {
        result[k] = v.map((sub) => this.resolveSchema(sub, visited, depth));
      } else if (v && typeof v === "object") {
        result[k] = this.resolveSchema(v, visited, depth);
      } else {
        result[k] = v;
      }
    }

    return result;
  }

  getEndpointDetail(pathStr, methodStr) {
    const methodLower = (methodStr || "").toLowerCase().trim();
    let pathItem = this.paths[pathStr];

    if (!pathItem) {
      for (const [p, item] of Object.entries(this.paths)) {
        if (p.toLowerCase() === pathStr.toLowerCase().trim()) {
          pathItem = item;
          pathStr = p;
          break;
        }
      }
    }

    if (!pathItem || !pathItem[methodLower]) {
      return null;
    }

    const operation = pathItem[methodLower];

    const detail = {
      path: pathStr,
      method: methodLower.toUpperCase(),
      summary: operation.summary || "",
      description: operation.description || "",
      tags: operation.tags || []
    };

    if (operation.operationId) {
      detail.operation_id = operation.operationId;
    }
    if (operation.deprecated) {
      detail.deprecated = true;
    }

    // Extract parameters
    if (Array.isArray(operation.parameters) && operation.parameters.length > 0) {
      detail.parameters = operation.parameters.map((param) => {
        const pInfo = {
          name: param.name,
          in: param.in,
          required: Boolean(param.required),
          description: param.description || ""
        };
        if (param.schema) {
          pInfo.schema = this.resolveSchema(param.schema);
        }
        return pInfo;
      });
    }

    // Extract requestBody
    if (operation.requestBody && typeof operation.requestBody === "object") {
      const rbInfo = {
        required: Boolean(operation.requestBody.required),
        description: operation.requestBody.description || ""
      };
      const contentMap = operation.requestBody.content || {};

      let selectedMedia = null;
      let selectedCt = null;
      for (const ct of [
        "application/json",
        "application/json-patch+json",
        "text/json",
        "application/*+json"
      ]) {
        if (contentMap[ct]) {
          selectedMedia = contentMap[ct];
          selectedCt = ct;
          break;
        }
      }

      if (!selectedMedia && Object.keys(contentMap).length > 0) {
        const firstKey = Object.keys(contentMap)[0];
        selectedCt = firstKey;
        selectedMedia = contentMap[firstKey];
      }

      if (selectedMedia) {
        rbInfo.content_type = selectedCt;
        if (selectedMedia.schema) {
          rbInfo.schema = this.resolveSchema(selectedMedia.schema);
        }
      }
      detail.request_body = rbInfo;
    }

    // Extract responses
    if (operation.responses && typeof operation.responses === "object") {
      const cleanedResponses = {};
      for (const [statusCode, respData] of Object.entries(operation.responses)) {
        if (!respData || typeof respData !== "object") continue;

        const respInfo = {
          description: respData.description || ""
        };
        const contentMap = respData.content || {};

        let selectedMedia = null;
        for (const ct of [
          "application/json",
          "text/json",
          "text/plain",
          "application/*+json"
        ]) {
          if (contentMap[ct]) {
            selectedMedia = contentMap[ct];
            break;
          }
        }

        if (!selectedMedia && Object.keys(contentMap).length > 0) {
          selectedMedia = Object.values(contentMap)[0];
        }

        if (selectedMedia && selectedMedia.schema) {
          respInfo.schema = this.resolveSchema(selectedMedia.schema);
        }

        cleanedResponses[statusCode] = respInfo;
      }
      detail.responses = cleanedResponses;
    }

    return detail;
  }
}
