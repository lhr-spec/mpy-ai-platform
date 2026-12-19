import { useCallback, useEffect, useState } from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { Activity, Coins, DollarSign, Hash, RefreshCw, Save } from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import { formatTime, formatUsd, formatUsdPlain } from '../../lib/format';
import type { BillingDashboardResponse, ModelOptionDTO, UserDTO } from '../../types/api';
import { ErrorBanner } from '../ui/ErrorBanner';
import { useToast } from '../ui/Toast';

interface BillingTabProps {
  user: UserDTO;
  models: ModelOptionDTO[];
  onModelsChanged: () => void;
  onQuotaRefresh: () => void;
}

export function BillingTab({ user, models, onModelsChanged, onQuotaRefresh }: BillingTabProps) {
  const { pushToast, pushError } = useToast();
  const isB = user.role === 'B';

  const [scope, setScope] = useState<'me' | 'global'>(isB ? 'global' : 'me');
  const [data, setData] = useState<BillingDashboardResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<ApiError | string | null>(null);

  // Pricing editor drafts keyed by "provider::model"
  const [priceDrafts, setPriceDrafts] = useState<Record<string, { inVal: string; outVal: string }>>(
    {},
  );
  const [savingKey, setSavingKey] = useState<string | null>(null);

  const loadBilling = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = scope === 'global' && isB ? await api.billingGlobal() : await api.billingMe();
      setData(res);
    } catch (err) {
      setError(err instanceof ApiError ? err : '加载计费数据失败');
    } finally {
      setLoading(false);
    }
  }, [scope, isB]);

  useEffect(() => {
    void loadBilling();
  }, [loadBilling]);

  useEffect(() => {
    const next: Record<string, { inVal: string; outVal: string }> = {};
    for (const m of models) {
      next[`${m.provider}::${m.model}`] = {
        inVal: String(m.input_micro_usd_per_1k),
        outVal: String(m.output_micro_usd_per_1k),
      };
    }
    setPriceDrafts(next);
  }, [models]);

  const handleSavePricing = async (m: ModelOptionDTO) => {
    const key = `${m.provider}::${m.model}`;
    const draft = priceDrafts[key];
    if (!draft) return;
    const inNum = Number.parseInt(draft.inVal, 10);
    const outNum = Number.parseInt(draft.outVal, 10);
    if (!Number.isFinite(inNum) || inNum < 0 || !Number.isFinite(outNum) || outNum < 0) {
      pushToast('warning', '单价格式无效', '请输入非负整数（micro_usd / 1K tokens）');
      return;
    }
    setSavingKey(key);
    try {
      await api.updatePricing({
        provider: m.provider,
        model: m.model,
        input_micro_usd_per_1k: inNum,
        output_micro_usd_per_1k: outNum,
      });
      pushToast('success', `已更新参考标价：${m.provider}/${m.model}`, `输入 ${inNum} / 输出 ${outNum} micro_usd`);
      onModelsChanged();
      onQuotaRefresh();
      await loadBilling();
    } catch (err) {
      pushError(err, '更新单价失败');
    } finally {
      setSavingKey(null);
    }
  };

  const quotaPct =
    data && data.quota_micro_usd > 0
      ? Math.min(100, Math.round((data.used_micro_usd / data.quota_micro_usd) * 1000) / 10)
      : 0;

  const byModelChart = (data?.by_model || []).map((m) => ({
    name: m.display_name || `${m.provider}/${m.model}`,
    cost_usd: Number(formatUsdPlain(m.cost_micro_usd, 6)),
    tokens: m.total_tokens,
    calls: m.calls,
  }));

  const trendChart = (data?.trend || []).map((t) => ({
    bucket: t.bucket,
    tokens: t.tokens,
    cost_usd: Number(formatUsdPlain(t.cost_micro_usd, 6)),
    calls: t.calls,
  }));

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-ink">计费与配额中心</h2>
          <p className="text-xs text-slate-500">
            估算费用，按参考标价计（<code className="font-mono">1 USD = 1,000,000 micro_usd</code>）；免费与 Mock 模型亦按参考单价计量以便观测。
          </p>
        </div>

        <div className="flex items-center gap-2">
          {isB && (
            <div role="tablist" aria-label="计费统计范围" className="studio-tablist">
              <button
                type="button"
                role="tab"
                aria-selected={scope === 'me'}
                onClick={() => setScope('me')}
                className="studio-tab px-3 py-1 text-xs font-medium"
              >
                我的计费
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={scope === 'global'}
                onClick={() => setScope('global')}
                className="studio-tab px-3 py-1 text-xs font-medium"
              >
                全局计费
              </button>
            </div>
          )}
          <button
            type="button"
            disabled={loading}
            onClick={() => void loadBilling()}
            className="studio-btn studio-btn-secondary h-8 text-xs"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            刷新
          </button>
        </div>
      </div>

      <ErrorBanner error={error} onDismiss={() => setError(null)} />

      {/* Unified Apple Precision Metrics Strip (no repetitive 4-box SaaS hero template) */}
      <section className="grid divide-y divide-black/[0.06] overflow-hidden rounded-[18px] border border-line bg-surface shadow-apple sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-4 lg:divide-x">
        <div className="p-5">
          <div className="flex items-center justify-between text-[12px] font-medium text-[#636366]">
            <span>总调用次数</span>
            <Activity className="h-4 w-4 text-primary" />
          </div>
          <div className="mt-2 font-mono text-[28px] font-semibold leading-none tracking-[-0.03em] text-ink">
            {data?.summary.total_calls ?? 0}
          </div>
          <div className="mt-2 text-[11.5px] text-[#636366]">
            范围 · {scope === 'global' ? '全租户汇总' : user.username}
          </div>
        </div>

        <div className="p-5">
          <div className="flex items-center justify-between text-[12px] font-medium text-[#636366]">
            <span>总 Tokens</span>
            <Hash className="h-4 w-4 text-[#5856d6]" />
          </div>
          <div className="mt-2 font-mono text-[28px] font-semibold leading-none tracking-[-0.03em] text-ink">
            {(data?.summary.total_tokens ?? 0).toLocaleString()}
          </div>
          <div className="mt-2 font-mono text-[11.5px] text-[#636366]">
            输入 {(data?.summary.prompt_tokens ?? 0).toLocaleString()} · 输出{' '}
            {(data?.summary.completion_tokens ?? 0).toLocaleString()}
          </div>
        </div>

        <div className="p-5">
          <div className="flex items-center justify-between text-[12px] font-medium text-[#636366]">
            <span>估算费用 USD</span>
            <DollarSign className="h-4 w-4 text-[#248a3d]" />
          </div>
          <div className="mt-2 font-mono text-[28px] font-semibold leading-none tracking-[-0.03em] text-[#1d7533]">
            {formatUsd(data?.summary.total_cost_micro_usd ?? 0, 4)}
          </div>
          <div className="mt-2 text-[11.5px] text-[#636366]">按参考标价实时估算</div>
        </div>

        <div className="p-5">
          <div className="flex items-center justify-between text-[12px] font-medium text-[#636366]">
            <span>配额使用率</span>
            <Coins className="h-4 w-4 text-[#b25000]" />
          </div>
          <div className="mt-2 flex items-baseline justify-between gap-2">
            <span className="font-mono text-[28px] font-semibold leading-none tracking-[-0.03em] text-ink">
              {quotaPct.toFixed(1)}%
            </span>
            <span className="font-mono text-[11px] text-[#636366]">
              {formatUsd(data?.used_micro_usd ?? 0, 3)} / {formatUsd(data?.quota_micro_usd ?? 0, 2)}
            </span>
          </div>
          <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-black/[0.07]">
            <div
              className={`h-full rounded-full transition-all duration-300 ${
                quotaPct >= 95 ? 'bg-[#d70015]' : quotaPct >= 75 ? 'bg-[#ff9500]' : 'bg-[#0071e3]'
              }`}
              style={{ width: `${Math.min(100, quotaPct)}%` }}
            />
          </div>
        </div>
      </section>

      {/* Charts */}
      <div className="grid gap-5 lg:grid-cols-2">
        <section className="rounded-[18px] border border-line bg-surface p-5 shadow-apple">
          <h3 className="mb-4 text-[14px] font-semibold tracking-[-0.015em] text-ink">
            按模型统计（Tokens 与估算费用）
          </h3>
          {byModelChart.length === 0 ? (
            <div className="flex h-[260px] items-center justify-center text-xs text-[#86868b]">
              暂无调用记录
            </div>
          ) : (
            <div className="h-[260px] w-full">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={byModelChart} margin={{ top: 8, right: 16, left: 0, bottom: 8 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="rgba(0,0,0,0.07)" vertical={false} />
                  <XAxis dataKey="name" tick={{ fontSize: 11, fill: '#636366' }} axisLine={{ stroke: 'rgba(0,0,0,0.08)' }} tickLine={false} />
                  <YAxis yAxisId="left" tick={{ fontSize: 11, fill: '#636366' }} axisLine={false} tickLine={false} />
                  <YAxis yAxisId="right" orientation="right" tick={{ fontSize: 11, fill: '#248a3d' }} axisLine={false} tickLine={false} />
                  <Tooltip
                    contentStyle={{
                      fontSize: 12,
                      borderColor: 'rgba(0,0,0,0.08)',
                      borderRadius: 12,
                      backgroundColor: 'rgba(255,255,255,0.94)',
                      boxShadow: '0 8px 24px -6px rgba(0,0,0,0.12)',
                    }}
                  />
                  <Legend wrapperStyle={{ fontSize: 11 }} />
                  <Bar yAxisId="left" dataKey="tokens" name="Tokens" fill="#0071e3" radius={[6, 6, 0, 0]} maxBarSize={42} />
                  <Bar yAxisId="right" dataKey="cost_usd" name="估算费用(USD)" fill="#34c759" radius={[6, 6, 0, 0]} maxBarSize={42} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}
        </section>

        <section className="rounded-[18px] border border-line bg-surface p-5 shadow-apple">
          <h3 className="mb-4 text-[14px] font-semibold tracking-[-0.015em] text-ink">
            分钟桶调用趋势（HH:MM）
          </h3>
          {trendChart.length === 0 ? (
            <div className="flex h-[260px] items-center justify-center text-xs text-[#86868b]">
              暂无趋势数据
            </div>
          ) : (
            <div className="h-[260px] w-full">
              <ResponsiveContainer width="100%" height="100%">
                <LineChart data={trendChart} margin={{ top: 8, right: 16, left: 0, bottom: 8 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="rgba(0,0,0,0.07)" vertical={false} />
                  <XAxis dataKey="bucket" tick={{ fontSize: 11, fill: '#636366' }} axisLine={{ stroke: 'rgba(0,0,0,0.08)' }} tickLine={false} />
                  <YAxis yAxisId="left" tick={{ fontSize: 11, fill: '#636366' }} axisLine={false} tickLine={false} />
                  <YAxis yAxisId="right" orientation="right" tick={{ fontSize: 11, fill: '#b25000' }} axisLine={false} tickLine={false} />
                  <Tooltip
                    contentStyle={{
                      fontSize: 12,
                      borderColor: 'rgba(0,0,0,0.08)',
                      borderRadius: 12,
                      backgroundColor: 'rgba(255,255,255,0.94)',
                      boxShadow: '0 8px 24px -6px rgba(0,0,0,0.12)',
                    }}
                  />
                  <Legend wrapperStyle={{ fontSize: 11 }} />
                  <Line
                    yAxisId="left"
                    type="monotone"
                    dataKey="tokens"
                    name="Tokens"
                    stroke="#0071e3"
                    strokeWidth={2.25}
                    dot={{ r: 3.5, fill: '#0071e3', strokeWidth: 0 }}
                    activeDot={{ r: 5 }}
                  />
                  <Line
                    yAxisId="right"
                    type="monotone"
                    dataKey="calls"
                    name="调用次数"
                    stroke="#ff9500"
                    strokeWidth={2.25}
                    dot={{ r: 3.5, fill: '#ff9500', strokeWidth: 0 }}
                    activeDot={{ r: 5 }}
                  />
                </LineChart>
              </ResponsiveContainer>
            </div>
          )}
        </section>
      </div>

      {/* B-only Model Pricing Editor */}
      {isB && (
        <section className="rounded-lg border border-line bg-surface p-4 shadow-sm space-y-3">
          <div>
            <h3 className="text-sm font-semibold text-ink">模型参考标价配置（仅 Role B）</h3>
            <p className="text-xs text-slate-500">
              单位：<code className="font-mono">micro_usd / 1K tokens</code>（例如 500 表示 $0.0005 / 1K tokens）。
            </p>
          </div>
          <div tabIndex={0} role="region" aria-label="模型定价表" className="table-wrapper">
            <table className="studio-table">
              <thead>
                <tr>
                  <th scope="col">模型</th>
                  <th scope="col">状态</th>
                  <th scope="col">输入单价 (micro_usd/1K)</th>
                  <th scope="col">输出单价 (micro_usd/1K)</th>
                  <th scope="col">操作</th>
                </tr>
              </thead>
              <tbody>
                {models.map((m) => {
                  const key = `${m.provider}::${m.model}`;
                  const draft = priceDrafts[key] || {
                    inVal: String(m.input_micro_usd_per_1k),
                    outVal: String(m.output_micro_usd_per_1k),
                  };
                  return (
                    <tr key={key}>
                      <th scope="row" className="sticky-col">
                        <div className="font-semibold text-ink">{m.display_name}</div>
                        <div className="font-mono text-[11px] font-normal text-slate-500">
                          {m.provider}/{m.model}
                        </div>
                      </th>
                      <td>
                        <span
                          className={`rounded border px-1.5 py-0.5 text-[11px] font-medium ${
                            m.available
                              ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                              : 'border-slate-200 bg-slate-100 text-slate-500'
                          }`}
                        >
                          {m.available ? (m.is_mock ? 'Mock 可用' : '真实可用') : '未配置 Key'}
                        </span>
                      </td>
                      <td>
                        <input
                          type="number"
                          min={0}
                          aria-label={`${m.model} 输入单价`}
                          value={draft.inVal}
                          onChange={(e) =>
                            setPriceDrafts((prev) => ({
                              ...prev,
                              [key]: { ...draft, inVal: e.target.value },
                            }))
                          }
                          className="studio-input h-8 w-36 py-0 font-mono text-xs"
                        />
                      </td>
                      <td>
                        <input
                          type="number"
                          min={0}
                          aria-label={`${m.model} 输出单价`}
                          value={draft.outVal}
                          onChange={(e) =>
                            setPriceDrafts((prev) => ({
                              ...prev,
                              [key]: { ...draft, outVal: e.target.value },
                            }))
                          }
                          className="studio-input h-8 w-36 py-0 font-mono text-xs"
                        />
                      </td>
                      <td>
                        <button
                          type="button"
                          disabled={savingKey === key}
                          onClick={() => void handleSavePricing(m)}
                          className="studio-btn studio-btn-primary h-8 px-2.5 text-xs"
                        >
                          <Save className="h-3.5 w-3.5" />
                          {savingKey === key ? '保存中...' : '保存'}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* Calls Detail Table */}
      <section className="space-y-2">
        <h3 className="text-sm font-semibold text-ink">
          调用明细（最近 {data?.items.length ?? 0} 条 / 最多 200 条）
        </h3>
        <div tabIndex={0} role="region" aria-label="LLM 调用计费明细" className="table-wrapper max-h-[420px]">
          <table className="studio-table">
            <thead>
              <tr>
                <th scope="col">ID</th>
                <th scope="col">用户</th>
                <th scope="col">场景</th>
                <th scope="col">模型</th>
                <th scope="col">Tokens (in/out)</th>
                <th scope="col">估算费用</th>
                <th scope="col">耗时</th>
                <th scope="col">状态</th>
                <th scope="col">时间</th>
              </tr>
            </thead>
            <tbody>
              {!data || data.items.length === 0 ? (
                <tr>
                  <td colSpan={9} className="py-8 text-center text-xs text-slate-400">
                    暂无模型调用记录
                  </td>
                </tr>
              ) : (
                data.items.map((item) => (
                  <tr key={item.id}>
                    <th scope="row" className="font-mono text-xs text-slate-600">
                      #{item.id}
                    </th>
                    <td className="font-mono text-xs">{item.username}</td>
                    <td>
                      <span className="rounded border border-line bg-slate-50 px-1.5 py-0.5 font-mono text-[11px]">
                        {item.scene === 'rag_qa' ? 'RAG 问答' : '代码生成'}
                      </span>
                    </td>
                    <td className="font-mono text-xs whitespace-nowrap">
                      {item.provider}/{item.model}
                    </td>
                    <td className="font-mono text-xs whitespace-nowrap">
                      {item.prompt_tokens} / {item.completion_tokens}
                      {item.usage_estimated && (
                        <span className="ml-1.5 rounded bg-amber-100 px-1 py-0.5 text-[10px] font-sans text-amber-800">
                          估算
                        </span>
                      )}
                    </td>
                    <td className="font-mono text-xs font-medium text-emerald-700 whitespace-nowrap">
                      {formatUsd(item.cost_micro_usd, 6)}
                    </td>
                    <td className="font-mono text-xs text-slate-500 whitespace-nowrap">
                      {item.latency_ms}ms
                    </td>
                    <td>
                      <span
                        className={`rounded border px-1.5 py-0.5 text-[10px] font-medium ${
                          item.success
                            ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                            : 'border-rose-200 bg-rose-50 text-rose-700'
                        }`}
                      >
                        {item.success ? '成功' : '失败'}
                      </span>
                    </td>
                    <td className="font-mono text-[11px] text-slate-500 whitespace-nowrap">
                      {formatTime(item.created_at)}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
