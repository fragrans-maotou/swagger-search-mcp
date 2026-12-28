# Swagger Search MCP Server

基于 Model Context Protocol (MCP) 构建的多后端 OpenAPI / Swagger 接口搜索与单接口按需解析服务，支持 AI 助手（如 Antigravity、Claude、Cursor 等）以**极低 Token 消耗**（99.8%+ 压缩率）检索并展开任意后端接口定义。

支持**两种运行模式**：

| 模式 | 适用场景 | 客户端要求 | 多人隔离 |
| :--- | :--- | :--- | :--- |
| **中心服务器模式（HTTP / SSE + Docker）** | **团队共享推荐**：部署在一台内网/云服务器上，全员直连线上地址 | **免装 Node.js / Git**，直接填 URL（可选带自己的 Swagger 地址） | ✅ 会话级隔离，增删/注入后端互不干扰 |
| **本地进程模式（Stdio / `npx`）** | 个人本机使用，由 MCP 客户端拉起本地子进程 | 需本机安装 Node.js（≥ 18）和 Git | 单机独享，支持三层热更新配置 |

---

## 方式一：中心服务器远程部署（Docker + HTTP / SSE，团队推荐）

本服务原生支持 **Streamable HTTP（`/mcp`）** 与 **传统 SSE（`/sse` + `/messages`）** 双协议，并内置**握手 `instructions` 下发**、**`/health` 健康检查**、**可选网关鉴权（`MCP_AUTH_TOKEN`）**、**会话闲置自动回收**与**多用户会话隔离**。

### 1. 服务端部署（管理员操作一次）

#### 方法 A：克隆仓库后 Docker Compose 一键启动（推荐）

```bash
git clone <your-repo-url>
cd swagger-search-mcp

# 可选：预置公司统一的共享后端（也可启动后由各成员自带或挂载 swagger.sources.json）
SWAGGER_SOURCE_1="service-a|示例后端A|http://your-backend-host:8080/swagger/v1/swagger.json|核心业务" \
SWAGGER_SOURCE_2="service-b|示例后端B|http://your-backend-host:8081/swagger/swagger.json|教学业务" \
docker compose up -d --build
```

#### 方法 B：免 `git clone`，单文件 `docker-compose.yml` 直接从仓库构建

```yaml
services:
  swagger-search-mcp:
    build: <your-repo-url>#main
    container_name: swagger-search-mcp
    restart: unless-stopped
    ports:
      - "${MCP_HTTP_PORT:-3000}:3000"
    environment:
      TZ: Asia/Shanghai
      MCP_TRANSPORT: http
      MCP_HTTP_HOST: 0.0.0.0
      MCP_HTTP_PORT: 3000
      SWAGGER_DISABLE_PERSIST: "true"
      MCP_AUTH_TOKEN: ${MCP_AUTH_TOKEN:-}
      SWAGGER_SOURCE_1: ${SWAGGER_SOURCE_1:-}
      SWAGGER_SOURCE_2: ${SWAGGER_SOURCE_2:-}
```

然后直接执行：

```bash
docker compose up -d --build
```

#### 方法 C：不用 Docker，直接用 Node.js 启动

```bash
git clone <your-repo-url>
cd swagger-search-mcp
npm install
MCP_HTTP_PORT=3000 \
SWAGGER_SOURCE_1="service-a|示例后端A|http://your-backend-host:8080/swagger/v1/swagger.json|核心业务" \
npm run start:http
```

#### 验证部署与常用运维命令

```bash
# 1. 健康检查（返回 {"status":"ok", ...} 即表示服务正常）
curl http://你的服务器IP:3000/health

# 2. 查看实时日志
docker compose logs -f

# 3. 拉取最新代码并重建更新容器
git pull && docker compose up -d --build

# 4. 停止并移除容器
docker compose down
```

启动后线上提供以下端点：
- **Streamable HTTP（MCP 新标准）**：`http://<server-ip>:3000/mcp`
- **SSE（兼容传统 SSE 客户端）**：`http://<server-ip>:3000/sse`（消息投递：`POST /messages`）
- **健康检查**：`http://<server-ip>:3000/health`

---

### 2. 团队成员接入指南

团队成员**无需安装 Node.js 或 Git**，在自己的 MCP 客户端中直接配置线上地址即可（参考 [`config.example.json`](config.example.json)）：

#### 接入方式 1：直连公司共享后端（推荐）

```json
{
  "mcpServers": {
    "swagger-api": {
      "type": "streamable-http",
      "url": "http://你的MCP服务器IP:3000/mcp"
    }
  }
}
```

