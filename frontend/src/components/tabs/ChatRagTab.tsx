import React, { useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  Bot,
  ChevronDown,
  ChevronUp,
  Lock,
  Search,
  Sparkles,
  Tag,
} from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import { formatUsd } from '../../lib/format';
import type { ModelOptionDTO, RagCitationDTO, RagScope, RagSearchResponse, UserDTO } from '../../types/api';
import { ErrorBanner } from '../ui/ErrorBanner';

interface ChatRagTabProps {
  user: UserDTO;
  selectedModel: ModelOptionDTO | null;
  onQuotaRefresh: () => void;
}

const SAMPLE_QUERIES = ['GPIO4 温湿度', 'ESP32-S3 禁用引脚', 'I2C BH1750', '冷链 报警策略', 'RP2040 ADC'];

function renderAnswerWithRefs(text: string) {
  const parts = text.split(/(\[\d+\])/g);
  return parts.map((part, i) => {
    if (/^\[\d+\]$/.test(part)) {
      return (
        <span
          key={i}
          className="mx-0.5 inline-flex items-center rounded-full bg-[#0071e3]/12 px-1.5 py-0 font-mono text-[11px] font-semibold text-[#0071e3] align-baseline"
        >
          {part}
        </span>
      );
    }
    return <React.Fragment key={i}>{part}</React.Fragment>;
  });
}

