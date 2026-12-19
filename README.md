# MicroPython AI Studio

面向开放 MicroPython 硬件平台的多角色 AI 编程工作台，涵盖**固定/私有知识库 RAG（BGE-M3 向量 + BGE-Reranker 精排 / FTS5 自动降级）、硬件问卷模板解析与可视化编辑、流程图可视化确认门禁、MicroPython 代码生成与静态引脚校验、模拟设备并发下发及多模型计费配额管理**。

后端采用单进程 FastAPI + SQLite（WAL）架构，生产环境直接托管构建后的静态前端，无外部数据库或向量库进程依赖，支持 Docker Compose、一键脚本与轻量 Linux 镜像部署，重启数据完整保留。

---

## 核心特性

### 1. 角色权限与会话隔离
* **双角色模型（后端强制校验，越权一律返回 `HTTP 403`）**：
  * **普通贡献者（Role A）**：可上传知识包与问卷、执行检索问答（序列化层严格剔除完整正文，仅返回受限摘要片段，问答上下文同步防原文套取）、编辑与确认流程图、生成代码并模拟下发、查看个人计费。不可导出压缩包、不可修改/回滚已上传文档、不可查看全局计费与审计日志。
  * **管理员 / 租户所有者（Role B）**：具备完整读写、修改与版本回滚、导出含 `manifest.json` 与 SHA-256 完整性校验的 `zip`、管理 A 账号与权限开关（`can_upload` / `can_download` / `can_generate` / 配额）、查看全局计费与安全审计日志及手动触发定时任务等权限。
* **逻辑删除不丢资产**：禁用 A 账号后立即吊销所有有效会话，名下私有文档保留并自动转交管理员接管，全程写入审计日志。
* **多标签会话隔离**：会话令牌存储于浏览器 `sessionStorage`，同一浏览器打开多个标签页可并行登录不同角色互不干扰。

### 2. 固定 / 私有知识库与混合检索
* **内容寻址与不可变版本**：文档上传先做 UTF-8 / LF 规范化并计算 SHA-256，磁盘以 `{sha256}.{ext}` 原子落盘防路径穿越；重复内容（含 LF/CRLF 变体及历史版本）返回 `HTTP 409`；所有修改与回滚均递增内部版本序号 `rev`，旧版本文件与索引永久保留。
* **云端向量精排 + 本地离线降级**：
  * 配置向量与精排服务后，自动启用 **BGE-M3 稠密向量召回（float32 BLOB 存 SQLite）+ 硬件词元补召回 + BGE-Reranker-V2-M3 交叉编码器精排**；
  * 未配置密钥或离线环境下，自动无缝降级为 **SQLite FTS5 BM25（中英混合 Bigram + 硬件标识符预分词）**，零额外依赖。
