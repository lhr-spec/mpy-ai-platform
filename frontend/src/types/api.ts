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
  retrieval_mode?: string;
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
