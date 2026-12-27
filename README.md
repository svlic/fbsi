# FBSI（FBSuperintelligence）· 股票深度研究

FBSI（FBSuperintelligence）是一套基于全栈 TypeScript（Node.js 22 + Hono + Preact + 内置 `node:sqlite`）构建的多智能体股票深度研究与估值工作台。输入证券代码或公司名（支持中英文别名及多行研究问题），系统自动调度 14 节点并发研究 DAG（涵盖规划、数据采集、商业模式/产品竞争力/行业供需三路并行深研、财务估值、条件触发缺口补查核验与终审），结合行情/财报事实、联网检索与程序化估值复算生成结构化研究报告，并完整保存每次研究的独立版本。

> **免责声明**：本工具及生成报告仅供研究参考，不构成任何投资建议或买卖依据。

报告开篇先给出现价判断、情景化仓位动作与失效条件；专题结论分别融入业务模式、产品矩阵与技术竞争力、行业供需及财务质量章节，随后对照估值敏感性、市场一致预期、量价走势及未来四个季度的验证催化剂；研究任务、缺口补查闭环记录、公开披露边界、历史财务、计算口径与引用来源完整保留在附录中。系统 100% 向后兼容既有 `research.db` SQLite 数据库中的历史任务、设置与 Prompt 覆盖。

---

## 快速启动（Docker Compose）

在仓库根目录执行（需 Docker Engine 与 Compose v2+）：

```sh
cp .env.example .env  # 首次可选；不要覆盖已有配置
docker compose -f compose.yaml up -d --pull always --no-build
docker compose -f compose.yaml logs -f
```

- 每次推送到 `main` 时，GitHub Actions（`.github/workflows/ci.yml`）在通过 lint、typecheck、全量测试、构建及容器 `/healthz` 冒烟校验后，自动发布多架构镜像 `ghcr.io/svlic/fbsi:latest`（同时支持 `linux/amd64` 与 `linux/arm64`）及 `sha-<完整提交哈希>` 标签。
- 需要从本地源码构建运行时执行：

```sh
docker compose -f compose.yaml up -d --build --pull never
```

- 服务默认监听 `8787` 端口（可在 `.env` 中修改 `FBSI_PORT`，或在 `.env` 设置 `FBSI_IMAGE` 指向自定义镜像），打开 `http://<服务器地址>:8787/` 即可使用。健康检查端点为 `GET /healthz`。
- `docker compose -f compose.yaml down` 停止容器并保留 `reports` 数据卷（容器内数据目录为 `/data`）。

**部署安全提醒**：任何能访问该端口的人均可读写报告、修改配置并调用付费模型。请通过防火墙限制源站端口仅允许反向代理访问，由反向代理负责 HTTPS、鉴权、Host 校验与安全响应头；反代层请勿缓存 `/api/*`，且对 `/api/jobs/*/events`（SSE 进度流）关闭代理缓冲（应用已返回 `X-Accel-Buffering: no`）。请保持单进程单副本运行。

---

## 模型配置、Prompt 管理、断点续跑与 Trace 导出

未配置模型时仍可搜索证券、阅读并导出历史报告，但无法新建或恢复研究任务。

### 1. 模型与接口要求

- 在页面右上角「设置」中填写 OpenAI 兼容接口的 **Base URL**（如 `https://example.com/v1`）、**模型名称** 与 **API Key**。
- 所有研究角色共用该接口与模型，需支持 **`/responses`** 端点、Bearer 认证与原生 **`web_search`** 工具。
- 结构化整理默认优先使用 **Strict JSON Schema**（`text.format.type = "json_schema"`）；若上游网关或模型不支持严格 Schema，适配器会自动识别并无感降级回 JSON 文本模式与本地 Zod 严格校验。
- 环境变量 `LLM_BASE`、`LLM_MODEL`、`LLM_KEY` 仅作为数据库首次保存前的默认值；保存后以服务端 SQLite 为准，修改 Base URL 会自动清除旧密钥。数据库文件权限自动收敛为 `0600`，API 响应永不回传明文密钥。