* **自动标签与引脚规格解析**：上传时按规则自动打行业/工艺标签；固定硬件包支持从 JSON 顶层 `pinmap` 或 Markdown ` ```json pinmap ` 围栏提取引脚规范，新版本缺省自动继承上一版引脚表并输出变更冲突告警。

### 3. 硬件问卷与可视化流程图门禁
* **问卷模板引擎**：支持 JSON / YAML 上传与实时双级校验（结构错误返回 `HTTP 422` 逐条定位；缺核心语义字段仅警告仍可渲染），支持可视化增删题目、改题型/选项、调序并保存新版本，支持 `visible_when` 条件显隐与版本 Diff。
* **确定性流程图生成**：提交答卷后按稳定语义键确定性生成控制拓扑（初始化 / 传感器 / 控制逻辑 / 执行器 / 异常保护），自动分配空闲 GPIO 并合法共享 I2C 总线。
* **可视化确认与防篡改门禁（`HTTP 409`）**：
  * 支持节点拖拽存坐标、连线增删改标签、节点内联参数编辑、**框选多节点批量“圈改”**、600ms 单飞防抖乐观锁保存（`base_version` 冲突返 `409`）及多轮版本 Diff；
  * 确认前自动执行板卡引脚预检（不合法或禁用引脚返回 `422` 并标红节点），通过后冻结机器可读需求包（含板卡知识包版本、`pinmap_checksum`、约束与 `snapshot_hash`）并进入只读锁定态；
  * 解锁或修改布局后立即退回 `draft` 并清空有效 `snapshot_hash`；未确认、哈希不匹配或生成期间被修改均返回 `HTTP 409`。

### 4. 代码生成、静态校验与模拟设备队列
* **静态 AST 与板卡引脚校验**：采用 `ast.parse` 语法检查、高危调用拦截与常量传播引脚分析，对照 `ESP32-S3` / `RP2040` 真实引脚表核验非法/禁用/冲突/ADC 引脚，绝不在宿主机执行生成代码。
* **异步并发设备队列与重启自愈**：校验通过（`syntax_ok && pin_ok`）方可入队模拟下发；后台单消费线程模拟烧录与 6 周期运行（含超时故障注入与异常保护策略日志），服务重启自动恢复未完成队列任务。

### 5. 多模型接入与计费配额可视化
* 支持通过环境变量接入任意 OpenAI 兼容协议模型，并内置确定性 `Mock` 模型作为离线保底与双模型切换对照。
* 每次调用按整数 `micro_usd`（`1 USD = 1,000,000 micro_usd`）精确记账，支持动态单价配置与用户配额拦截（超额返 `HTTP 429`），前端提供 KPI 汇总、按模型柱状图、分钟级趋势折线图与调用明细表。

---

## 系统架构

```mermaid
flowchart LR
    UI["React 18 + ReactFlow + Recharts (静态构建由 FastAPI 同源托管)"] --> API["FastAPI 单进程服务 (:8000)"]
    API --> Auth["Scrypt + SQLite Session 鉴权 / RBAC 403 守卫"]
    API --> RAG["BGE-M3 + Reranker / FTS5 混合检索 & CAS 多版本"]
    API --> Flow["问卷 Schema 校验 -> 确定性拓扑 -> 冻结快照 409 门禁"]
    API --> Code["OpenAI 兼容网关 / Mock -> AST 引脚校验 -> 模拟设备队列"]
    Auth --> DB[("SQLite WAL (data/app.db) + data/storage/")]
    RAG --> DB
    Flow --> DB
    Code --> DB
```

---

## 快速启动

### 方式一：宿主机一键脚本

```bash
cp .env.example .env    # 可选：按需配置真实模型与向量/精排密钥；留空也可使用内置 Mock 完整运行
./start.sh              # HTTP: http://localhost:8000
# 或启用自签 HTTPS：
./start.sh --https      # HTTPS: https://localhost:8000
```

> 依赖要求：Python ≥ 3.11。若尚无 `frontend/dist`，脚本会自动检测 `npm` 并构建前端。

### 方式二：Docker Compose

```bash
cp .env.example .env    # 可选
docker compose up -d --build
```

访问地址：`http://localhost:8000`（数据目录 `./data` 持久化挂载至 `/app/data`，重启或重建容器数据不丢失）。

---

## 默认演示账号

首次启动在空库时自动幂等初始化以下账号与示例数据：

| 用户名 | 密码 | 角色 | 说明 |
| :--- | :--- | :---: | :--- |
| `adminB` | `admin123` | **B（管理员）** | 全权限：导出 zip、修改/回滚文档、账号与权限管理、全局计费与审计、定时任务 |
| `userA` | `a123456` | **A（普通用户）** | 默认 `can_upload=true`、`can_download=false`、`can_generate=true`，配额 `$5.00` |
| `userA2` | `a123456` | **A（普通用户）** | 预置私有工艺文档，用于验证私有隔离、并发队列与逻辑禁用接管 |

---

## 环境变量说明

所有密钥均通过环境变量注入，严禁硬编码；部署或分发镜像时仅保留 `.env.example`，请勿提交 `.env`：

