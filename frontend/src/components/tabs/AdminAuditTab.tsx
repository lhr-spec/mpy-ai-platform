import React, { useCallback, useEffect, useState } from 'react';
import {
  Clock,
  Play,
  Plus,
  RefreshCw,
  ScrollText,
  ShieldAlert,
  UserMinus,
  Users,
} from 'lucide-react';
import { api, ApiError, probeRawEndpoint } from '../../lib/api';
import { formatTime, formatUsd, formatUsdPlain } from '../../lib/format';
import type { AuditLogItemDTO, ScheduledTaskDTO, UserDTO } from '../../types/api';
import { ErrorBanner } from '../ui/ErrorBanner';
import { Modal } from '../ui/Modal';
import { useToast } from '../ui/Toast';

interface AdminAuditTabProps {
  user: UserDTO;
  onQuotaRefresh: () => void;
}

interface ProbeResult {
  status: number;
  ok: boolean;
  body: unknown;
  ts: string;
}

export function AdminAuditTab({ user, onQuotaRefresh }: AdminAuditTabProps) {
  if (user.role === 'B') {
    return <AdminConsoleB user={user} onQuotaRefresh={onQuotaRefresh} />;
  }
  return <PermissionSelfTestA user={user} />;
}

// ==================== Role B: Users + Scheduled Tasks + Audit Logs ====================
function AdminConsoleB({
  user,
  onQuotaRefresh,
}: {
  user: UserDTO;
  onQuotaRefresh: () => void;
}) {
  const { pushToast, pushError } = useToast();

  const [users, setUsers] = useState<UserDTO[]>([]);
  const [tasks, setTasks] = useState<ScheduledTaskDTO[]>([]);
  const [logs, setLogs] = useState<AuditLogItemDTO[]>([]);
  const [quotaDrafts, setQuotaDrafts] = useState<Record<number, string>>({});
  const [filterAction, setFilterAction] = useState('');
  const [filterActor, setFilterActor] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<ApiError | string | null>(null);
  const [triggeringKey, setTriggeringKey] = useState<string | null>(null);

  // Create A User Modal
  const [createOpen, setCreateOpen] = useState(false);
  const [newUsername, setNewUsername] = useState('');
  const [newPassword, setNewPassword] = useState('a123456');
  const [newQuotaUsd, setNewQuotaUsd] = useState('5.00');
  const [newCanUpload, setNewCanUpload] = useState(true);
  const [newCanDownload, setNewCanDownload] = useState(false);
  const [newCanGenerate, setNewCanGenerate] = useState(true);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<ApiError | string | null>(null);

  // Confirm disable modal
  const [disableTarget, setDisableTarget] = useState<UserDTO | null>(null);
  const [disabling, setDisabling] = useState(false);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [uRes, tRes, lRes] = await Promise.all([
        api.listUsers(),
        api.listTasks().catch(() => ({ items: [] as ScheduledTaskDTO[] })),
        api.listAuditLogs({ action: filterAction, actor: filterActor, limit: 200 }),
      ]);
      setUsers(uRes.items);
      const qd: Record<number, string> = {};
      for (const u of uRes.items) {
        qd[u.id] = formatUsdPlain(u.quota_micro_usd, 4);
      }
      setQuotaDrafts(qd);
      setTasks(tRes.items);
      setLogs(lRes.items);
    } catch (err) {
      setError(err instanceof ApiError ? err : '加载管理数据失败');
    } finally {
      setLoading(false);
    }
  }, [filterAction, filterActor]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleToggleFlag = async (
    target: UserDTO,
    flag: 'can_upload' | 'can_download' | 'can_generate',
  ) => {
    try {
      const updated = await api.updateUserPermissions(target.id, { [flag]: !target[flag] });
      setUsers((prev) =>
        prev.map((u) => (u.id === updated.id ? { ...updated, private_doc_count: u.private_doc_count } : u)),
      );
      pushToast('success', `已更新 ${target.username} 权限`, `${flag} = ${String(updated[flag])}`);
      void loadAll();
    } catch (err) {
      pushError(err, '修改权限开关失败');
    }
  };

  const handleSaveQuota = async (target: UserDTO) => {
    const usd = Number.parseFloat(quotaDrafts[target.id] ?? '');
    if (!Number.isFinite(usd) || usd < 0) {
      pushToast('warning', '配额金额无效', '请输入非负 USD 数值');
      return;
    }
    const micro = Math.round(usd * 1_000_000);
    try {
      await api.updateUserPermissions(target.id, { quota_micro_usd: micro });
      pushToast('success', `已更新 ${target.username} 配额`, `新配额：${formatUsd(micro, 4)}`);
      if (target.id === user.id) onQuotaRefresh();
      await loadAll();
    } catch (err) {
      pushError(err, '修改配额失败');
    }
  };

  const handleCreateUser = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreating(true);
    setCreateError(null);
    const usd = Number.parseFloat(newQuotaUsd);
    if (!Number.isFinite(usd) || usd < 0) {
      setCreateError('配额请输入非负数字');
      setCreating(false);
      return;
    }
    try {
      const created = await api.createUser({
        username: newUsername.trim(),
        password: newPassword,
        can_upload: newCanUpload,
        can_download: newCanDownload,
        can_generate: newCanGenerate,
        quota_micro_usd: Math.round(usd * 1_000_000),
      });
      pushToast('success', `已新增 A 账号：${created.username}`, `配额 ${formatUsd(created.quota_micro_usd, 2)}`);
      setCreateOpen(false);
      setNewUsername('');
      await loadAll();
    } catch (err) {
      setCreateError(err instanceof ApiError ? err : '创建用户失败');
    } finally {
      setCreating(false);
    }
  };

  const handleDisableUser = async () => {
    if (!disableTarget) return;
    setDisabling(true);
    try {
      const res = await api.disableUser(disableTarget.id);
      pushToast(
        'success',
        `已逻辑禁用账号 ${disableTarget.username}`,
        `会话已即时吊销，${res.transferred_docs} 份私有文档已移交由 ${user.username} 托管`,
      );
      setDisableTarget(null);
      await loadAll();
    } catch (err) {
      pushError(err, '禁用用户失败');
    } finally {
      setDisabling(false);
    }
  };

  const handleTriggerTask = async (key: string) => {
    setTriggeringKey(key);
    try {
      const updated = await api.triggerTask(key);
      setTasks((prev) => prev.map((t) => (t.task_key === key ? updated : t)));
      pushToast('success', `定时任务已触发：${updated.name}`, updated.last_detail || updated.last_status);
      await loadAll();
    } catch (err) {
      pushError(err, '触发定时任务失败');
    } finally {
      setTriggeringKey(null);
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-base font-semibold text-ink">系统管理与全局审计（Role B 控制台）</h2>
          <p className="text-xs text-slate-500">
            实时管理 A 账号权限开关、配额、逻辑禁用（即刻吊销会话并移交私有库托管）、定时任务与全量审计记录。
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={loading}
            onClick={() => void loadAll()}
            className="studio-btn studio-btn-secondary h-8 text-xs"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            刷新全部
          </button>
          <button
            type="button"
            onClick={() => {
              setCreateError(null);
              setCreateOpen(true);
            }}
            className="studio-btn studio-btn-primary h-8 text-xs"
          >
            <Plus className="h-3.5 w-3.5" />
            新增 A 账号
          </button>
        </div>
      </div>

      <ErrorBanner error={error} onDismiss={() => setError(null)} />

      {/* Users Table */}
      <section className="space-y-2.5">
        <div className="flex items-center gap-2 text-sm font-semibold text-ink">
          <Users className="h-4 w-4 text-primary" />
          <span>账号与权限矩阵</span>
        </div>
        <div tabIndex={0} role="region" aria-label="用户管理列表" className="table-wrapper">
          <table className="studio-table">
            <thead>
              <tr>
                <th scope="col">用户名</th>
                <th scope="col">角色 / 状态</th>
                <th scope="col">上传开关</th>
                <th scope="col">单文档下载</th>
                <th scope="col">生成/下发</th>
                <th scope="col">私有文档</th>
                <th scope="col">已用 / 配额 (USD)</th>
                <th scope="col">操作</th>
              </tr>
            </thead>
            <tbody>
              {users.map((u) => (
                <tr key={u.id} className={!u.active ? 'opacity-65 bg-slate-50/50' : ''}>
                  <th scope="row" className="sticky-col font-mono whitespace-nowrap">
                    <div>{u.username}</div>
                    <div className="text-[10px] font-normal text-slate-400">
                      ID #{u.id} · {u.tenant_id}
                    </div>
                  </th>
                  <td className="whitespace-nowrap">
                    <div className="flex items-center gap-1.5">
                      <span
                        className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-bold ${
                          u.role === 'B'
                            ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                            : 'border-blue-200 bg-blue-50 text-blue-700'
                        }`}
                      >
                        {u.role}
                      </span>
                      <span
                        className={`rounded border px-1.5 py-0.5 text-[10px] font-medium ${
                          u.active
                            ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                            : 'border-rose-200 bg-rose-50 text-rose-700'
                        }`}
                      >
                        {u.active ? '启用' : '已禁用'}
                      </span>
                    </div>
                  </td>
                  {(['can_upload', 'can_download', 'can_generate'] as const).map((flag) => (
                    <td key={flag}>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={u[flag]}
                        disabled={u.role === 'B'}
                        onClick={() => void handleToggleFlag(u, flag)}
                        className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors disabled:opacity-50 ${
                          u[flag]
                            ? 'border-emerald-600 bg-emerald-500'
                            : 'border-slate-300 bg-slate-200'
                        }`}
                        title={u.role === 'B' ? '管理员固定拥有全部权限' : `切换 ${flag}`}
                      >
                        <span
                          className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow transition-transform ${
                            u[flag] ? 'translate-x-4' : 'translate-x-0.5'
                          }`}
                        />
                      </button>
                    </td>
                  ))}
                  <td className="font-mono text-xs text-center">{u.private_doc_count ?? 0}</td>
                  <td className="whitespace-nowrap">
                    <div className="flex items-center gap-1.5">
                      <span className="font-mono text-[11px] text-slate-500">
                        {formatUsd(u.used_micro_usd, 3)} /
                      </span>
                      <input
                        type="number"
                        step="0.0001"
                        min="0"
                        aria-label={`${u.username} 配额 USD`}
                        value={quotaDrafts[u.id] ?? formatUsdPlain(u.quota_micro_usd, 4)}
                        onChange={(e) =>
                          setQuotaDrafts((prev) => ({ ...prev, [u.id]: e.target.value }))
                        }
                        className="studio-input h-7 w-24 py-0 font-mono text-xs"
                      />
                      <button
                        type="button"
                        onClick={() => void handleSaveQuota(u)}
                        className="studio-btn studio-btn-secondary h-7 px-2 text-[11px]"
                      >
                        保存
                      </button>
                    </div>
                  </td>
                  <td className="whitespace-nowrap">
                    {u.role === 'A' && u.active ? (
                      <button
                        type="button"
                        onClick={() => setDisableTarget(u)}
                        className="studio-btn studio-btn-danger h-7 px-2 text-[11px]"
                      >
                        <UserMinus className="h-3 w-3" />
                        逻辑禁用
                      </button>
                    ) : (
                      <span className="text-[11px] text-slate-400">
                        {u.role === 'B' ? '受保护' : '已停用'}
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Scheduled Tasks Cards */}
      {tasks.length > 0 && (
        <section className="space-y-2.5">
          <div className="flex items-center gap-2 text-sm font-semibold text-ink">
            <Clock className="h-4 w-4 text-primary" />
            <span>后台定时任务</span>
          </div>
          <div className="grid gap-3 md:grid-cols-2">
            {tasks.map((t) => (
              <div
                key={t.task_key}
                className="flex flex-col justify-between gap-3 rounded-lg border border-line bg-surface p-4 shadow-sm"
              >
                <div className="space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-sm font-semibold text-ink">{t.name}</h3>
                    <span className="rounded border border-line bg-slate-50 px-1.5 py-0.5 font-mono text-[10px] text-slate-600">
                      每 {t.interval_sec}s · 已执行 {t.run_count} 次
                    </span>
                  </div>
                  <div className="font-mono text-[11px] text-slate-500">{t.task_key}</div>
                  <div className="text-xs text-slate-600">
                    最近状态：
                    <span className="font-mono font-medium text-ink">{t.last_status}</span>
                    {t.last_run_at && (
                      <span className="ml-2 font-mono text-[11px] text-slate-400">
                        {formatTime(t.last_run_at)}
                      </span>
                    )}
                  </div>
                  {t.last_detail && (
                    <div className="rounded bg-slate-50 px-2 py-1 font-mono text-[11px] text-slate-600 break-words">
                      {t.last_detail}
                    </div>
                  )}
                </div>
                <div className="flex justify-end">
                  <button
                    type="button"
                    disabled={triggeringKey === t.task_key}
                    onClick={() => void handleTriggerTask(t.task_key)}
                    className="studio-btn studio-btn-secondary h-8 text-xs"
                  >
                    <Play className="h-3.5 w-3.5" />
                    {triggeringKey === t.task_key ? '执行中...' : '立即执行'}
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Global Audit Log Table */}
      <section className="space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-sm font-semibold text-ink">
            <ScrollText className="h-4 w-4 text-primary" />
            <span>全局审计日志（{logs.length} 条）</span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              aria-label="按动作过滤审计日志"
              placeholder="action (如 permission_denied)"
              value={filterAction}
              onChange={(e) => setFilterAction(e.target.value)}
              className="studio-input h-8 w-52 py-0 font-mono text-xs"
            />
            <input
              type="text"
              aria-label="按操作人过滤审计日志"
              placeholder="actor (如 userA)"
              value={filterActor}
              onChange={(e) => setFilterActor(e.target.value)}
              className="studio-input h-8 w-36 py-0 font-mono text-xs"
            />
            <button
              type="button"
              onClick={() => void loadAll()}
              className="studio-btn studio-btn-secondary h-8 text-xs"
            >
              筛选
            </button>
          </div>
        </div>

        <div tabIndex={0} role="region" aria-label="全局审计日志" className="table-wrapper max-h-[460px]">
          <table className="studio-table">
            <thead>
              <tr>
                <th scope="col">ID</th>
                <th scope="col">操作人</th>
                <th scope="col">动作</th>
                <th scope="col">目标</th>
                <th scope="col">详情</th>
                <th scope="col">时间</th>
              </tr>
            </thead>
            <tbody>
              {logs.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-8 text-center text-xs text-slate-400">
                    暂无匹配的审计记录
                  </td>
                </tr>
              ) : (
                logs.map((log) => (
                  <tr key={log.id}>
                    <th scope="row" className="font-mono text-xs text-slate-500">
                      #{log.id}
                    </th>
                    <td className="font-mono text-xs whitespace-nowrap">{log.actor_name}</td>
                    <td className="whitespace-nowrap">
                      <span
                        className={`rounded border px-1.5 py-0.5 font-mono text-[11px] font-medium ${
                          log.action === 'permission_denied' || log.action === 'login_failed'
                            ? 'border-rose-300 bg-rose-50 text-rose-700'
                            : log.action === 'rag_duplicate_rejected'
                              ? 'border-amber-200 bg-amber-50 text-amber-800'
                              : log.action === 'flow_confirm'
                                ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                                : 'border-line bg-slate-50 text-slate-700'
                        }`}
                      >
                        {log.action}
                      </span>
                    </td>
                    <td className="font-mono text-[11px] text-slate-600 max-w-[180px] truncate" title={log.target}>
                      {log.target}
                    </td>
                    <td className="text-xs text-slate-700 max-w-[360px] break-words">
                      {log.detail}
                    </td>
                    <td className="font-mono text-[11px] text-slate-500 whitespace-nowrap">
                      {formatTime(log.created_at)}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Create A Account Modal */}
      <Modal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        title="新增 Role A 账号"
        subtitle="新账号强制归属当前租户且 role='A'。"
        size="sm"
        footer={
          <>
            <button
              type="button"
              onClick={() => setCreateOpen(false)}
              className="studio-btn studio-btn-secondary"
            >
              取消
            </button>
            <button
              type="submit"
              form="create-user-form"
              disabled={creating}
              className="studio-btn studio-btn-primary"
            >
              {creating ? '创建中...' : '确认创建'}
            </button>
          </>
        }
      >
        <form id="create-user-form" onSubmit={handleCreateUser} className="space-y-3">
          <ErrorBanner error={createError} onDismiss={() => setCreateError(null)} />
          <div className="space-y-1">
            <label htmlFor="nu-name" className="block text-xs font-medium text-slate-700">
              用户名 <span className="text-danger">*</span>
            </label>
            <input
              id="nu-name"
              type="text"
              required
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              value={newUsername}
              onChange={(e) => setNewUsername(e.target.value)}
              placeholder="如 userA3"
              className="studio-input font-mono text-xs"
            />
          </div>
          <div className="space-y-1">
            <label htmlFor="nu-pwd" className="block text-xs font-medium text-slate-700">
              初始密码 <span className="text-danger">*</span>
            </label>
            <input
              id="nu-pwd"
              type="password"
              required
              autoComplete="new-password"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              className="studio-input font-mono text-xs"
            />
          </div>
          <div className="space-y-1">
            <label htmlFor="nu-quota" className="block text-xs font-medium text-slate-700">
              初始配额 (USD)
            </label>
            <input
              id="nu-quota"
              type="number"
              step="0.01"
              min="0"
              value={newQuotaUsd}
              onChange={(e) => setNewQuotaUsd(e.target.value)}
              className="studio-input font-mono text-xs"
            />
          </div>
          <fieldset className="space-y-1.5 rounded border border-line bg-slate-50 p-2.5 text-xs">
            <legend className="px-1 text-[11px] font-medium text-slate-600">初始权限开关</legend>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={newCanUpload}
                onChange={(e) => setNewCanUpload(e.target.checked)}
                className="accent-primary"
              />
              允许上传 (can_upload)
            </label>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={newCanDownload}
                onChange={(e) => setNewCanDownload(e.target.checked)}
                className="accent-primary"
              />
              允许单文档下载 (can_download)
            </label>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={newCanGenerate}
                onChange={(e) => setNewCanGenerate(e.target.checked)}
                className="accent-primary"
              />
              允许代码生成与下发 (can_generate)
            </label>
          </fieldset>
        </form>
      </Modal>

      {/* Disable Confirmation Modal */}
      <Modal
        open={!!disableTarget}
        onClose={() => setDisableTarget(null)}
        title={`确认逻辑禁用账号：${disableTarget?.username ?? ''}`}
        size="sm"
        footer={
          <>
            <button
              type="button"
              autoFocus
              onClick={() => setDisableTarget(null)}
              className="studio-btn studio-btn-secondary"
            >
              取消
            </button>
            <button
              type="button"
              disabled={disabling}
              onClick={() => void handleDisableUser()}
              className="studio-btn studio-btn-danger-solid"
            >
              {disabling ? '禁用中...' : '确认禁用并移交文档'}
            </button>
          </>
        }
      >
        <p className="text-xs leading-relaxed text-slate-700">
          禁用后，后端将在同一事务内：立即清除该用户的所有登录会话（其下次请求返回 HTTP 401）、将其名下{' '}
          <strong className="font-mono">{disableTarget?.private_doc_count ?? 0}</strong>{' '}
          份私有文档的 <code className="font-mono">managed_by</code> 移交给{' '}
          <code className="font-mono font-semibold">{user.username}</code>，并把排队中的设备任务标记为失败。
        </p>
      </Modal>
    </div>
  );
}

// ==================== Role A: Live HTTP 403 Permission Self-Test Console ====================
function PermissionSelfTestA({ user }: { user: UserDTO }) {
  const [firstDocId, setFirstDocId] = useState<string>('kb_esp32s3');
  const [results, setResults] = useState<Record<string, ProbeResult>>({});
  const [runningId, setRunningId] = useState<string | null>(null);

  useEffect(() => {
    api
      .listRagDocs('all')
      .then((res) => {
        if (res.items[0]?.id) setFirstDocId(res.items[0].id);
      })
      .catch(() => {});
  }, []);

  const tests = [
    {
      id: 'export_zip',
      title: '1. 导出私有知识库 zip',
      method: 'GET',
      path: '/api/rag/export.zip?scope=private',
      expect: '预期 HTTP 403（export.zip 永远仅 B）',
    },
    {
      id: 'patch_doc',
      title: '2. 篡改知识库文档',
      method: 'PATCH',
      path: `/api/rag/docs/${firstDocId}`,
      body: { title: '越权篡改测试', change_note: 'A 账号自测' },
      expect: '预期 HTTP 403（PATCH 修改永远仅 B）',
    },
    {
      id: 'delete_user',
      title: '3. 删除管理员 / 其他用户',
      method: 'DELETE',
      path: '/api/users/2',
      expect: '预期 HTTP 403（用户管理永远仅 B）',
    },
    {
      id: 'billing_global',
      title: '4. 查看全局计费大盘',
      method: 'GET',
      path: '/api/billing/global',
      expect: '预期 HTTP 403（全局计费永远仅 B）',
    },
    {
      id: 'audit_logs',
      title: '5. 查看全局审计日志',
      method: 'GET',
      path: '/api/audit/logs',
      expect: '预期 HTTP 403（审计日志永远仅 B）',
    },
    {
      id: 'download_doc',
      title: '6. 单文档下载（展示开关效果）',
      method: 'GET',
      path: `/api/rag/docs/${firstDocId}/download`,
      expect: user.can_download
        ? '当前 can_download=true，预期 HTTP 200'
        : '当前 can_download=false，预期 HTTP 403',
    },
  ];

  const runProbe = async (t: (typeof tests)[number]) => {
    setRunningId(t.id);
    try {
      const res = await probeRawEndpoint(t.method, t.path, t.body);
      setResults((prev) => ({
        ...prev,
        [t.id]: { ...res, ts: new Date().toISOString() },
      }));
    } catch (e) {
      setResults((prev) => ({
        ...prev,
        [t.id]: {
          status: 0,
          ok: false,
          body: { error: e instanceof Error ? e.message : String(e) },
          ts: new Date().toISOString(),
        },
      }));
    } finally {
      setRunningId(null);
    }
  };

  const runAll = async () => {
    for (const t of tests) {
      await runProbe(t);
    }
  };

  return (
    <div className="space-y-4">
      <div className="rounded-lg border border-rose-200 bg-rose-50/60 p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <ShieldAlert className="h-5 w-5 text-rose-600" />
              <h2 className="text-base font-semibold text-rose-950">
                权限自测台（实测后端 HTTP 403）
              </h2>
            </div>
            <p className="text-xs text-rose-900/90">
              当前账号 <code className="font-mono font-semibold">{user.username}</code>（Role A）。下方按钮直接向后端发起真实带 Token 请求，管理员 B 可在「系统与审计」页同步看到{' '}
              <code className="font-mono font-semibold">permission_denied</code> 审计日志。
            </p>
          </div>
          <button
            type="button"
            disabled={runningId !== null}
            onClick={() => void runAll()}
            className="studio-btn studio-btn-danger-solid"
          >
            <Play className="h-3.5 w-3.5" />
            一键实测全部 6 项
          </button>
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-2 text-xs">
          <label htmlFor="probe-doc-id" className="font-medium text-rose-950">
            目标文档 ID (firstDocId):
          </label>
          <input
            id="probe-doc-id"
            type="text"
            value={firstDocId}
            onChange={(e) => setFirstDocId(e.target.value)}
            className="studio-input h-8 w-64 py-0 font-mono text-xs"
          />
          <span className="rounded border border-rose-200 bg-white/80 px-2 py-0.5 font-mono text-[11px] text-slate-700">
            can_download: {String(user.can_download)}
          </span>
        </div>
      </div>

      <div className="grid gap-3 md:grid-cols-2">
        {tests.map((t) => {
          const r = results[t.id];
          return (
            <article
              key={t.id}
              className="flex flex-col rounded-lg border border-line bg-surface p-4 shadow-sm space-y-2.5"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <h3 className="text-sm font-semibold text-ink">{t.title}</h3>
                  <div className="mt-1 flex flex-wrap items-center gap-1.5 font-mono text-[11px]">
                    <span className="rounded bg-slate-800 px-1.5 py-0.5 font-semibold text-white">
                      {t.method}
                    </span>
                    <span className="text-slate-600 break-all">{t.path}</span>
                  </div>
                  <div className="mt-1 text-[11px] text-slate-500">{t.expect}</div>
                </div>
                {r && (
                  <span
                    className={`shrink-0 rounded-md border px-2 py-1 font-mono text-xs font-bold ${
                      r.status === 403
                        ? 'border-rose-300 bg-rose-100 text-rose-800'
                        : r.status >= 200 && r.status < 300
                          ? 'border-emerald-300 bg-emerald-100 text-emerald-800'
                          : 'border-amber-300 bg-amber-100 text-amber-800'
                    }`}
                  >
                    HTTP {r.status}
                  </span>
                )}
              </div>

              <div className="flex justify-end">
                <button
                  type="button"
                  disabled={runningId === t.id}
                  onClick={() => void runProbe(t)}
                  className="studio-btn studio-btn-secondary h-8 text-xs"
                >
                  <Play className="h-3 w-3" />
                  {runningId === t.id ? '请求中...' : '发起实测请求'}
                </button>
              </div>

              {r && (
                <pre className="max-h-40 overflow-auto rounded-md border border-slate-800 bg-slate-950 p-2.5 font-mono text-[11px] leading-relaxed text-slate-100 whitespace-pre-wrap break-all">
                  {typeof r.body === 'string' ? r.body : JSON.stringify(r.body, null, 2)}
                </pre>
              )}
            </article>
          );
        })}
      </div>
    </div>
  );
}