### 2. 在线 Prompt 覆盖

- 可在设置页（对应 `/api/prompts` 接口）在线查看和覆写 28 项角色规则、研究焦点与估值方法提示词，支持单项重置与全部恢复默认；留空或恢复默认文本会自动清除覆盖项。

### 3. 超时控制、并发调度与断点续跑

- 每个研究节点按各自搜索配额（可在设置中调整 `search_budgets` 与拆解深度 `max_depth`）独立发起原生 `web_search` 与结构化整理；节点内同层独立搜索单元在全局并发信号量下并行执行，追问规则按节点职责严格隔离，避免跨节点重复检索。
- `verify` 缺口补查节点在估值后、终审前条件触发：若上游无未闭环公开披露缺口则零开销直通；存在高优先级公开缺口或同业口径疑点时定向补查并回传终审节点。
- **口径提示与降级状态分离**：数据商口径异常（如同业异常远期倍数、提前收盘半日市等）通过 `advisories` 通道透明披露并交由下游核查，不再误将正常完成的节点或整份任务标为 `Partial`（部分成功）；`Partial` 严格保留给真实的数据采集失败或计算降级。
- **同步模式**（默认 `store: false`）与 **后台生成模式**（`background: true, store: true`）均受支持：后台模式下取得 `response_id` 会立即持久化到 SQLite；刷新上游步骤时若检测到下游存在未取回的 `response_id`，接口返回 `HTTP 409` 予以保护，避免重复计费或状态覆盖。
- 实时进度通过 SSE（`/api/jobs/:id/events`，15 秒心跳）推送；关闭标签页不会中断后台任务。任务中断或部分完成（`Partial`）后可在历史记录中一键恢复，并在新报告生成前继续查阅/导出刷新前的 `previous_report`（`?previous=true`）。
- **硬性证据门禁**：若接口拒绝请求、没有已完成的 `web_search_call` 或缺少有效 `url_citation`，研究将直接失败而不会退回离线臆测。

### 4. Trace 导出与零成本离线回放

- 每个研究任务均提供 `GET /api/jobs/:id/trace` 导出标准化 `TraceBundle` JSON（自动脱敏隐藏 API Key 等敏感凭据），可直接交给离线回放 CLI（`pnpm replay`）在毫秒级复算估值、重组报告并验证导出，全程零 LLM / 网络开销。

---

## 报告阅读与导出格式

在线阅读器与导出器共用同一份强类型 `ReportDoc`（`schemaVersion: 2`）与矢量图表引擎，导出按需实时生成：

| 格式 | 路由 / 入口 | 说明 |
| --- | --- | --- |
| **在线阅读器** | Web SPA（`/`） | 分专题阅读、内联交互式 SVG 图表、可折叠图表数据表、上标引用跳转原网页、实时 DAG 节点追踪 |
| **独立 HTML** | `GET /api/jobs/:id/export/html` | 单文件 UTF-8 HTML，内联矢量 SVG 图表与 5 级热力表，内置完整 `@page` / `@media print` 排版样式，**直接在浏览器打印或「另存为 PDF」**即可获得高质量分页版面 |
| **可编辑 Word（DOCX）** | `GET /api/jobs/:id/export/docx` | 基于 `docx` 生成可编辑文档，使用 `@resvg/resvg-wasm` 与仓库内置 CJK 字体（`src/assets/fonts/cjk.otf`）将矢量 SVG 图表光栅化为高清 PNG 嵌入，**零操作系统字体依赖**，统一 FBSI 主题色（`#3361A9`）与表头重复/防拆行排版 |
| **Markdown** | `GET /api/jobs/:id/export/md` | 规范转义的 GFM Markdown，完整保留结构化表格、图表数据表与引用列表 |

> **说明**：服务端 PDF 渲染已移除（`GET /api/jobs/:id/export/pdf` 返回 `HTTP 422`）。如需 PDF，请导出独立 HTML 后使用浏览器打印 / 另存为 PDF，获得更清晰的中文字体与矢量图表效果。

---

## 本地开发与验证