export function ChatRagTab({ user, selectedModel, onQuotaRefresh }: ChatRagTabProps) {
  const [query, setQuery] = useState('GPIO4 温湿度');
  const [scope, setScope] = useState<'all' | RagScope>('all');
  const [board, setBoard] = useState('');
  const [askLlm, setAskLlm] = useState(true);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<ApiError | string | null>(null);
  const [result, setResult] = useState<RagSearchResponse | null>(null);
  const [expandedIds, setExpandedIds] = useState<Record<number, boolean>>({});

  const executeSearch = async (qValue = query) => {
    const trimmed = qValue.trim();
    if (!trimmed) {
      setError('请输入检索关键词');
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await api.searchRag({
        q: trimmed,
        scope,
        board,
        k: 5,
        ask_llm: askLlm,
        provider: selectedModel?.provider,
        model: selectedModel?.model,
      });
      setResult(res);
      setExpandedIds({});
      if (askLlm) {
        onQuotaRefresh();
      }
    } catch (err) {
      setError(err instanceof ApiError ? err : '检索请求失败');
    } finally {
      setLoading(false);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void executeSearch();
  };

  const toggleExpand = (chunkId: number) => {
    setExpandedIds((prev) => ({ ...prev, [chunkId]: !prev[chunkId] }));
  };

  return (
    <div className="space-y-4">
      <div className="rounded-lg border border-line bg-surface p-4 shadow-sm">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-ink">
              知识检索与引用问答
              <span className="ml-2 rounded-full bg-[#0071e3]/10 px-2 py-0.5 font-mono text-[10.5px] font-medium text-[#0071e3]">
                {result?.retrieval_mode === 'bge-m3+reranker'
                  ? 'BGE-M3 向量 + BGE-Reranker 精排'
                  : result?.retrieval_mode === 'bge-m3'
                    ? 'BGE-M3 向量检索'
                    : result?.retrieval_mode === 'fts5+reranker'
                      ? '混合召回 + BGE-Reranker'
                      : 'BGE-M3 / FTS5 自动适配'}
              </span>
            </h2>
            <p className="text-xs text-slate-500">
              {user.role === 'B'
                ? '管理员视角：检索与问答可使用完整原文，引用卡片支持展开全文。'
                : '终端用户视角（受限模式）：后端序列化层仅下发 ≤140 字受限片段，防套取完整原文。'}
            </p>
          </div>
          <span
            className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium ${
              user.role === 'B'
                ? 'bg-[#248a3d]/12 text-[#1d7533]'
                : 'bg-[#ff9500]/12 text-[#9a4500]'
            }`}
          >
            {user.role === 'B' ? (
              <>
                <BookOpen className="h-3.5 w-3.5" />
                可见完整原文
              </>
            ) : (
              <>
                <Lock className="h-3.5 w-3.5" />
                仅受限片段
              </>
            )}
          </span>
        </div>

        <search>
          <form onSubmit={handleSubmit} className="space-y-3">
            <div className="flex flex-col gap-2 md:flex-row md:items-center">
              <div className="relative flex-1">
                <label htmlFor="rag-search-q" className="sr-only">
                  检索关键词或问题
                </label>
                <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                <input
                  id="rag-search-q"
                  name="q"
                  type="search"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  enterKeyHint="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && e.nativeEvent.isComposing) {
                      e.preventDefault();
                    }
                  }}
                  placeholder="输入关键词，例如：GPIO4 温湿度、BH1750 I2C、冷链看门狗..."
                  className="studio-input pl-9"
                />
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <div className="flex items-center gap-1.5">
                  <label htmlFor="rag-scope" className="text-xs font-medium text-slate-600 whitespace-nowrap">
                    库范围
                  </label>
                  <select
                    id="rag-scope"
                    name="scope"
                    value={scope}
                    onChange={(e) => setScope(e.target.value as 'all' | RagScope)}
                    className="studio-select w-28 text-xs"
                  >
                    <option value="all">全部库</option>
                    <option value="fixed">固定库</option>
                    <option value="private">私有库</option>
                  </select>
                </div>

                <div className="flex items-center gap-1.5">
                  <label htmlFor="rag-board" className="text-xs font-medium text-slate-600 whitespace-nowrap">
                    板卡
                  </label>
                  <input
                    id="rag-board"
                    name="board"
                    list="rag-board-options"
                    value={board}
                    onChange={(e) => setBoard(e.target.value)}
                    placeholder="不限"
                    className="studio-input w-28 text-xs font-mono"
                  />
                  <datalist id="rag-board-options">
                    <option value="ESP32-S3" />
                    <option value="RP2040" />
                  </datalist>
                </div>

                <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-line bg-slate-50 px-2.5 py-1.5 text-xs font-medium text-slate-700 select-none">
                  <input
                    type="checkbox"
                    name="ask_llm"
                    checked={askLlm}
                    onChange={(e) => setAskLlm(e.target.checked)}
                    className="h-3.5 w-3.5 rounded border-slate-300 accent-primary"
                  />
                  <Sparkles className="h-3.5 w-3.5 text-primary" />
                  <span>AI 综合问答</span>
                </label>

                <button type="submit" disabled={loading} className="studio-btn studio-btn-primary">
                  <Search className="h-3.5 w-3.5" />
                  {loading ? '检索中...' : '检索'}
                </button>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              <span className="text-slate-400">快捷检索：</span>
              {SAMPLE_QUERIES.map((sq) => (
                <button
                  key={sq}
                  type="button"
                  onClick={() => {
                    setQuery(sq);
                    void executeSearch(sq);
                  }}
                  className="rounded-full border border-line bg-slate-50 px-2.5 py-0.5 text-[11px] text-slate-600 transition-colors hover:border-blue-300 hover:bg-blue-50 hover:text-blue-700"
                >
                  {sq}
                </button>
              ))}
            </div>
          </form>
        </search>
      </div>

      <ErrorBanner error={error} onDismiss={() => setError(null)} />

      {result && (
        <div className="space-y-4">
          {/* LLM Error graceful warning */}
          {result.llm_error && (
            <div
              role="alert"
              className="flex items-start gap-2.5 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-xs text-amber-950"
            >
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
              <div className="space-y-0.5">
                <div className="font-semibold">大模型问答失败，但下方 FTS5 引用检索已正常返回</div>
                <div className="text-amber-900 break-words">{result.llm_error}</div>
              </div>
            </div>
          )}

          {/* AI Answer Panel */}
          {result.answer && (
            <section className="rounded-lg border border-blue-200 bg-white shadow-sm overflow-hidden">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-blue-100 bg-blue-50/60 px-4 py-2.5">
                <div className="flex items-center gap-2 text-xs font-semibold text-blue-950">
                  <Bot className="h-4 w-4 text-primary" />
                  <span>AI 综合回答（基于命中引用 [1]~[{result.citations.length}]）</span>
                </div>
                {result.llm_call && (
                  <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-slate-600">
                    <span className="rounded border border-blue-200 bg-white px-1.5 py-0.5">
                      {result.llm_call.provider}/{result.llm_call.model}
                    </span>
                    <span>
                      in {result.llm_call.prompt_tokens} / out {result.llm_call.completion_tokens} tok
                    </span>
                    {result.llm_call.usage_estimated && (
                      <span className="rounded bg-amber-100 px-1.5 py-0.5 text-amber-800">估算</span>
                    )}
                    <span className="font-semibold text-emerald-700">
                      {formatUsd(result.llm_call.cost_micro_usd, 6)}
                    </span>
                  </div>
                )}
              </div>
              <div className="whitespace-pre-wrap px-4 py-3.5 text-sm leading-relaxed text-slate-800">
                {renderAnswerWithRefs(result.answer)}
              </div>
            </section>
          )}

          {/* Citations List */}
          <section className="space-y-2.5">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                命中引用片段（{result.citations.length} 条） · 查询：
                <span className="font-mono text-ink normal-case">“{result.query}”</span>
              </h3>
            </div>

            {result.citations.length === 0 ? (
              <div className="rounded-lg border border-dashed border-slate-300 bg-white p-8 text-center text-xs text-slate-500">
                未命中任何可见文档片段。请尝试更换关键词或切换库范围（固定库 / 私有库）。
              </div>
            ) : (
              <div className="grid gap-3">
                {result.citations.map((c: RagCitationDTO) => {
                  const isExpanded = !!expandedIds[c.chunk_id];
                  const hasFullContent = user.role === 'B' && typeof c.content === 'string';
                  return (
                    <article
                      key={c.chunk_id}
                      className="rounded-lg border border-line bg-surface p-4 shadow-sm transition-colors hover:border-slate-300"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2 min-w-0">
                          <span className="inline-flex h-6 min-w-6 items-center justify-center rounded bg-blue-600 px-1.5 font-mono text-xs font-bold text-white">
                            [{c.index}]
                          </span>
                          <h4 className="text-sm font-semibold text-ink break-words">{c.title}</h4>
                          <span
                            className={`inline-flex items-center rounded border px-1.5 py-0.5 text-[11px] font-medium ${
                              c.scope === 'fixed'
                                ? 'border-slate-200 bg-slate-100 text-slate-700'
                                : 'border-blue-200 bg-blue-50 text-blue-700'
                            }`}
                          >
                            {c.scope === 'fixed' ? '固定库' : '私有库'}
                          </span>
                          <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[11px] text-slate-700">
                            r{c.rev} · {c.version_label}
                          </span>
                          {c.board && (
                            <span className="rounded border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 font-mono text-[11px] text-emerald-800">
                              {c.board}
                            </span>
                          )}
                          {c.firmware && (
                            <span className="font-mono text-[11px] text-slate-500">{c.firmware}</span>
                          )}
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <span className="rounded border border-line bg-slate-50 px-2 py-0.5 font-mono text-[11px] text-slate-600">
                            {result?.retrieval_mode?.includes('reranker')
                              ? 'Rerank'
                              : result?.retrieval_mode === 'bge-m3'
                                ? 'BGE-M3'
                                : 'BM25'}{' '}
                            {c.score.toFixed(3)}
                          </span>
                        </div>
                      </div>

                      <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px] text-slate-500">
                        {c.heading && (
                          <span>
                            章节：<span className="font-medium text-slate-700">{c.heading}</span>
                          </span>
                        )}
                        {c.tags.length > 0 && (
                          <span className="inline-flex flex-wrap items-center gap-1">
                            <Tag className="h-3 w-3 text-slate-400" />
                            {c.tags.map((tag) => (
                              <span
                                key={tag}
                                className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-600"
                              >
                                {tag}
                              </span>
                            ))}
                          </span>
                        )}
                        {user.role === 'A' ? (
                          <span className="inline-flex items-center gap-1 rounded border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-800">
                            <Lock className="h-2.5 w-2.5" />
                            受限片段（无完整原文）
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 rounded border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 text-[10px] font-medium text-emerald-800">
                            可展开完整原文
                          </span>
                        )}
                      </div>

                      <div className="mt-2.5 rounded-md border border-line bg-slate-50/70 p-3 text-xs leading-relaxed text-slate-700 whitespace-pre-wrap break-words font-mono">
                        {isExpanded && hasFullContent ? c.content : c.snippet}
                      </div>

                      {hasFullContent && (
                        <div className="mt-2 flex justify-end">
                          <button
                            type="button"
                            onClick={() => toggleExpand(c.chunk_id)}
                            className="inline-flex items-center gap-1 rounded px-2 py-1 text-xs font-medium text-primary hover:bg-blue-50"
                          >
                            {isExpanded ? (
                              <>
                                <ChevronUp className="h-3.5 w-3.5" />
                                收起完整原文
                              </>
                            ) : (
                              <>
                                <ChevronDown className="h-3.5 w-3.5" />
                                展开完整原文
                              </>
                            )}
                          </button>
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
