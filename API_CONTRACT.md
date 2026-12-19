# AI 编程平台 MVP — 前后端接口契约（`API_CONTRACT.md` v2.1.1）

> [!IMPORTANT]
> **并行开发铁律（前后端 Agent 必须 100% 遵守本文件字段名）**
> 1. **禁止外层二次包裹**：所有 `200` 成功响应直接返回下方定义的 JSON 对象（**不要**包 `{code: 200, data: ...}`），用 HTTP 状态码表达成功与失败。
> 2. **统一错误体**：后端所有 `4xx / 5xx`（含覆盖 FastAPI 默认 `RequestValidationError`）统一返回：
>    ```json
>    {
>      "detail": {
>        "code": "FLOW_NOT_CONFIRMED",
>        "message": "人类可读中文错误说明",
>        "errors": [{ "path": "questions[2].type", "message": "不支持的题型" }]
>      }
>    }
>    ```
> 3. **鉴权头与会话隔离**：前端将 `token` 存入 `window.sessionStorage.getItem("mpy_token")`，除 `/api/health` 与 `/api/auth/login` 外，所有请求带 `Authorization: Bearer <token>`；所有文件下载一律走 `fetch + Blob + URL.createObjectURL`（禁止裸 `<a href>`）。
> 4. **金额与引脚类型约定**：所有金额字段统一为整数 `micro_usd`（`1 USD = 1,000,000`，前端展示 `(val / 1e6).toFixed(4)`）；节点 `data.pin` 在存储与响应中统一为整数（如 `4`）或 `null`（I2C 节点用 `sda / scl` 整数），后端入参同时兼容 `4` 与 `"GPIO4" / "GP4" / "4"`。

---

## 1. 共享 TypeScript 类型契约（前端可直接保存为 `frontend/src/types/api.ts`）

