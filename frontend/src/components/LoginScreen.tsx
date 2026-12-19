import React, { useEffect, useState } from 'react';
import { ArrowRight, Cpu, Eye, EyeOff, ShieldCheck } from 'lucide-react';
import { api, ApiError, type HealthResponse } from '../lib/api';
import type { LoginResponse } from '../types/api';
import { ErrorBanner } from './ui/ErrorBanner';

interface LoginScreenProps {
  onSuccess: (res: LoginResponse) => void;
  sessionNotice?: string | null;
}

const DEMO_ACCOUNTS = [
  { username: 'adminB', password: 'admin123', role: 'B', desc: '管理员 · 导出 / 审计 / 权限' },
  { username: 'userA', password: 'a123456', role: 'A', desc: '贡献者 · 受限片段 / 门禁' },
  { username: 'userA2', password: 'a123456', role: 'A', desc: '对照账号 · 隔离 / 并发队列' },
] as const;

export function LoginScreen({ onSuccess, sessionNotice }: LoginScreenProps) {
  const [username, setUsername] = useState('userA');
  const [password, setPassword] = useState('a123456');
  const [showPwd, setShowPwd] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<ApiError | string | null>(sessionNotice || null);
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [healthErr, setHealthErr] = useState(false);

  useEffect(() => {
    let active = true;
    api
      .health()
      .then((res) => {
        if (active) setHealth(res);
      })
      .catch(() => {
        if (active) setHealthErr(true);
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (sessionNotice) setError(sessionNotice);
  }, [sessionNotice]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const res = await api.login(username.trim(), password);
      onSuccess(res);
    } catch (err) {
      setError(err instanceof ApiError ? err : '登录失败，请检查账号和密码');
    } finally {
      setLoading(false);
    }
  };

  return (
    <main className="studio-grid-bg flex min-h-screen flex-col items-center justify-center px-4 py-10">
      <div className="w-full max-w-[432px] space-y-5">
        {/* Main Cupertino Sign-In Sheet */}
        <section className="rounded-[24px] border border-black/[0.08] bg-white/95 p-8 shadow-apple-lg backdrop-blur-xl">
          <div className="flex flex-col items-center text-center">
            <div
              className="flex h-14 w-14 items-center justify-center rounded-[16px] bg-gradient-to-b from-[#2c2c2e] to-[#141416] text-white shadow-md"
              style={{
                boxShadow:
                  'inset 0 1px 0 rgba(255,255,255,0.22), 0 8px 20px -6px rgba(0,0,0,0.38)',
              }}
            >
              <Cpu className="h-7 w-7 stroke-[1.75]" />
            </div>
            <h1 className="mt-4 text-[22px] font-semibold tracking-[-0.025em] text-ink">
              MicroPython AI Studio
            </h1>
            <p className="mt-1 text-[13px] text-[#636366]">
              硬件知识库 · 流程图门禁 · 固件生成工作台
            </p>
          </div>

          <div className="mt-6 space-y-5">
            <ErrorBanner error={error} onDismiss={() => setError(null)} />

            <form onSubmit={handleSubmit} className="space-y-4">
              <div className="space-y-1.5">
                <label
                  htmlFor="login-username"
                  className="block text-[12px] font-medium text-[#48484a]"
                >
                  账号名称 <span aria-hidden="true" className="text-danger">*</span>
                </label>
                <input
                  id="login-username"
                  name="username"
                  type="text"
                  autoComplete="username"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  enterKeyHint="next"
                  required
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  className="studio-input min-h-[42px] font-mono text-[14px]"
                  placeholder="userA 或 adminB"
                />
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="login-password"
                  className="block text-[12px] font-medium text-[#48484a]"
                >
                  访问密码 <span aria-hidden="true" className="text-danger">*</span>
                </label>
                <div className="relative">
                  <input
                    id="login-password"
                    name="password"
                    type={showPwd ? 'text' : 'password'}
                    autoComplete="current-password"
                    enterKeyHint="done"
                    required
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    className="studio-input min-h-[42px] pr-10 font-mono text-[14px]"
                    placeholder="输入密码"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPwd((v) => !v)}
                    aria-pressed={showPwd}
                    aria-label={showPwd ? '隐藏密码' : '显示密码'}
                    className="absolute inset-y-0 right-0 flex items-center px-3 text-[#86868b] transition-colors hover:text-ink"
                  >
                    {showPwd ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
              </div>

              <button
                type="submit"
                disabled={loading}
                className="studio-btn studio-btn-primary min-h-[44px] w-full rounded-full text-[14px] font-medium"
              >
                <span>{loading ? '正在验证会话...' : '继续进入工作台'}</span>
                {!loading && <ArrowRight className="h-4 w-4" />}
              </button>
            </form>

            {/* Quick Account Switcher */}
            <div className="border-t border-black/[0.06] pt-5">
              <div className="mb-2.5 flex items-center justify-between text-[12px] text-[#636366]">
                <span className="font-medium">快速填充演示账号</span>
                <span className="font-mono text-[11px] text-[#86868b]">标签页会话隔离</span>
              </div>
              <div className="divide-y divide-black/[0.05] overflow-hidden rounded-[14px] border border-black/[0.07] bg-[#fbfbfd]">
                {DEMO_ACCOUNTS.map((acc) => {
                  const isActive = username === acc.username;
                  return (
                    <button
                      key={acc.username}
                      type="button"
                      onClick={() => {
                        setUsername(acc.username);
                        setPassword(acc.password);
                        setError(null);
                      }}
                      className={`flex w-full items-center justify-between px-3.5 py-2.5 text-left text-[12px] transition-colors ${
                        isActive ? 'bg-[#0071e3]/[0.07]' : 'hover:bg-black/[0.025]'
                      }`}
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <span
                          className={`inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full font-mono text-[11px] font-semibold ${
                            acc.role === 'B'
                              ? 'bg-[#248a3d]/12 text-[#1d7533]'
                              : 'bg-[#0071e3]/12 text-[#0071e3]'
                          }`}
                        >
                          {acc.role}
                        </span>
                        <div className="truncate">
                          <span className="font-mono font-semibold text-ink">{acc.username}</span>
                          <span className="mx-1.5 text-black/20">/</span>
                          <span className="font-mono text-[#636366]">{acc.password}</span>
                        </div>
                      </div>
                      <span className="ml-2 hidden shrink-0 text-[11px] text-[#636366] sm:inline">
                        {acc.desc}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        </section>

        {/* Quiet System Telemetry Strip */}
        <div className="flex flex-wrap items-center justify-between gap-2 px-2 text-[11.5px] text-[#636366]">
          <div className="flex items-center gap-1.5">
            <ShieldCheck className="h-3.5 w-3.5 text-[#248a3d]" />
            <span>双标签页可并行登录 A / B 账号</span>
          </div>
          {health ? (
            <span className="inline-flex items-center gap-1.5 font-mono text-[#48484a]">
              <span className="h-2 w-2 rounded-full bg-[#34c759]" />
              {health.fts5_enabled ? 'FTS5' : 'LIKE'} · {health.db_wal ? 'WAL' : 'DB'} ·{' '}
              {health.providers.filter((p) => p.available).length}/{health.providers.length} 模型就绪
            </span>
          ) : healthErr ? (
            <span className="font-mono text-danger">后端服务未连接</span>
          ) : (
            <span className="font-mono text-[#86868b]">检测服务状态...</span>
          )}
        </div>
      </div>
    </main>
  );
}
