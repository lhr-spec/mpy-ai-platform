import type {
  ApiErrorDetail,
  AuditLogItemDTO,
  BillingDashboardResponse,
  DeviceJobDetailDTO,
  DeviceJobSummaryDTO,
  FlowDetailDTO,
  FlowDiffResponse,
  FlowEdgeDTO,
  FlowNodeDTO,
  FlowSummaryDTO,
  FlowVersionDTO,
  GeneratedCodeDTO,
  LoginResponse,
  ModelOptionDTO,
  QuestionnaireDetailDTO,
  QuestionnaireDiffResponse,
  QuestionnaireSchemaDTO,
  QuestionnaireSummaryDTO,
  QuestionnaireVersionDTO,
  RagDocDetailDTO,
  RagDocSummaryDTO,
  RagScope,
  RagSearchResponse,
  RagUploadResponse,
  RagVersionDTO,
  ScheduledTaskDTO,
  UserDTO,
} from '../types/api';
import { extractFilenameFromDisposition } from './format';

const TOKEN_KEY = 'mpy_token';

// Strictly sessionStorage ONLY so two browser tabs isolate sessions independently.
export function getToken(): string | null {
  try {
    return window.sessionStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export function setToken(token: string | null): void {
  try {
    if (token) {
      window.sessionStorage.setItem(TOKEN_KEY, token);
    } else {
      window.sessionStorage.removeItem(TOKEN_KEY);
    }
  } catch {
    // ignore storage errors
  }
}

export class ApiError extends Error {
  status: number;
  code: string;
  errors: Array<{ path?: string; node_id?: string; message: string }>;
  raw: unknown;

  constructor(status: number, detail: ApiErrorDetail, raw?: unknown) {
    super(detail.message || `请求失败 (${status})`);
    this.name = 'ApiError';
    this.status = status;
    this.code = detail.code || `HTTP_${status}`;
    this.errors = Array.isArray(detail.errors) ? detail.errors : [];
    this.raw = raw;
  }
}

let unauthorizedHandler: ((err: ApiError) => void) | null = null;
export function setUnauthorizedHandler(fn: ((err: ApiError) => void) | null): void {
  unauthorizedHandler = fn;
}

export interface HealthResponse {
  ok: boolean;
  fts5_enabled: boolean;
  db_wal: boolean;
  providers: Array<{ provider: string; model: string; available: boolean }>;
}

function defaultMessageForStatus(status: number): string {
  switch (status) {
    case 400:
      return '请求参数不正确';
    case 401:
      return '登录状态已失效或账号已被禁用，请重新登录';
    case 403:
      return '权限不足，后端已拒绝该操作 (403)';
    case 404:
      return '请求的资源不存在 (404)';
    case 409:
      return '状态冲突，请检查流程图确认状态、内容重复或版本并发 (409)';
    case 413:
      return '文件体积超过 2 MB 限制 (413)';
    case 415:
      return '不支持的文件扩展名 (415)';
    case 422:
      return '数据校验未通过 (422)';
    case 429:
      return '模型调用配额已用尽 (429)';
    case 502:
      return '上游大模型服务异常，可尝试切换至 Mock 模型 (502)';
    default:
      return `服务器返回异常 (${status})`;
  }
}

export function parseApiErrorBody(status: number, body: unknown): ApiError {
  if (body && typeof body === 'object') {
    const obj = body as Record<string, unknown>;
    const detail = obj.detail;
    if (detail && typeof detail === 'object' && !Array.isArray(detail)) {
      const d = detail as Record<string, unknown>;
      return new ApiError(
        status,
        {
          code: typeof d.code === 'string' ? d.code : `HTTP_${status}`,
          message:
            typeof d.message === 'string' && d.message.trim()
              ? d.message
              : defaultMessageForStatus(status),
          errors: Array.isArray(d.errors)
            ? (d.errors as Array<{ path?: string; node_id?: string; message: string }>)
            : [],
        },
        body,
      );
    }
    if (typeof detail === 'string' && detail.trim()) {
      return new ApiError(status, { code: `HTTP_${status}`, message: detail }, body);
    }
  }
  return new ApiError(
    status,
    { code: `HTTP_${status}`, message: defaultMessageForStatus(status) },
    body,
  );
}

interface RequestOptions {
  method?: string;
  body?: unknown;
  formData?: FormData;
  auth?: boolean;
  skipAuthRedirect?: boolean;
}

async function request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  const { method = 'GET', body, formData, auth = true, skipAuthRedirect = false } = opts;
  const headers: Record<string, string> = {};
  if (auth) {
    const token = getToken();
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
  }
  let fetchBody: BodyInit | undefined;
  if (formData) {
    fetchBody = formData;
  } else if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    fetchBody = JSON.stringify(body);
  }

  let res: Response;
  try {
    res = await fetch(path, { method, headers, body: fetchBody });
  } catch (e) {
    throw new ApiError(0, {
      code: 'NETWORK_ERROR',
      message: `无法连接后端服务：${e instanceof Error ? e.message : '网络异常'}`,
    });
  }

  const text = await res.text();
  let json: unknown = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
  }

  if (!res.ok) {
    const err = parseApiErrorBody(res.status, json);
    if (res.status === 401 && !skipAuthRedirect && unauthorizedHandler) {
      unauthorizedHandler(err);
    }
    throw err;
  }

  return json as T;
}