```ts
export type Role = "A" | "B";
export type RagScope = "fixed" | "private";

export interface ApiErrorDetail {
  code: string;
  message: string;
  errors?: Array<{ path?: string; node_id?: string; message: string }>;
}

// ==================== 1. Auth & Users ====================
export interface UserDTO {
  id: number;
  tenant_id: string;
  username: string;
  role: Role;
  can_upload: boolean;
  can_download: boolean;
  can_generate: boolean;
  quota_micro_usd: number;
  used_micro_usd: number;
  active: boolean;
  created_at: string;
  disabled_at: string | null;
  private_doc_count?: number; // GET /api/users 列表附带该用户私有文档数
}

export interface LoginResponse {
  token: string;
  expires_at: string;
  user: UserDTO;
}

// ==================== 2. RAG ====================
export interface RagDocSummaryDTO {
  id: string;
  tenant_id: string;
  scope: RagScope;
  owner_id: number;
  owner_username: string;
  managed_by: number | null;
  managed_by_username: string | null;
  title: string;
  board: string;
  firmware: string;
  current_rev: number;
  version_label: string;
  tags: string[];             // 后端将 industry_tags JSON 解析为 string[] 输出
  has_pinmap: boolean;
  conflict_warning: string;
  orig_filename: string;
  checksum: string;           // "sha256:..."
  created_at: string;
  updated_at: string;
}

export interface RagVersionDTO {
  rev: number;
  version_label: string;
  board: string;
  firmware: string;
  tags: string[];
  has_pinmap: boolean;
  content_hash: string;
  size_bytes: number;
  orig_filename: string;
  change_type: "create" | "upload_version" | "patch_content" | "patch_meta" | "rollback";
  change_note: string;
  created_by: number;
  created_by_username: string;
  created_at: string;
}

export interface RagDocDetailDTO extends RagDocSummaryDTO {
  snippet_preview: string;    // A/B 均可见的前 140 字受限预览
  content?: string;           // 仅 role === 'B' 返回完整正文；role === 'A' 时后端绝不序列化此键！
  pinmap?: Record<string, unknown>;
  versions: RagVersionDTO[];
}

export interface RagUploadResponse {
  action: "created" | "new_version";
  warnings: string[];
  doc: RagDocSummaryDTO;
}

export interface RagCitationDTO {
  index: number;              // 1-based 引用编号，对应回答中的 [1] [2]
  chunk_id: number;
  doc_id: string;
  title: string;
  scope: RagScope;
  rev: number;
  version_label: string;
  board: string;
  firmware: string;
  tags: string[];
  heading: string;
  score: number;              // 正数相关性得分，如 2.418
  snippet: string;            // A 为 ≤140 字 restricted_snippet；B 也返回 snippet，且 B 额外有 content
  content?: string;           // 仅 role === 'B' 存在
}

export interface RagSearchResponse {
  query: string;
  citations: RagCitationDTO[];
  answer: string | null;      // ask_llm=true 时返回回答；未启用或 LLM 报错时为 null
  llm_error: string | null;   // ask_llm=true 但真实模型 502/429 时返回可读错误，检索结果照常返回
  llm_call: {
    provider: string;
    model: string;
    prompt_tokens: number;
    completion_tokens: number;
    cost_micro_usd: number;
    usage_estimated: boolean;
  } | null;
}

// ==================== 3. Questionnaires ====================
export interface QuestionOptionObject {
  value: string;
  label: string;
  kind?: "sensor" | "actuator";
  bus?: "gpio" | "i2c" | "pwm" | "adc";
}

export interface VisibleWhenDTO {
  key: string;
  op: "equals" | "not_equals" | "contains";
  value: string | number;
}

export interface QuestionItemDTO {
  id: string;
  key: string;
  label: string;
  type: "single_select" | "multi_select" | "text" | "number";
  required: boolean;
  options?: Array<string | QuestionOptionObject>;
  default?: string | number | string[];
  min?: number;
  max?: number;
  visible_when?: VisibleWhenDTO | null;
}

export interface QuestionnaireSchemaDTO {
  title: string;
  version_label?: string;
  questions: QuestionItemDTO[];
}

export interface QuestionnaireSummaryDTO {
  id: string;
  title: string;
  current_rev: number;
  version_label: string;
  question_count: number;
  warnings: string[];
  created_by_username: string;
  updated_at: string;
}

export interface QuestionnaireVersionDTO {
  rev: number;
  version_label: string;
  raw_format: string;
  warnings: string[];
  change_note: string;
  created_by_username: string;
  created_at: string;
}

export interface QuestionnaireDetailDTO extends QuestionnaireSummaryDTO {
  rev: number;                // 当前加载的 rev（支持 ?rev= 切换历史版本）
  schema: QuestionnaireSchemaDTO;
  versions: QuestionnaireVersionDTO[];
}

export interface QuestionnaireDiffResponse {
  from_rev: number;
  to_rev: number;
  added: QuestionItemDTO[];
  removed: QuestionItemDTO[];
  modified: Array<{
    key: string;
    changes: string[];        // 如 ["label: 旧 -> 新", "type: text -> number"]
    before: QuestionItemDTO;
    after: QuestionItemDTO;
  }>;
}

// ==================== 4. Flowchart Gate ====================
export type FlowNodeType = "init" | "sensor" | "logic" | "actuator" | "output" | "error_handler";

export interface FlowNodeDataDTO {
  board?: string;
  peripheral?: string;
  bus?: "gpio" | "i2c" | "pwm" | "adc";
  pin?: number | null;
  pin_auto?: boolean;
  sda?: number | null;
  scl?: number | null;
  interval?: number;
  freq?: number;
  goal?: string;
  threshold_on?: number;
  threshold_off?: number;
  on_error?: string;
  safe_pins?: number[];
  watchdog?: boolean;
}

export interface FlowNodeDTO {
  id: string;
  type: FlowNodeType;
  label: string;
  position: { x: number; y: number };
  data: FlowNodeDataDTO;
}

export interface FlowEdgeDTO {
  id: string;
  source: string;
  target: string;
  label: string;
}

export interface FrozenPackageDTO {
  flow_id: string;
  flow_version: number;
  confirm_round: number;
  status: "confirmed";
  questionnaire: { id: string; rev: number };
  answers: Record<string, unknown>;
  board: string;
  board_knowledge: {
    doc_id: string;
    rev: number;
    version_label: string;
    firmware: string;
    pinmap_checksum: string;
  } | null;
  constraints: {
    valid_gpios: number[];
    forbidden_gpios: Record<string, string>; // 展开的字符串键，如 {"26": "SPI Flash"}
    warning_gpios: Record<string, string>;
    adc_gpios: number[];
    i2c_default: { sda: number; scl: number } | null;
    max_loop_ms: number;
  };
  nodes: FlowNodeDTO[];
  edges: FlowEdgeDTO[];
  confirmed_by: string;
  confirmed_at: string;
  snapshot_hash: string;
}

export interface FlowSummaryDTO {
  id: string;
  owner_id: number;
  owner_username: string;
  title: string;
  board: string;
  status: "draft" | "confirmed";
  version: number;
  confirm_round: number;
  confirmed_by: string | null;
  confirmed_at: string | null;
  snapshot_hash: string | null;
  updated_at: string;
}

export interface FlowDetailDTO extends FlowSummaryDTO {
  questionnaire_id: string;
  questionnaire_rev: number;
  answer_id: string;
  answers: Record<string, unknown>;
  nodes: FlowNodeDTO[];
  edges: FlowEdgeDTO[];
  frozen_package: FrozenPackageDTO | null;
}

export interface FlowVersionDTO {
  version: number;
  event_type: "created" | "saved" | "unlocked" | "unlocked_by_edit" | "confirmed";
  status: "draft" | "confirmed";
  snapshot_hash: string | null;
  actor_name: string;
  created_at: string;
}

export interface FlowDiffResponse {
  from_version: number;
  to_version: number;
  added_nodes: string[];
  removed_nodes: string[];
  modified_nodes: Array<{ id: string; label: string; changes: string[] }>;
  added_edges: string[];
  removed_edges: string[];
}

// ==================== 5. Code & Device Simulator ====================
export interface ValidationReportDTO {
  syntax_ok: boolean;
  pin_ok: boolean;
  errors: string[];
  warnings: string[];
  pins_used: Array<{ pin: number; usage: string }>;
}

export interface GeneratedCodeDTO {
  id: string;
  owner_id: number;
  flow_id: string;
  flow_version: number;
  snapshot_hash: string;
  board: string;
  board_knowledge_ref: string;
  code: string;
  syntax_ok: boolean;
  pin_ok: boolean;
  validation: ValidationReportDTO;
  provider: string;
  model: string;
  cost_micro_usd: number;
  created_at: string;
}

export interface DeviceLogEntryDTO {
  ts: string;
  level: "INFO" | "WARN" | "ERROR" | "SYSTEM";
  stage: "boot" | "flash" | "cycle" | "fault" | "done";
  message: string;
}

export interface DeviceJobSummaryDTO {
  id: string;
  user_id: number;
  username: string;           // 非本人且当前用户为 A 时后端脱敏为 "us***"
  is_mine: boolean;
  flow_id: string;
  code_id: string;
  board: string;
  status: "queued" | "flashing" | "running" | "completed" | "failed";
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

export interface DeviceJobDetailDTO extends DeviceJobSummaryDTO {
  logs: DeviceLogEntryDTO[];
  code: string;
}

// ==================== 6. Models, Billing, Audit, Tasks ====================
export interface ModelOptionDTO {
  provider: string;
  model: string;
  display_name: string;
  available: boolean;         // 环境变量 API Key 已配置或为 mock 时 true
  is_mock: boolean;
  input_micro_usd_per_1k: number;
  output_micro_usd_per_1k: number;
}

export interface BillingDashboardResponse {
  scope: "me" | "global";
  quota_micro_usd: number;    // global 时为全租户配额总和
  used_micro_usd: number;
  summary: {
    total_calls: number;
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    total_cost_micro_usd: number;
  };
  by_model: Array<{
    provider: string;
    model: string;
    display_name: string;
    calls: number;
    total_tokens: number;
    cost_micro_usd: number;
  }>;
  trend: Array<{
    bucket: string;           // 按分钟桶 "HH:MM"，确保 10 分钟演示内折线图有多个数据点
    tokens: number;
    cost_micro_usd: number;
    calls: number;
  }>;
  items: Array<{
    id: number;
    username: string;
    scene: "rag_qa" | "code_gen";
    provider: string;
    model: string;
    prompt_tokens: number;
    completion_tokens: number;
    usage_estimated: boolean;
    cost_micro_usd: number;
    latency_ms: number;
    success: boolean;
    created_at: string;
  }>;
}

export interface AuditLogItemDTO {
  id: number;
  actor_id: number;
  actor_name: string;
  action: string;
  target: string;
  detail: string;
  created_at: string;
}

export interface ScheduledTaskDTO {
  task_key: string;
  name: string;
  interval_sec: number;
  last_run_at: string | null;
  last_status: string;
  last_detail: string;
  run_count: number;
}
```