> 若服务端启用了 `MCP_AUTH_TOKEN`，在配置中增加 `"headers": { "Authorization": "Bearer 你的服务端密钥" }` 即可。

#### 接入方式 2：通过 `headers` 或 URL 参数自带多个个人/开发后端（会话级隔离）

- **Headers 方式（推荐，支持 `X-Swagger-Source-1..N` 编号式多个后端，与本地 `SWAGGER_SOURCE_1..N` 风格一致）**：
  ```json
  {
    "mcpServers": {
      "swagger-api": {
        "type": "streamable-http",
        "url": "http://你的MCP服务器IP:3000/mcp",
        "headers": {
          "X-Swagger-Source-1": "service-a|OrderService|http://your-dev-host:8080/swagger/v1/swagger.json|order and payment APIs",
          "X-Swagger-Source-2": "service-b|TeachService|http://your-dev-host:8081/swagger/swagger.json|course and exam APIs"
        }
      }
    }
  }
  ```
  - 也支持简写 `"service-a|http://your-dev-host:8080/swagger/v1/swagger.json"` 或单条 `X-Swagger-Source`；
  - 也支持 `X-Swagger-Sources` 传入分号 `;` 分隔的多条字符串或 JSON 数组。

> [!TIP]
> **关于 HTTP Header 里的中文**：HTTP 协议规范规定 Header 值不能直接包含未编码的中文字符（Node / Cursor / Antigravity 客户端会报 `ByteString` 错误）。
> - 在 `headers` 中，推荐写 **英文名称/说明**、简写 `id|url`，或使用 **URL 编码** / **`base64:<utf8-base64>` 前缀**（服务端会自动解码还原中文）。
> - 如果想直接写明文中文名称和说明，有三种更省心的方式：① 配在服务端环境变量 `SWAGGER_SOURCE_1..N` 或 `swagger.sources.json`（全员共享，无编码限制）；② 写在下方 URL 查询参数 `?source=...` 里；③ 对话中调用 `add_backend`。

- **URL 查询参数方式（适合 SSE 客户端或仅支持填 URL 的客户端，支持重复 `?source=` 或 `?source_1=&source_2=`）**：
  ```json
  {
    "mcpServers": {
      "swagger-api": {
        "type": "sse",
        "url": "http://你的MCP服务器IP:3000/sse?source_1=service-a|订单服务|http://your-dev-host:8080/swagger/v1/swagger.json|订单与支付接口&source_2=service-b|教学服务|http://your-dev-host:8081/swagger/swagger.json|课程与考试接口"
      }
    }
  }
  ```

#### 后端字符串格式说明（`id|名称|url|业务说明`）

无论是 `X-Swagger-Source-1..N`、`?source_1=...` 还是环境变量 `SWAGGER_SOURCE_1..N`，都共用同一套 `|` 分隔格式。四个位置分别代表：

| 位置 | 字段名 | 必填 | 实际作用（给谁看 / 用来干什么） |
| :--- | :--- | :--- | :--- |
| 第 1 段 | `id` | 必填 | **后端唯一标识**。用作 `search_apis` / `get_api_detail` 等工具的 `backend` 参数取值、返回结果里的 `backend` 字段、去重/覆盖键，以及共享模式下的缓存文件名（`cache/<id>.json`）。 |
| 第 2 段 | `name` | 可选 | **展示名称**。展示在 `list_backends` 和工具描述中，方便人眼和 AI 快速识别这是哪个服务（省略时默认等于 `id`）。 |
| 第 3 段 | `url` | 必填 | **Swagger / OpenAPI 文档地址**。支持 `swagger.json` / `v1/swagger.json` / `v3/api-docs`，也支持直接填 Swagger UI 页面（会自动发现真实 spec URL）。 |
| 第 4 段 | `description` | 可选 | **业务职责说明（不是别名）**。会直接注入 `list_backends` 的工具描述中，让 AI 在多后端场景下能准确判断「某个功能该去哪个后端搜」。 |

支持的 4 种写法（完整写法与简写都会被自动识别）：

```text
# 1. 完整写法（推荐，多后端时 AI 选后端最准）
id|名称|url|业务说明
例：service-a|订单服务|http://your-dev-host:8080/swagger/v1/swagger.json|负责订单、支付、退款接口

# 2. 省略名称（name 自动取 id）
id|url|业务说明
例：service-a|http://your-dev-host:8080/swagger/v1/swagger.json|负责订单与支付接口

# 3. 极简写法（只要 id 和地址）
id|url
例：service-a|http://your-dev-host:8080/swagger/v1/swagger.json

# 4. 裸 URL（id 自动根据 URL 生成）
url
例：http://your-dev-host:8080/swagger/v1/swagger.json
```