export async function downloadWithAuth(
  path: string,
  fallbackFilename: string,
): Promise<{ filename: string; size: number }> {
  const token = getToken();
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;

  let res: Response;
  try {
    res = await fetch(path, { method: 'GET', headers });
  } catch (e) {
    throw new ApiError(0, {
      code: 'NETWORK_ERROR',
      message: `下载失败：${e instanceof Error ? e.message : '网络异常'}`,
    });
  }

  if (!res.ok) {
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = await res.text().catch(() => null);
    }
    const err = parseApiErrorBody(res.status, body);
    if (res.status === 401 && unauthorizedHandler) {
      unauthorizedHandler(err);
    }
    throw err;
  }

  const blob = await res.blob();
  const filename = extractFilenameFromDisposition(
    res.headers.get('content-disposition'),
    fallbackFilename,
  );
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  return { filename, size: blob.size };
}

export async function probeRawEndpoint(
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; ok: boolean; body: unknown }> {
  const token = getToken();
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  let fetchBody: BodyInit | undefined;
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    fetchBody = JSON.stringify(body);
  }
  const res = await fetch(path, { method, headers, body: fetchBody });
  const contentType = res.headers.get('content-type') || '';
  let parsed: unknown;
  if (res.ok && (contentType.includes('application/zip') || contentType.includes('octet-stream'))) {
    const blob = await res.blob();
    parsed = {
      binary: true,
      content_type: contentType,
      size_bytes: blob.size,
      disposition: res.headers.get('content-disposition') || '',
    };
  } else {
    const txt = await res.text();
    try {
      parsed = txt ? JSON.parse(txt) : null;
    } catch {
      parsed = txt.slice(0, 600);
    }
  }
  if (res.status === 401 && unauthorizedHandler) {
    unauthorizedHandler(parseApiErrorBody(401, parsed));
  }
  return { status: res.status, ok: res.ok, body: parsed };
}