---

## 2. 逐模块接口请求 / 响应契约明细（共 36 个接口）

### 2.1 健康检查、认证与用户管理

1. **`GET /api/health`**（公开）
   * 响应 `200`: `{ "ok": true, "fts5_enabled": true, "vector_enabled": true, "rerank_enabled": true, "db_wal": true, "providers": [{ "provider": "primary", "model": "chat-model-default", "available": true }, { "provider": "mock", "model": "mpy-template-v1", "available": true }] }`
2. **`POST /api/auth/login`**（公开）
   * 请求 JSON: `{ "username": "userA", "password": "a123456" }`
   * 响应 `200`: `LoginResponse`；密码错 `401 INVALID_CREDENTIALS`；`active==0` 返 `403 ACCOUNT_DISABLED`。
3. **`POST /api/auth/logout`**（A/B）
   * 响应 `200`: `{ "ok": true }`
4. **`GET /api/auth/me`**（A/B）
   * 响应 `200`: `UserDTO`（已禁用或过期返 `401`）。
5. **`GET /api/users`**（**仅 B**，A 返 `403`）
   * 响应 `200`: `{ "items": UserDTO[] }`（过滤掉 `username == 'system'`）。
6. **`POST /api/users`**（**仅 B**，A 返 `403`）
   * 请求 JSON: `{ "username": "userA3", "password": "a123456", "can_upload": true, "can_download": false, "can_generate": true, "quota_micro_usd": 5000000 }`（强制 `role='A'`，`tenant_id = current_b.tenant_id`）
   * 响应 `200`: `UserDTO`；重名返 `409 USERNAME_EXISTS`。