| 变量 | 说明 |
| :--- | :--- |
| `APP_PORT` | 服务监听端口（默认 `8000`） |
| `DATA_DIR` | 数据持久化目录（默认 `./data`） |
| `SESSION_TTL_HOURS` | 会话有效期小时数（默认 `12`） |
| `LLM1_NAME` / `LLM1_BASE_URL` / `LLM1_API_KEY` / `LLM1_MODEL` | 主真实大模型配置（OpenAI 兼容协议） |
| `LLM2_NAME` / `LLM2_BASE_URL` / `LLM2_API_KEY` / `LLM2_MODEL` | 可选第二个真实模型配置 |
| `EMBEDDING_BASE_URL` / `EMBEDDING_API_KEY` / `EMBEDDING_MODEL` | 向量模型配置（默认 `bge-m3`，密钥留空时自动复用 `LLM1_API_KEY`） |
| `RERANK_BASE_URL` / `RERANK_API_KEY` / `RERANK_MODEL` | 精排模型配置（默认 `bge-reranker-v2-m3`，密钥留空时自动复用 `LLM1_API_KEY`） |

---

## 核心接口概览

* **认证与用户**：`GET /api/health`、`POST /api/auth/login`、`POST /api/auth/logout`、`GET /api/auth/me`、`GET/POST /api/users`、`DELETE /api/users/{id}`、`PATCH /api/users/{id}/permissions`
* **知识库与检索**：`POST /api/rag/upload`、`POST /api/rag/docs/{id}/versions`、`GET /api/rag/docs`、`GET/PATCH /api/rag/docs/{id}`、`POST /api/rag/docs/{id}/rollback`、`GET /api/rag/docs/{id}/download`、`GET /api/rag/export.zip`、`GET /api/rag/search`
* **问卷与流程图**：`POST /api/questionnaires/upload`、`POST /api/questionnaires/validate`、`GET/PUT /api/questionnaires/{id}`、`GET /api/questionnaires/{id}/diff`、`POST /api/questionnaires/{id}/answers`、`GET /api/flow`、`PUT /api/flow/{id}/layout`、`POST /api/flow/{id}/unlock`、`POST /api/flow/{id}/confirm`、`GET /api/flow/{id}/versions`、`GET /api/flow/{id}/diff`
* **代码生成与设备模拟**：`POST /api/code/generate`、`GET /api/code/{id}`、`GET /api/flow/{id}/codes`、`POST /api/device/simulate`、`GET /api/device/jobs`、`GET /api/device/jobs/{id}`
* **计费、审计与任务**：`GET /api/models`、`GET /api/billing/me`、`GET /api/billing/global`、`PATCH /api/billing/pricing`、`GET /api/audit/logs`、`GET /api/tasks`、`POST /api/tasks/{key}/trigger`

完整字段定义见 [API_CONTRACT.md](./API_CONTRACT.md)。

---

## 冒烟测试与示例素材

服务启动后可运行内置端到端冒烟测试：

```bash
./scripts/smoke.sh http://127.0.0.1:8000
```

`samples/` 目录内置测试素材：
* `esp32s3_v1.0.md`、`esp32s3_v1.1.md`、`rp2040_pack.json`：硬件知识包与迭代版本示例
* `greenhouse_process.md`、`coldchain_process.md`：私有工艺文档示例
* `template_v1.json`、`template_v2.yaml`、`bad_template.json`：合法 JSON/YAML 问卷与 422 校验错误示例

---

## 目录结构

```text
mpy-ai-platform/
├── backend/              # FastAPI 服务、SQLite 存储、混合检索、AST 校验与模拟队列
├── frontend/             # React 18 + TypeScript + Vite + ReactFlow + Recharts
├── samples/              # 示例硬件知识包、私有工艺文档与问卷模板
├── scripts/smoke.sh      # 自动化冒烟验收脚本
├── Dockerfile            # 多阶段轻量构建（运行镜像不含 Node.js）
├── docker-compose.yml    # 容器化编排与数据持久化挂载
├── start.sh              # 一键启动脚本（支持 --https）
├── .env.example          # 环境变量配置模板
└── API_CONTRACT.md       # 前后端接口契约
```
