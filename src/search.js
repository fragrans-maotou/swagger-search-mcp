import { DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT } from "./config.js";

const HTTP_METHODS = new Set(["get", "post", "put", "delete", "patch", "options", "head"]);

export class SwaggerSearchIndex {
  constructor(swaggerData) {
    this.entries = [];
    this.tagCounts = new Map();
    this._buildIndex(swaggerData?.paths || {});
  }

  _buildIndex(paths) {
    for (const [pathStr, pathItem] of Object.entries(paths)) {
      if (!pathItem || typeof pathItem !== "object") continue;

      for (const [methodName, op] of Object.entries(pathItem)) {
        if (!HTTP_METHODS.has(methodName.toLowerCase()) || !op || typeof op !== "object") {
          continue;
        }

        const summary = op.summary || "";
        const description = op.description || "";
        const tags = Array.isArray(op.tags) && op.tags.length > 0 ? op.tags : ["Default"];
        const opId = op.operationId || "";

        for (const t of tags) {
          this.tagCounts.set(t, (this.tagCounts.get(t) || 0) + 1);
        }

        const searchText = `${pathStr} ${summary} ${description} ${tags.join(" ")} ${opId}`.toLowerCase();

        this.entries.push({
          method: methodName.toUpperCase(),
          path: pathStr,
          summary,
          description,
          tags,
          operation_id: opId,
          _searchText: searchText
        });
      }
    }
  }

  search(query = "", tag = "", limit = DEFAULT_SEARCH_LIMIT) {
    const cappedLimit = Math.min(Math.max(1, limit), MAX_SEARCH_LIMIT);
    const trimmedQuery = query.trim().toLowerCase();
    const trimmedTag = tag.trim().toLowerCase();

    const tokens = trimmedQuery.split(/\s+/).filter(Boolean);

    const scoredEntries = [];
    for (const entry of this.entries) {
      if (trimmedTag) {
        const matchesTag = entry.tags.some(
          (t) => t.toLowerCase() === trimmedTag || t.toLowerCase().includes(trimmedTag)
        );
        if (!matchesTag) continue;
      }

      let score = 0;
      if (tokens.length > 0) {
        let allMatched = true;
        for (const token of tokens) {
          if (!entry._searchText.includes(token)) {
            allMatched = false;
            break;
          }
          if (entry.summary.toLowerCase().includes(token)) score += 10;
          if (entry.path.toLowerCase().includes(token)) score += 8;
          if (entry.tags.some((t) => t.toLowerCase().includes(token))) score += 5;
          if (entry.description.toLowerCase().includes(token)) score += 2;
        }
        if (!allMatched) continue;
      } else {
        score = 1;
      }

      scoredEntries.push({ score, entry });
    }

    scoredEntries.sort((a, b) => b.score - a.score);

    return scoredEntries.slice(0, cappedLimit).map(({ entry }) => ({
      method: entry.method,
      path: entry.path,
      summary: entry.summary,
      tags: entry.tags,
      operation_id: entry.operation_id
    }));
  }

  listTags() {
    return Array.from(this.tagCounts.entries())
      .map(([t, count]) => ({ tag: t, count }))
      .sort((a, b) => b.count - a.count);
  }

  listByTag(tag, limit = 20, offset = 0) {
    const tagLower = (tag || "").trim().toLowerCase();
    const matched = [];

    for (const entry of this.entries) {
      if (entry.tags.some((t) => t.toLowerCase() === tagLower || t.toLowerCase().includes(tagLower))) {
        matched.push({
          method: entry.method,
          path: entry.path,
          summary: entry.summary,
          tags: entry.tags,
          operation_id: entry.operation_id
        });
      }
    }

    return {
      total: matched.length,
      offset,
      limit,
      items: matched.slice(offset, offset + limit)
    };
  }
}