7. **`DELETE /api/users/{id}`**（**仅 B**，A 返 `403`）
   * 行为：目标非 `A` 或目标为自身返 `400`；逻辑禁用 + 清理 `user_sessions` + 名下 `private` 文档 `managed_by = current_b.id` + `queued` 设备任务置 `failed`。
   * 响应 `200`: `{ "ok": true, "disabled_user_id": 3, "transferred_docs": 2 }`
8. **`PATCH /api/users/{id}/permissions`**（**仅 B**，A 返 `403`）
   * 请求 JSON（全字段可选）: `{ "can_upload"?: boolean, "can_download"?: boolean, "can_generate"?: boolean, "quota_micro_usd"?: number, "active"?: boolean }`
   * 响应 `200`: `UserDTO`

### 2.2 RAG 知识库与检索问答

9. **`POST /api/rag/upload`**（A 需 `can_upload` / B）
   * `multipart/form-data` 字段：
     * `file`: `File`（必填，`.md/.txt/.json`，≤ 2 MB）
     * `scope`: `"fixed" | "private"`（必填）
     * `title`: `string`（可选）
     * `version_label`: `string`（`fixed` 必填除非文件内自带；`private` 默认 `"1.0.0"`）
     * `board`: `string`（`fixed` 必填除非文件内自带）
     * `firmware`: `string`（`fixed` 必填除非文件内自带）
     * `tags`: `string`（可选，JSON 数组字符串如 `'["温控"]'` 或逗号分隔；仅 B 手填生效，A 上传由规则自动生成）
   * 响应 `200`: `RagUploadResponse`；重复内容返 `409 DUPLICATE_CONTENT`；缺固定库三要素返 `422`。
10. **`POST /api/rag/docs/{id}/versions`**（`fixed` 库：A 需 `can_upload` 或 B；`private` 库：**仅 B**，A 返 `403`）
    * `multipart/form-data` 字段：`file`（必填）, `version_label`（可选，不传自动末位 +1）, `change_note`（可选）, `base_rev`（可选整数，乐观锁）
    * 响应 `200`: `RagUploadResponse`（`action: "new_version"`）；与当前/历史版本同 SHA-256 返 `409 DUPLICATE_CONTENT / DUPLICATE_OF_HISTORY`。
11. **`GET /api/rag/docs`**（A/B）
    * Query: `?scope=all|fixed|private&board=`
    * 响应 `200`: `{ "items": RagDocSummaryDTO[] }`
12. **`GET /api/rag/docs/{id}`**（A/B，跨主私有返 `403`）
    * Query: `?rev=`（可选，默认 `current_rev`）
    * 响应 `200`: `RagDocDetailDTO`（**A 响应绝对不含 `content` 键**）。
13. **`GET /api/rag/docs/{id}/versions`**（A/B，跨主私有返 `403`）
    * 响应 `200`: `{ "doc_id": "...", "current_rev": 2, "items": RagVersionDTO[] }`