#### 接入方式 3：对话中调用 `add_backend` 临时添加

直接让 AI 调用 `add_backend(id, url, name?, description?)`。远程模式下默认开启 `SWAGGER_DISABLE_PERSIST=true`，**仅在当前会话生效、不落盘、不污染其他成员与共享缓存**。

> [!WARNING]
> **线上安全提示**：仅限公司内网使用时可直接用 `http://`；若需公网访问，请在前方加一层 **HTTPS 反向代理**（如 Nginx / Caddy）并配置 `MCP_AUTH_TOKEN`。

---

### 3. 服务端环境变量一览

| 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `MCP_TRANSPORT` | `stdio` | 设为 `http`（或传 `--http` 参数）启动远程 HTTP/SSE 中心服务 |
| `MCP_HTTP_PORT` | `3000` | HTTP/SSE 监听端口 |
| `MCP_HTTP_HOST` | `0.0.0.0` | HTTP/SSE 监听地址 |
| `MCP_AUTH_TOKEN` | 空（不鉴权） | 可选网关访问密钥；设置后客户端需携带 `Authorization: Bearer <token>` 或 `X-MCP-Token` |
| `MCP_SESSION_TTL_MS` | `7200000` (2h) | 远程闲置会话自动回收超时时间（毫秒） |
| `SWAGGER_DISABLE_PERSIST` | HTTP 模式默认 `true` | 禁止 `add_backend`/`remove_backend` 修改服务端磁盘配置，改为会话级隔离生效 |
| `SWAGGER_SOURCE_1..N` | - | 编号式后端注入，格式 `id\|名称\|url\|业务说明`（也支持 `id\|url` 或裸 `url`） |
| `SWAGGER_SOURCES` | - | 后端列表（内联 JSON 或文件路径），整体替代基线文件 |
| `SWAGGER_SOURCES_FILE` | `./swagger.sources.json` | 团队共享基线配置文件路径 |
| `SWAGGER_RUNTIME_FILE` | `./.swagger.sources.local.json` | 本地运行时配置文件路径 |
| `SWAGGER_CACHE_DIR` | `./cache` | 共享后端缓存目录（按 `<backend-id>.json` 分文件隔离） |
| `SWAGGER_CACHE_TTL` | `0` | 缓存有效期（秒），`0` 表示不过期（用 `refresh_api_cache` 强制刷新） |
| `SWAGGER_TIMEOUT` | `10000` | 拉取 spec 的 HTTP 超时（毫秒） |
| `SWAGGER_URL` | - | 单后端兼容模式下的 spec 地址 |

---

## 方式二：本地进程模式（Stdio / `npx`，个人本机使用）

### 1. 安装 Node.js 与 Git