需 **Node.js 22+**（推荐 `>=22.13.0`，直接使用原生 `node:sqlite`，无 C++/Python 编译依赖）与 **pnpm**：

```sh
pnpm install
pnpm run check    # 依次运行 Biome lint、TypeScript typecheck、Vitest 全量测试
pnpm run build    # 构建前端 SPA (dist/web/app.js)、服务端 (dist/server/main.js) 并类型检查
pnpm start        # 启动生产服务（默认 http://0.0.0.0:8787）
```

开发热重载：

```sh
pnpm run dev      # tsx watch src/server/main.ts
```

零成本离线回放与黄金基准验证（支持 `TraceBundle`、`JobRecord` 或 `fixtures/golden/pipeline_oracle.json`）：

```sh
pnpm replay fixtures/golden/pipeline_oracle.json --export html
pnpm replay <trace.json> --from valuation --export docx --out /tmp/report.docx
```

常用环境变量（非 Docker 启动时直接通过 Shell 导出，不自动读取 `.env`）：

- `PORT`：监听端口（默认 `8787`）
- `HOST`：监听地址（默认 `0.0.0.0`）
- `FBSI_HOME`：数据目录（默认 `~/.fbsi`，亦兼容旧环境变量 `RESEARCH_HOME`，内含 `research.db`）
- `SEC_USER_AGENT`：可选，形如 `YourOrg/1.0 (contact@example.com)`；配置后对美元计价美股优先采信 SEC Companyfacts（10-Q/10-K）单季及至多十年年报数据，并补充 Yahoo Finance 行情与同业倍数
- `LLM_BASE` / `LLM_MODEL` / `LLM_KEY`：首次启动前默认模型配置
- `CHART_FONT_PATH`：可选，覆盖内置 CJK 字体路径（默认自动解析 `src/assets/fonts/cjk.otf`）

---

## 架构总览

代码采用六边形架构（Ports & Adapters），业务领域逻辑与外部 I/O 彻底解耦，所有测试均可在内存中离线快速运行：

```text
src/
├── shared/       # 强类型 Zod 契约 (ReportDoc/JobRecord/Settings)、品牌常量、引用解析与去标签清洗、热力图与纯矢量 SVG 图表引擎
├── ports/        # 显式依赖端口接口 (StorePort, MarketDataPort, LlmPort, ClockPort) 与结构化错误类型
├── adapters/
│   ├── llm/      # OpenAI /responses 适配器（原生 web_search、Strict JSON Schema 自动降级、后台轮询、Retry-After）
│   ├── market/   # Yahoo Finance (yahoo-finance2) + SEC Companyfacts 财报/行情/同业抓取（区分 warning 与 advisories）
│   └── storage/  # Node 22 原生 node:sqlite 持久化、0600 权限收敛与 v1→v2 历史记录无损迁移
├── valuation/    # 纯函数确定性估值引擎（5 年固定增速 DCF、产品周期 DCF、同业与远期相对倍数、敏感性表）
├── steps/        # 7 个研究角色定义（plan/business/product/industry/quality/verify/review）、28 项 Prompt 模板与分节点追问边界
├── engine/       # 14 节点并发 DAG 调度器、细粒度并发信号量与节点内搜索波次并行、语义缺口去重与核验直通、ReportDoc v2 编译器、TraceBundle 脱敏提取
├── exporters/    # 独立 HTML（内联 SVG + print CSS）、可编辑 DOCX（resvg-wasm + 内置 CJK 字体）、Markdown 导出器
├── server/       # Hono HTTP/SSE API 服务端（app.ts）与生产组合根（main.ts）
├── web/          # Preact + TSX 轻量 SPA（首页搜索、实时 DAG 任务页、专题报告阅读器、历史版本、设置与 Prompt 管理）
├── cli/          # 离线回放与导出验证 CLI（replay.ts）
└── assets/       # 内置 CJK 字体文件（fonts/cjk.otf）
```

---

## 开源许可

本项目采用 Apache License 2.0 协议发布，许可证与第三方版权归属声明见：

- [LICENSE](./LICENSE)
- [NOTICE](./NOTICE)