14. **`GET /api/rag/docs/{id}/download`**（B，或 `can_download==true` 且可见的 A；**默认 `userA` 返 `403`**）
    * Query: `?rev=`（可选，默认 `current_rev`）
    * 响应 `200`: 文件字节流（`Content-Disposition: attachment; filename="..."`）；磁盘哈希校验失败返 `500 INTEGRITY_FAILED`。
15. **`GET /api/rag/export.zip`**（**仅 B**，A 返 `403`）
    * Query: `?scope=private|fixed|all`（默认 `private`）
    * 响应 `200`: `application/zip` 二进制流（内含 `manifest.json` + `docs/...`）。
16. **`PATCH /api/rag/docs/{id}`**（**仅 B**，A 返 `403`）
    * 请求 JSON: `{ "title"?: string, "content"?: string, "tags"?: string[], "version_label"?: string, "board"?: string, "firmware"?: string, "change_note"?: string, "base_rev"?: number }`
    * 响应 `200`: `RagDocDetailDTO`（生成 `rev+1`；未传新 `version_label` 或与旧版同名时自动递增版本号）。
17. **`POST /api/rag/docs/{id}/rollback`**（**仅 B**，A 返 `403`，P1）
    * 请求 JSON: `{ "to_rev": number, "change_note"?: string }`
    * 响应 `200`: `RagDocDetailDTO`（以 `to_rev` 内容新建 `rev+1`，`version_label` 自动生成 `"{old}-rb.r{new_rev}"`）。
18. **`GET /api/rag/search`**（A/B）
    * Query: `?q=关键词&scope=all|fixed|private&board=&k=5&ask_llm=false|true&provider=mock&model=mpy-template-v1`
    * 响应 `200`: `RagSearchResponse`（**A 的 `citations[*]` 无 `content`，且 `ask_llm=true` 时喂给模型的仅是 `snippet`**）。

### 2.3 问卷模板与填写

19. **`POST /api/questionnaires/upload`**（A 需 `can_upload` / B）
    * `multipart/form-data`: `file`（`.json / .yaml / .yml`），可选 `template_id`（传入则在已有模板上追加 `rev+1`，不传新建模板）
    * 响应 `200`: `QuestionnaireDetailDTO`；Schema 校验失败返 `422`（`detail.errors` 列出所有 `{path, message}`）。
20. **`POST /api/questionnaires/validate`**（A/B）
    * 请求 JSON: `{ "schema": QuestionnaireSchemaDTO }`
    * 响应 `200`: `{ "valid": boolean, "errors": Array<{path: string, message: string}>, "warnings": string[] }`
21. **`GET /api/questionnaires`**（A/B）
    * 响应 `200`: `{ "items": QuestionnaireSummaryDTO[] }`
22. **`GET /api/questionnaires/{id}`**（A/B）
    * Query: `?rev=`（可选，默认 `current_rev`）
    * 响应 `200`: `QuestionnaireDetailDTO`
23. **`GET /api/questionnaires/{id}/versions`**（A/B）
    * 响应 `200`: `{ "template_id": "...", "current_rev": 2, "items": QuestionnaireVersionDTO[] }`
24. **`PUT /api/questionnaires/{id}`**（A 需 `can_upload` / B）
    * 请求 JSON: `{ "schema": QuestionnaireSchemaDTO, "version_label"?: string, "change_note"?: string }`
    * 响应 `200`: `QuestionnaireDetailDTO`（追加 `rev+1`，保留旧版）。
25. **`GET /api/questionnaires/{id}/diff`**（A/B，P1）
    * Query: `?from=1&to=2`
    * 响应 `200`: `QuestionnaireDiffResponse`
26. **`POST /api/questionnaires/{id}/answers`**（A/B）
    * 请求 JSON: `{ "template_rev": number, "answers": Record<string, unknown> }`
    * 响应 `200`: `{ "answer_id": string, "flow": FlowDetailDTO }`（提交后前端可直接跳转到 `FlowCodeTab` 并加载该 `flow`！）。

### 2.4 流程图可视化门禁

27. **`GET /api/flow`**（A 看自己 / B 看全部）
    * 响应 `200`: `{ "items": FlowSummaryDTO[] }`
28. **`GET /api/flow/{id}`**（属主或 B，否则 `403`）
    * 响应 `200`: `FlowDetailDTO`