- **Node.js（≥ 18）**：[https://nodejs.org/](https://nodejs.org/)
- **Git**：[https://git-scm.com/download/win](https://git-scm.com/download/win)

### 2. 配置 MCP 客户端

#### 使用 `npx` 直接拉取运行

```json
{
  "mcpServers": {
    "swagger-api": {
      "command": "npx",
      "args": ["-y", "git+<your-repo-url>"],
      "env": {
        "SWAGGER_SOURCE_1": "service-a|示例后端A|http://your-backend-host:8080/swagger/v1/swagger.json|核心业务",
        "SWAGGER_SOURCE_2": "service-b|示例后端B|http://your-backend-host:8081/swagger/swagger.json|教学业务"
      }
    }
  }
}
```

#### 或使用本地克隆目录

复制 [`swagger.sources.example.json`](swagger.sources.example.json) 为 `swagger.sources.json` 并填入实际地址，然后配置：

```json
{
  "mcpServers": {
    "swagger-api": {
      "command": "node",
      "args": ["/path/to/swagger-search-mcp/run.js"]
    }
  }
}
```

### 3. 三层配置与热更新

| 层 | 位置 | 用途 | 改了要重启吗 |
| :--- | :--- | :--- | :--- |
| 基线 | `swagger.sources.json` | 团队/本地基线（默认 gitignore） | 否，下次调用自动生效 |
| 运行时 | `.swagger.sources.local.json` | 本机私有，`add_backend` 自动写入 | 否 |
| 环境变量 | `SWAGGER_SOURCE_1` / `_2` / ... | 临时注入、CI、Docker 部署 | 进程重启才重读 env |

**优先级：环境变量 > 运行时文件 > 基线文件**（同 `id` 覆盖，其余保留）。

### 4. 本地开发与测试

```bash
# 安装依赖
npm install

# 运行全部单元测试（含多后端隔离、热更新、HTTP/SSE 与会话隔离测试）
npm test

# 连接真实后端自检：逐后端打印接口数、实际 spec、缓存文件、配置来源
npm run self-test

# 本地启动 HTTP/SSE 中心服务
npm run start:http
```

---

## 模块化工具清单

> [!TIP]
> **AI 高效省 Token 特性（全客户端自动生效）**：
> - **服务端内置 `instructions`**：连接远程 HTTP/SSE 或本地 Stdio 后，MCP 握手自动下发两步查询与多后端区分规范。
> - **超低 Token 消耗**：3MB 全量文档不直接给大模型，`search_apis` 返回轻量列表，`get_api_detail` 只返回单接口自包含规格（1~5KB，自动递归展开 `$ref`）。
> - **强隔离与歧义拦截**：每个后端独立索引、独立缓存文件（带 spec URL 指纹）；同一 `path` 在多个后端都存在时返回 `ambiguous: true` 要求指定 `backend`。
> - **懒加载与 spec 自动发现**：启动时不拉取 spec，配置成 `swagger/index.html` 也能自动找到真正的 `swagger.json`。

| 工具 | 参数 | 说明 |
| :--- | :--- | :--- |
| `list_backends` | - | 列出所有后端（id、名称、接口数、状态、来源 file/runtime/env/session） |
| `add_backend` | `id`, `url`, `name?`, `description?`, `persist?` | 运行时新增/更新后端（先探测可达性，失败自动回滚；远程模式下仅会话生效） |
| `remove_backend` | `id` | 移除后端（远程模式下仅在当前会话隐藏，不影响其他用户） |
| `reload_backends` | - | 重新读取三层配置并热更新 |
| `search_apis` | `keyword`, `tag`, `limit`, `backend?` | 模糊搜索，返回带 `backend` 字段的轻量列表 |
| `get_api_detail` | `path`, `method`, `backend?` | 单接口完整规格，递归内联展开 Schema |
| `list_api_tags` | `backend?` | 各后端业务模块及接口数统计 |
| `list_apis_by_tag` | `tag`, `limit`, `offset`, `backend?` | 按模块分页浏览 |
| `refresh_api_cache` | `backend?` | 强制重拉 spec 并更新缓存 |

---

## 目录结构

```text
swaager/
├── Dockerfile                   # 生产容器镜像构建配置（东八区 + /health 探活）
├── docker-compose.yml           # Docker Compose 一键部署配置
├── .dockerignore                # Docker 构建忽略清单
├── config.example.json          # MCP 客户端服务配置示例（Streamable HTTP）
├── swagger.sources.example.json # 多后端来源配置示例（脱敏模板）
├── package.json                 # 包信息、bin 入口、依赖与测试脚本
├── run.js                       # 入口：支持默认 stdio、--http/--sse 远程模式与 --test 自检
├── LICENSE                      # MIT 许可证
├── README.md                    # 项目说明文档
├── src/
│   ├── config.js                # 三层配置解析、环境变量与安全 id 工具
│   ├── store.js                 # 配置持久化存储与 mtime/env 指纹检测
│   ├── client.js                # Spec 拉取、UI 页面自动发现、分后端带指纹缓存
│   ├── parser.js                # OpenAPI 3.0 递归 $ref 解引用与单接口精简提取
│   ├── search.js                # 内存轻量索引与多字段模糊检索
│   ├── registry.js              # 多后端注册表（SwaggerRegistry）与会话级隔离（SessionRegistry）
│   ├── server.js                # MCP Server 定义、instructions 下发与 9 个工具处理器
│   └── httpServer.js            # 远程中心服务：Streamable HTTP (/mcp)、SSE (/sse + /messages)、/health、鉴权与会话回收
└── tests/
    ├── client.test.js           # 缓存与拉取单测
    ├── isolation.test.js        # 多后端隔离与指纹校验单测
    ├── parser.test.js           # Schema 解引用与防循环单测
    ├── search.test.js           # 搜索与分类统计单测
    ├── server.test.js           # 服务端工具逻辑单测
    ├── sources.test.js          # 三层配置与热更新单测
    └── http_server.test.js      # 远程 HTTP/SSE、鉴权、instructions 与多用户隔离集成单测
```

---

## 许可证

本项目采用 [MIT License](LICENSE) 开源。