export const api = {
  // 1. Health & Auth
  health: () => request<HealthResponse>('/api/health', { auth: false, skipAuthRedirect: true }),
  login: (username: string, password: string) =>
    request<LoginResponse>('/api/auth/login', {
      method: 'POST',
      body: { username, password },
      auth: false,
      skipAuthRedirect: true,
    }),
  logout: () => request<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),
  me: () => request<UserDTO>('/api/auth/me'),

  // Users (B only)
  listUsers: () => request<{ items: UserDTO[] }>('/api/users'),
  createUser: (payload: {
    username: string;
    password: string;
    can_upload: boolean;
    can_download: boolean;
    can_generate: boolean;
    quota_micro_usd: number;
  }) => request<UserDTO>('/api/users', { method: 'POST', body: payload }),
  disableUser: (id: number) =>
    request<{ ok: boolean; disabled_user_id: number; transferred_docs: number }>(
      `/api/users/${id}`,
      { method: 'DELETE' },
    ),
  updateUserPermissions: (
    id: number,
    payload: Partial<
      Pick<UserDTO, 'can_upload' | 'can_download' | 'can_generate' | 'quota_micro_usd' | 'active'>
    >,
  ) =>
    request<UserDTO>(`/api/users/${id}/permissions`, {
      method: 'PATCH',
      body: payload,
    }),

  // 2. RAG
  uploadRag: (formData: FormData) =>
    request<RagUploadResponse>('/api/rag/upload', { method: 'POST', formData }),
  uploadRagVersion: (docId: string, formData: FormData) =>
    request<RagUploadResponse>(`/api/rag/docs/${encodeURIComponent(docId)}/versions`, {
      method: 'POST',
      formData,
    }),
  listRagDocs: (scope: 'all' | RagScope = 'all', board = '') => {
    const qs = new URLSearchParams({ scope });
    if (board.trim()) qs.set('board', board.trim());
    return request<{ items: RagDocSummaryDTO[] }>(`/api/rag/docs?${qs.toString()}`);
  },
  getRagDoc: (id: string, rev?: number) => {
    const qs = rev ? `?rev=${rev}` : '';
    return request<RagDocDetailDTO>(`/api/rag/docs/${encodeURIComponent(id)}${qs}`);
  },
  getRagVersions: (id: string) =>
    request<{ doc_id: string; current_rev: number; items: RagVersionDTO[] }>(
      `/api/rag/docs/${encodeURIComponent(id)}/versions`,
    ),
  patchRagDoc: (
    id: string,
    payload: {
      title?: string;
      content?: string;
      tags?: string[];
      version_label?: string;
      board?: string;
      firmware?: string;
      change_note?: string;
      base_rev?: number;
    },
  ) =>
    request<RagDocDetailDTO>(`/api/rag/docs/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: payload,
    }),
  rollbackRagDoc: (id: string, to_rev: number, change_note?: string) =>
    request<RagDocDetailDTO>(`/api/rag/docs/${encodeURIComponent(id)}/rollback`, {
      method: 'POST',
      body: { to_rev, change_note },
    }),
  downloadRagDoc: (id: string, fallbackName: string, rev?: number) => {
    const qs = rev ? `?rev=${rev}` : '';
    return downloadWithAuth(
      `/api/rag/docs/${encodeURIComponent(id)}/download${qs}`,
      fallbackName,
    );
  },
  exportRagZip: (scope: 'private' | 'fixed' | 'all') =>
    downloadWithAuth(`/api/rag/export.zip?scope=${scope}`, `rag_export_${scope}.zip`),
  searchRag: (params: {
    q: string;
    scope: 'all' | RagScope;
    board?: string;
    k?: number;
    ask_llm?: boolean;
    provider?: string;
    model?: string;
  }) => {
    const qs = new URLSearchParams({
      q: params.q,
      scope: params.scope,
      k: String(params.k ?? 5),
      ask_llm: params.ask_llm ? 'true' : 'false',
    });
    if (params.board?.trim()) qs.set('board', params.board.trim());
    if (params.provider) qs.set('provider', params.provider);
    if (params.model) qs.set('model', params.model);
    return request<RagSearchResponse>(`/api/rag/search?${qs.toString()}`);
  },

  // 3. Questionnaires
  listQuestionnaires: () =>
    request<{ items: QuestionnaireSummaryDTO[] }>('/api/questionnaires'),
  getQuestionnaire: (id: string, rev?: number) => {
    const qs = rev ? `?rev=${rev}` : '';
    return request<QuestionnaireDetailDTO>(`/api/questionnaires/${encodeURIComponent(id)}${qs}`);
  },
  getQuestionnaireVersions: (id: string) =>
    request<{ template_id: string; current_rev: number; items: QuestionnaireVersionDTO[] }>(
      `/api/questionnaires/${encodeURIComponent(id)}/versions`,
    ),
  uploadQuestionnaire: (file: File, templateId?: string) => {
    const fd = new FormData();
    fd.append('file', file);
    if (templateId) fd.append('template_id', templateId);
    return request<QuestionnaireDetailDTO>('/api/questionnaires/upload', {
      method: 'POST',
      formData: fd,
    });
  },
  validateQuestionnaire: (schema: QuestionnaireSchemaDTO) =>
    request<{
      valid: boolean;
      errors: Array<{ path: string; message: string }>;
      warnings: string[];
    }>('/api/questionnaires/validate', {
      method: 'POST',
      body: { schema },
    }),
  saveQuestionnaire: (
    id: string,
    payload: { schema: QuestionnaireSchemaDTO; version_label?: string; change_note?: string },
  ) =>
    request<QuestionnaireDetailDTO>(`/api/questionnaires/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: payload,
    }),
  diffQuestionnaire: (id: string, fromRev: number, toRev: number) =>
    request<QuestionnaireDiffResponse>(
      `/api/questionnaires/${encodeURIComponent(id)}/diff?from=${fromRev}&to=${toRev}`,
    ),
  submitAnswers: (id: string, template_rev: number, answers: Record<string, unknown>) =>
    request<{ answer_id: string; flow: FlowDetailDTO }>(
      `/api/questionnaires/${encodeURIComponent(id)}/answers`,
      {
        method: 'POST',
        body: { template_rev, answers },
      },
    ),

  // 4. Flowchart Gate
  listFlows: () => request<{ items: FlowSummaryDTO[] }>('/api/flow'),
  getFlow: (id: string) => request<FlowDetailDTO>(`/api/flow/${encodeURIComponent(id)}`),
  saveFlowLayout: (
    id: string,
    payload: {
      base_version: number;
      title?: string;
      nodes: FlowNodeDTO[];
      edges: FlowEdgeDTO[];
    },
  ) =>
    request<FlowDetailDTO>(`/api/flow/${encodeURIComponent(id)}/layout`, {
      method: 'PUT',
      body: payload,
    }),
  unlockFlow: (id: string, base_version: number) =>
    request<FlowDetailDTO>(`/api/flow/${encodeURIComponent(id)}/unlock`, {
      method: 'POST',
      body: { base_version },
    }),
  confirmFlow: (id: string, base_version: number) =>
    request<FlowDetailDTO>(`/api/flow/${encodeURIComponent(id)}/confirm`, {
      method: 'POST',
      body: { base_version },
    }),
  getFlowVersions: (id: string) =>
    request<{ flow_id: string; items: FlowVersionDTO[] }>(
      `/api/flow/${encodeURIComponent(id)}/versions`,
    ),
  diffFlow: (id: string, fromVersion: number, toVersion: number) =>
    request<FlowDiffResponse>(
      `/api/flow/${encodeURIComponent(id)}/diff?from=${fromVersion}&to=${toVersion}`,
    ),

  // 5. Code & Device Simulator
  generateCode: (payload: {
    flow_id: string;
    snapshot_hash: string;
    provider: string;
    model: string;
  }) => request<GeneratedCodeDTO>('/api/code/generate', { method: 'POST', body: payload }),
  listFlowCodes: (flowId: string) =>
    request<{ items: GeneratedCodeDTO[] }>(`/api/flow/${encodeURIComponent(flowId)}/codes`),
  getCode: (id: string) => request<GeneratedCodeDTO>(`/api/code/${encodeURIComponent(id)}`),
  simulateDevice: (code_id: string) =>
    request<DeviceJobSummaryDTO>('/api/device/simulate', { method: 'POST', body: { code_id } }),
  listDeviceJobs: () => request<{ items: DeviceJobSummaryDTO[] }>('/api/device/jobs'),
  getDeviceJob: (id: string) =>
    request<DeviceJobDetailDTO>(`/api/device/jobs/${encodeURIComponent(id)}`),

  // 6. Models, Billing, Audit, Tasks
  listModels: () => request<{ items: ModelOptionDTO[] }>('/api/models'),
  billingMe: () => request<BillingDashboardResponse>('/api/billing/me'),
  billingGlobal: () => request<BillingDashboardResponse>('/api/billing/global'),
  updatePricing: (payload: {
    provider: string;
    model: string;
    input_micro_usd_per_1k: number;
    output_micro_usd_per_1k: number;
  }) =>
    request<{ items: ModelOptionDTO[] }>('/api/billing/pricing', {
      method: 'PATCH',
      body: payload,
    }),
  listAuditLogs: (params?: { action?: string; actor?: string; limit?: number }) => {
    const qs = new URLSearchParams();
    if (params?.action?.trim()) qs.set('action', params.action.trim());
    if (params?.actor?.trim()) qs.set('actor', params.actor.trim());
    qs.set('limit', String(params?.limit ?? 200));
    return request<{ items: AuditLogItemDTO[] }>(`/api/audit/logs?${qs.toString()}`);
  },
  listTasks: () => request<{ items: ScheduledTaskDTO[] }>('/api/tasks'),
  triggerTask: (key: string) =>
    request<ScheduledTaskDTO>(`/api/tasks/${encodeURIComponent(key)}/trigger`, { method: 'POST' }),
};