29. **`PUT /api/flow/{id}/layout`**（属主或 B，否则 `403`）
    * 请求 JSON: `{ "base_version": number, "title"?: string, "nodes": FlowNodeDTO[], "edges": FlowEdgeDTO[] }`
    * 行为：乐观锁不符返 `409 VERSION_CONFLICT`；无论原状态是否为 `confirmed`，一律置 `status="draft"`, `snapshot_hash=null`, `frozen_package=null`, `version += 1`。
    * 响应 `200`: `FlowDetailDTO`
30. **`POST /api/flow/{id}/unlock`**（属主或 B，否则 `403`）
    * 请求 JSON: `{ "base_version": number }`
    * 响应 `200`: `FlowDetailDTO`（`status: "draft"`, `snapshot_hash: null`）。
31. **`POST /api/flow/{id}/confirm`**（属主或 B，否则 `403`）
    * 请求 JSON: `{ "base_version": number }`
    * 行为：乐观锁不符返 `409`；引脚预检失败返 `422 PIN_PRECHECK_FAILED`（`detail.errors` 含 `node_id` 供画布高亮）；成功则生成冻结包与 `snapshot_hash`。
    * 响应 `200`: `FlowDetailDTO`（`status: "confirmed"`, 含完整 `frozen_package` 与 `snapshot_hash`）。
32. **`GET /api/flow/{id}/versions`**（属主或 B）
    * 响应 `200`: `{ "flow_id": "...", "items": FlowVersionDTO[] }`
33. **`GET /api/flow/{id}/diff`**（属主或 B，P1）
    * Query: `?from=1&to=3`
    * 响应 `200`: `FlowDiffResponse`

### 2.5 代码生成与模拟设备下发

34. **`POST /api/code/generate`**（属主或 B，且 `can_generate`，否则 `403`）
    * 请求 JSON: `{ "flow_id": string, "snapshot_hash": string, "provider": string, "model": string }`
    * 错误码：未确认或 hash 不一致或生成期间图被修改 → **`409`**；配额耗尽 → **`429`**；真实 LLM 故障 → **`502`**。
    * 响应 `200`: `GeneratedCodeDTO`
35. **`GET /api/flow/{id}/codes`** & **`GET /api/code/{id}`**（属主或 B）
    * 响应 `200`: `{ "items": GeneratedCodeDTO[] }` / `GeneratedCodeDTO`
36. **`POST /api/device/simulate`**（属主或 B，且 `can_generate`，否则 `403`）
    * 请求 JSON: `{ "code_id": string }`
    * 错误码：代码所属流程图当前已非该 `snapshot_hash` 的 `confirmed` 态 → **`409`**；`syntax_ok==false` 或 `pin_ok==false` → **`422 CODE_VALIDATION_FAILED`**。
    * 响应 `200`: `DeviceJobSummaryDTO`（初始 `status: "queued"`）
37. **`GET /api/device/jobs`**（A/B 登录可见并发队列大盘）& **`GET /api/device/jobs/{id}`**（属主或 B，否则 `403`）
    * 响应 `200`: `{ "items": DeviceJobSummaryDTO[] }` / `DeviceJobDetailDTO`

### 2.6 模型列表、计费、审计与定时任务

38. **`GET /api/models`**（A/B）→ `{ "items": ModelOptionDTO[] }`
39. **`GET /api/billing/me`**（A/B）→ `BillingDashboardResponse`（`scope: "me"`）
40. **`GET /api/billing/global`**（**仅 B**，A 返 `403`）→ `BillingDashboardResponse`（`scope: "global"`）
41. **`PATCH /api/billing/pricing`**（**仅 B**，A 返 `403`）
    * 请求 JSON: `{ "provider": string, "model": string, "input_micro_usd_per_1k": number, "output_micro_usd_per_1k": number }`
    * 响应 `200`: `{ "items": ModelOptionDTO[] }`
42. **`GET /api/audit/logs`**（**仅 B**，A 返 `403`）
    * Query: `?action=&actor=&limit=200`
    * 响应 `200`: `{ "items": AuditLogItemDTO[] }`
43. **`GET /api/tasks`** & **`POST /api/tasks/{key}/trigger`**（**仅 B**，A 返 `403`，P1）
    * 响应 `200`: `{ "items": ScheduledTaskDTO[] }` / `ScheduledTaskDTO`
