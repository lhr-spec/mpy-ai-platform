import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  Eye,
  GitCompare,
  Plus,
  Save,
  Send,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  Upload,
} from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import type {
  FlowDetailDTO,
  QuestionnaireDetailDTO,
  QuestionnaireDiffResponse,
  QuestionnaireSchemaDTO,
  QuestionnaireSummaryDTO,
  QuestionItemDTO,
  QuestionOptionObject,
} from '../../types/api';
import { ErrorBanner } from '../ui/ErrorBanner';
import { Modal } from '../ui/Modal';
import { useToast } from '../ui/Toast';

interface QuizTabProps {
  onFlowCreated: (flow: FlowDetailDTO) => void;
}

function optionValue(opt: string | QuestionOptionObject): string {
  return typeof opt === 'string' ? opt : opt.value;
}

function optionLabel(opt: string | QuestionOptionObject): string {
  return typeof opt === 'string' ? opt : opt.label;
}

function evaluateVisibleWhen(
  q: QuestionItemDTO,
  answers: Record<string, unknown>,
): boolean {
  const vw = q.visible_when;
  if (!vw || !vw.key) return true;
  const current = answers[vw.key];
  if (vw.op === 'equals') {
    return String(current ?? '') === String(vw.value);
  }
  if (vw.op === 'not_equals') {
    return String(current ?? '') !== String(vw.value);
  }
  if (vw.op === 'contains') {
    if (Array.isArray(current)) {
      return current.map(String).includes(String(vw.value));
    }
    return String(current ?? '').includes(String(vw.value));
  }
  return true;
}

function buildInitialAnswers(schema: QuestionnaireSchemaDTO): Record<string, unknown> {
  const init: Record<string, unknown> = {};
  for (const q of schema.questions) {
    if (q.default !== undefined) {
      init[q.key] = Array.isArray(q.default) ? [...q.default] : q.default;
    } else if (q.type === 'multi_select') {
      const firstTwo = (q.options || []).slice(0, 1).map(optionValue);
      init[q.key] = firstTwo;
    } else if (q.type === 'single_select') {
      init[q.key] = q.options && q.options.length > 0 ? optionValue(q.options[0]) : '';
    } else if (q.type === 'number') {
      init[q.key] = q.min ?? 0;
    } else {
      init[q.key] = '';
    }
  }
  return init;
}

export function QuizTab({ onFlowCreated }: QuizTabProps) {
  const { pushToast } = useToast();

  const [templates, setTemplates] = useState<QuestionnaireSummaryDTO[]>([]);
  const [selectedId, setSelectedId] = useState<string>('');
  const [selectedRev, setSelectedRev] = useState<number | undefined>(undefined);
  const [detail, setDetail] = useState<QuestionnaireDetailDTO | null>(null);
  const [loadingList, setLoadingList] = useState(false);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [error, setError] = useState<ApiError | string | null>(null);

  const [mode, setMode] = useState<'preview' | 'editor'>('preview');

  // Preview answers
  const [answers, setAnswers] = useState<Record<string, unknown>>({});
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<ApiError | string | null>(null);

  // Visual editor draft
  const [draftSchema, setDraftSchema] = useState<QuestionnaireSchemaDTO | null>(null);
  const [editVersionLabel, setEditVersionLabel] = useState('');
  const [editChangeNote, setEditChangeNote] = useState('');
  const [valResult, setValResult] = useState<{
    valid: boolean;
    errors: Array<{ path: string; message: string }>;
    warnings: string[];
  } | null>(null);
  const [validating, setValidating] = useState(false);
  const [savingEditor, setSavingEditor] = useState(false);
  const [editorError, setEditorError] = useState<ApiError | string | null>(null);

  // Upload modal
  const [uploadOpen, setUploadOpen] = useState(false);
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [uploadAppendToCurrent, setUploadAppendToCurrent] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<ApiError | string | null>(null);

  // Diff modal
  const [diffOpen, setDiffOpen] = useState(false);
  const [diffFrom, setDiffFrom] = useState(1);
  const [diffTo, setDiffTo] = useState(2);
  const [diffData, setDiffData] = useState<QuestionnaireDiffResponse | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<ApiError | string | null>(null);

  const loadTemplates = useCallback(async (preferredId?: string) => {
    setLoadingList(true);
    setError(null);
    try {
      const res = await api.listQuestionnaires();
      setTemplates(res.items);
      const nextId =
        preferredId && res.items.some((t) => t.id === preferredId)
          ? preferredId
          : res.items[0]?.id || '';
      setSelectedId((cur) => (preferredId ? nextId : cur && res.items.some((t) => t.id === cur) ? cur : nextId));
    } catch (err) {
      setError(err instanceof ApiError ? err : '加载问卷模板列表失败');
    } finally {
      setLoadingList(false);
    }
  }, []);

  const loadDetail = useCallback(async (id: string, rev?: number) => {
    if (!id) return;
    setLoadingDetail(true);
    setError(null);
    setSubmitError(null);
    setEditorError(null);
    setValResult(null);
    try {
      const d = await api.getQuestionnaire(id, rev);
      setDetail(d);
      setSelectedRev(d.rev);
      setAnswers(buildInitialAnswers(d.schema));
      setDraftSchema(structuredClone(d.schema));
      setEditVersionLabel('');
      setEditChangeNote('');
    } catch (err) {
      setError(err instanceof ApiError ? err : '加载问卷详情失败');
    } finally {
      setLoadingDetail(false);
    }
  }, []);

  useEffect(() => {
    void loadTemplates();
  }, [loadTemplates]);

  useEffect(() => {
    if (selectedId) {
      void loadDetail(selectedId, undefined);
    }
  }, [selectedId, loadDetail]);

  const handleUploadSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!uploadFile) {
      setUploadError('请选择 JSON 或 YAML 问卷文件');
      return;
    }
    setUploading(true);
    setUploadError(null);
    try {
      const targetId = uploadAppendToCurrent && selectedId ? selectedId : undefined;
      const res = await api.uploadQuestionnaire(uploadFile, targetId);
      pushToast(
        'success',
        `问卷上传成功：${res.title}`,
        `版本 r${res.rev} (${res.version_label})${res.warnings.length ? ` · 含 ${res.warnings.length} 条警告` : ''}`,
      );
      setUploadOpen(false);
      setUploadFile(null);
      await loadTemplates(res.id);
      setSelectedId(res.id);
      await loadDetail(res.id, res.rev);
    } catch (err) {
      // Keeps modal open so 422 {path, message} list is clearly visible
      setUploadError(err instanceof ApiError ? err : '上传问卷失败');
    } finally {
      setUploading(false);
    }
  };

  const handleSubmitAnswers = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!detail) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const res = await api.submitAnswers(detail.id, detail.rev, answers);
      pushToast(
        'success',
        '答卷已提交并生成确定性流程图！',
        `已自动跳转至流程图门禁：${res.flow.title} (v${res.flow.version})`,
      );
      onFlowCreated(res.flow);
    } catch (err) {
      setSubmitError(err instanceof ApiError ? err : '提交问卷失败');
    } finally {
      setSubmitting(false);
    }
  };

  const openDiffModal = () => {
    if (!detail) return;
    const revs = detail.versions.map((v) => v.rev).sort((a, b) => a - b);
    const to = revs[revs.length - 1] ?? 1;
    const from = revs.length > 1 ? revs[revs.length - 2] : to;
    setDiffFrom(from);
    setDiffTo(to);
    setDiffData(null);
    setDiffError(null);
    setDiffOpen(true);
    if (from !== to) {
      void fetchDiff(detail.id, from, to);
    }
  };

  const fetchDiff = async (id: string, f: number, t: number) => {
    setDiffLoading(true);
    setDiffError(null);
    try {
      const res = await api.diffQuestionnaire(id, f, t);
      setDiffData(res);
    } catch (err) {
      setDiffError(err instanceof ApiError ? err : '获取版本 Diff 失败');
    } finally {
      setDiffLoading(false);
    }
  };

  // Visual editor helpers
  const updateQuestion = (idx: number, patch: Partial<QuestionItemDTO>) => {
    setDraftSchema((prev) => {
      if (!prev) return prev;
      const questions = prev.questions.map((q, i) => (i === idx ? { ...q, ...patch } : q));
      return { ...prev, questions };
    });
  };

  const moveQuestion = (idx: number, delta: -1 | 1) => {
    setDraftSchema((prev) => {
      if (!prev) return prev;
      const target = idx + delta;
      if (target < 0 || target >= prev.questions.length) return prev;
      const questions = [...prev.questions];
      const [item] = questions.splice(idx, 1);
      questions.splice(target, 0, item);
      return { ...prev, questions };
    });
  };

  const addQuestion = () => {
    setDraftSchema((prev) => {
      if (!prev) return prev;
      const n = prev.questions.length + 1;
      const next: QuestionItemDTO = {
        id: `q${n}_${Date.now().toString(36).slice(-3)}`,
        key: `custom_field_${n}`,
        label: `新问题 ${n}`,
        type: 'text',
        required: false,
        default: '',
      };
      return { ...prev, questions: [...prev.questions, next] };
    });
  };

  const deleteQuestion = (idx: number) => {
    setDraftSchema((prev) => {
      if (!prev) return prev;
      return { ...prev, questions: prev.questions.filter((_, i) => i !== idx) };
    });
  };

  const handleValidateEditor = async () => {
    if (!draftSchema) return;
    setValidating(true);
    setEditorError(null);
    try {
      const res = await api.validateQuestionnaire(draftSchema);
      setValResult(res);
      if (res.valid) {
        pushToast('success', 'Schema 校验通过', res.warnings.length ? `含 ${res.warnings.length} 条警告` : '无错误无警告');
      } else {
        pushToast('warning', `发现 ${res.errors.length} 项校验错误`, '请查看编辑器上方明细');
      }
    } catch (err) {
      setEditorError(err instanceof ApiError ? err : '调用校验接口失败');
    } finally {
      setValidating(false);
    }
  };

  const handleSaveEditor = async () => {
    if (!detail || !draftSchema) return;
    setSavingEditor(true);
    setEditorError(null);
    try {
      const updated = await api.saveQuestionnaire(detail.id, {
        schema: draftSchema,
        version_label: editVersionLabel.trim() || undefined,
        change_note: editChangeNote.trim() || '可视化编辑器保存新版本',
      });
      pushToast(
        'success',
        `已保存新版本 r${updated.rev} (${updated.version_label})`,
        '旧版本已保留，可在版本下拉中回看',
      );
      await loadTemplates(updated.id);
      setDetail(updated);
      setSelectedRev(updated.rev);
      setAnswers(buildInitialAnswers(updated.schema));
      setDraftSchema(structuredClone(updated.schema));
      setValResult(null);
      setEditVersionLabel('');
      setEditChangeNote('');
    } catch (err) {
      setEditorError(err instanceof ApiError ? err : '保存新版本失败');
    } finally {
      setSavingEditor(false);
    }
  };

  const visibleCount = detail
    ? detail.schema.questions.filter((q) => evaluateVisibleWhen(q, answers)).length
    : 0;

  return (
    <div className="space-y-4">
      {/* Top Toolbar */}
      <div className="rounded-lg border border-line bg-surface p-3.5 shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <div className="flex items-center gap-1.5">
              <label htmlFor="quiz-template-select" className="text-xs font-medium text-slate-600">
                问卷模板
              </label>
              <select
                id="quiz-template-select"
                value={selectedId}
                onChange={(e) => setSelectedId(e.target.value)}
                disabled={loadingList}
                className="studio-select h-8 w-[240px] py-0 text-xs"
              >
                {templates.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.title} (r{t.current_rev} · {t.question_count}题)
                  </option>
                ))}
                {templates.length === 0 && <option value="">暂无模板</option>}
              </select>
            </div>

            {detail && (
              <div className="flex items-center gap-1.5">
                <label htmlFor="quiz-rev-select" className="text-xs font-medium text-slate-600">
                  版本
                </label>
                <select
                  id="quiz-rev-select"
                  value={selectedRev ?? detail.rev}
                  onChange={(e) => void loadDetail(detail.id, Number(e.target.value))}
                  className="studio-select h-8 w-36 py-0 font-mono text-xs"
                >
                  {detail.versions.map((v) => (
                    <option key={v.rev} value={v.rev}>
                      r{v.rev} ({v.version_label})
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={!detail || detail.versions.length < 2}
              onClick={openDiffModal}
              className="studio-btn studio-btn-secondary h-8 text-xs"
            >
              <GitCompare className="h-3.5 w-3.5" />
              版本 Diff
            </button>
            <button
              type="button"
              onClick={() => {
                setUploadError(null);
                setUploadFile(null);
                setUploadAppendToCurrent(false);
                setUploadOpen(true);
              }}
              className="studio-btn studio-btn-primary h-8 text-xs"
            >
              <Upload className="h-3.5 w-3.5" />
              上传 JSON/YAML
            </button>
          </div>
        </div>
      </div>

      <ErrorBanner error={error} onDismiss={() => setError(null)} />

      {/* Warnings Banner */}
      {detail && detail.warnings.length > 0 && (
        <div className="flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 px-4 py-2.5 text-xs text-amber-950">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
          <div>
            <div className="font-semibold">问卷模板警告（已允许入库与渲染，流程图缺失参数将采用默认值）</div>
            <ul className="mt-1 list-disc pl-4 space-y-0.5">
              {detail.warnings.map((w, i) => (
                <li key={i}>{w}</li>
              ))}
            </ul>
          </div>
        </div>
      )}

      {/* Sub-mode Tablist */}
      {detail && (
        <div className="rounded-lg border border-line bg-surface shadow-sm overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-slate-50/70 px-4">
            <div role="tablist" aria-label="问卷中心视图模式" className="studio-tablist">
              <button
                type="button"
                role="tab"
                id="quiz-tab-preview"
                aria-selected={mode === 'preview'}
                onClick={() => setMode('preview')}
                className={`studio-tab inline-flex items-center gap-1.5 px-3 py-2.5 text-xs font-medium ${
                  mode === 'preview' ? 'text-primary' : 'text-slate-600 hover:text-ink'
                }`}
              >
                <Eye className="h-3.5 w-3.5" />
                表单预览与填写
              </button>
              <button
                type="button"
                role="tab"
                id="quiz-tab-editor"
                aria-selected={mode === 'editor'}
                onClick={() => setMode('editor')}
                className={`studio-tab inline-flex items-center gap-1.5 px-3 py-2.5 text-xs font-medium ${
                  mode === 'editor' ? 'text-primary' : 'text-slate-600 hover:text-ink'
                }`}
              >
                <SlidersHorizontal className="h-3.5 w-3.5" />
                可视化编辑器
              </button>
            </div>

            <div className="py-1.5 text-[11px] font-mono text-slate-500">
              {detail.id} · r{detail.rev} ({detail.version_label}) · 可见题 {visibleCount}/
              {detail.schema.questions.length}
            </div>
          </div>

          {loadingDetail ? (
            <div className="py-14 text-center text-xs text-slate-500">正在加载问卷定义...</div>
          ) : mode === 'preview' ? (
            <div role="tabpanel" aria-labelledby="quiz-tab-preview" className="p-5">
              <form onSubmit={handleSubmitAnswers} className="mx-auto max-w-3xl space-y-5">
                <div className="border-b border-line pb-3">
                  <h2 className="text-base font-semibold text-ink">{detail.schema.title}</h2>
                  <p className="mt-0.5 text-xs text-slate-500">
                    动态支持 <code className="font-mono">visible_when</code> 条件显隐；提交后将确定性生成初始流程图并自动跳转。
                  </p>
                </div>

                <ErrorBanner error={submitError} onDismiss={() => setSubmitError(null)} />

                <div className="space-y-4">
                  {detail.schema.questions.map((q) => {
                    const visible = evaluateVisibleWhen(q, answers);
                    if (!visible) return null;

                    const fieldId = `quiz-ans-${q.id}`;
                    const opts = q.options || [];

                    return (
                      <div
                        key={q.id}
                        className="rounded-lg border border-line bg-slate-50/40 p-4 space-y-2"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <label
                            htmlFor={q.type === 'multi_select' || (q.type === 'single_select' && opts.length <= 5) ? undefined : fieldId}
                            className="text-sm font-medium text-ink"
                          >
                            {q.label}
                            {q.required && (
                              <span aria-hidden="true" className="ml-1 text-danger">
                                *
                              </span>
                            )}
                          </label>
                          <div className="flex items-center gap-1.5 font-mono text-[10px] text-slate-500">
                            <span className="rounded bg-white border border-line px-1.5 py-0.5">
                              {q.key}
                            </span>
                            {q.visible_when && (
                              <span className="rounded bg-blue-50 border border-blue-200 px-1.5 py-0.5 text-blue-700">
                                条件: {q.visible_when.key} {q.visible_when.op} {String(q.visible_when.value)}
                              </span>
                            )}
                          </div>
                        </div>

                        {q.type === 'single_select' && opts.length <= 5 && (
                          <fieldset className="space-y-1.5 pt-1">
                            <legend className="sr-only">{q.label}</legend>
                            <div className="grid gap-2 sm:grid-cols-2">
                              {opts.map((opt) => {
                                const val = optionValue(opt);
                                const lbl = optionLabel(opt);
                                const checked = String(answers[q.key] ?? '') === val;
                                const rid = `${fieldId}-${val}`;
                                return (
                                  <label
                                    key={val}
                                    htmlFor={rid}
                                    className={`flex cursor-pointer items-center gap-2 rounded-md border px-3 py-2 text-xs transition-colors ${
                                      checked
                                        ? 'border-blue-400 bg-blue-50/70 text-blue-950 font-medium'
                                        : 'border-line bg-white text-slate-700 hover:border-slate-300'
                                    }`}
                                  >
                                    <input
                                      id={rid}
                                      type="radio"
                                      name={q.key}
                                      value={val}
                                      checked={checked}
                                      onChange={() =>
                                        setAnswers((prev) => ({ ...prev, [q.key]: val }))
                                      }
                                      className="h-3.5 w-3.5 accent-primary"
                                    />
                                    <span className="flex-1">{lbl}</span>
                                    {typeof opt !== 'string' && opt.bus && (
                                      <span className="rounded bg-slate-100 px-1 py-0.5 font-mono text-[10px] text-slate-500 uppercase">
                                        {opt.bus}
                                      </span>
                                    )}
                                  </label>
                                );
                              })}
                            </div>
                          </fieldset>
                        )}

                        {q.type === 'single_select' && opts.length > 5 && (
                          <select
                            id={fieldId}
                            name={q.key}
                            required={q.required}
                            value={String(answers[q.key] ?? '')}
                            onChange={(e) =>
                              setAnswers((prev) => ({ ...prev, [q.key]: e.target.value }))
                            }
                            className="studio-select text-sm"
                          >
                            {opts.map((opt) => (
                              <option key={optionValue(opt)} value={optionValue(opt)}>
                                {optionLabel(opt)}
                              </option>
                            ))}
                          </select>
                        )}

                        {q.type === 'multi_select' && (
                          <fieldset className="space-y-1.5 pt-1">
                            <legend className="sr-only">{q.label}</legend>
                            <div className="grid gap-2 sm:grid-cols-2">
                              {opts.map((opt) => {
                                const val = optionValue(opt);
                                const lbl = optionLabel(opt);
                                const cur = Array.isArray(answers[q.key])
                                  ? (answers[q.key] as string[]).map(String)
                                  : [];
                                const checked = cur.includes(val);
                                const cid = `${fieldId}-${val}`;
                                return (
                                  <label
                                    key={val}
                                    htmlFor={cid}
                                    className={`flex cursor-pointer items-center gap-2 rounded-md border px-3 py-2 text-xs transition-colors ${
                                      checked
                                        ? 'border-blue-400 bg-blue-50/70 text-blue-950 font-medium'
                                        : 'border-line bg-white text-slate-700 hover:border-slate-300'
                                    }`}
                                  >
                                    <input
                                      id={cid}
                                      type="checkbox"
                                      name={q.key}
                                      value={val}
                                      checked={checked}
                                      onChange={(e) => {
                                        const next = e.target.checked
                                          ? [...cur, val]
                                          : cur.filter((x) => x !== val);
                                        setAnswers((prev) => ({ ...prev, [q.key]: next }));
                                      }}
                                      className="h-3.5 w-3.5 rounded accent-primary"
                                    />
                                    <span className="flex-1">{lbl}</span>
                                    {typeof opt !== 'string' && (opt.kind || opt.bus) && (
                                      <span className="rounded bg-slate-100 px-1 py-0.5 font-mono text-[10px] text-slate-500">
                                        {[opt.kind, opt.bus].filter(Boolean).join('/')}
                                      </span>
                                    )}
                                  </label>
                                );
                              })}
                            </div>
                          </fieldset>
                        )}

                        {q.type === 'text' && (
                          <input
                            id={fieldId}
                            name={q.key}
                            type="text"
                            required={q.required}
                            value={String(answers[q.key] ?? '')}
                            onChange={(e) =>
                              setAnswers((prev) => ({ ...prev, [q.key]: e.target.value }))
                            }
                            placeholder={q.default !== undefined ? `默认：${String(q.default)}` : ''}
                            className="studio-input text-sm"
                          />
                        )}

                        {q.type === 'number' && (
                          <div className="space-y-1">
                            <input
                              id={fieldId}
                              name={q.key}
                              type="number"
                              required={q.required}
                              min={q.min}
                              max={q.max}
                              value={answers[q.key] === undefined || answers[q.key] === '' ? '' : Number(answers[q.key])}
                              onChange={(e) =>
                                setAnswers((prev) => ({
                                  ...prev,
                                  [q.key]: e.target.value === '' ? '' : Number(e.target.value),
                                }))
                              }
                              className="studio-input font-mono text-sm max-w-[240px]"
                            />
                            {(q.min !== undefined || q.max !== undefined) && (
                              <p className="text-[11px] font-mono text-slate-500">
                                允许范围：{q.min ?? '-∞'} ~ {q.max ?? '+∞'}
                              </p>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>

                <div className="flex items-center justify-end gap-2 border-t border-line pt-4">
                  <button
                    type="button"
                    onClick={() => setAnswers(buildInitialAnswers(detail.schema))}
                    className="studio-btn studio-btn-secondary"
                  >
                    重置为默认值
                  </button>
                  <button type="submit" disabled={submitting} className="studio-btn studio-btn-primary">
                    <Send className="h-3.5 w-3.5" />
                    {submitting ? '生成流程图中...' : '提交答卷并生成流程图'}
                  </button>
                </div>
              </form>
            </div>
          ) : (
            <div role="tabpanel" aria-labelledby="quiz-tab-editor" className="p-5 space-y-4">
              {draftSchema && (
                <>
                  <div className="grid gap-3 rounded-lg border border-line bg-slate-50/70 p-3.5 md:grid-cols-4">
                    <div className="space-y-1 md:col-span-2">
                      <label htmlFor="ed-title" className="block text-xs font-medium text-slate-700">
                        模板标题
                      </label>
                      <input
                        id="ed-title"
                        type="text"
                        value={draftSchema.title}
                        onChange={(e) =>
                          setDraftSchema((prev) => (prev ? { ...prev, title: e.target.value } : prev))
                        }
                        className="studio-input text-xs"
                      />
                    </div>
                    <div className="space-y-1">
                      <label htmlFor="ed-ver" className="block text-xs font-medium text-slate-700">
                        新版本标签
                      </label>
                      <input
                        id="ed-ver"
                        type="text"
                        value={editVersionLabel}
                        onChange={(e) => setEditVersionLabel(e.target.value)}
                        placeholder={`如 v${detail.current_rev + 1}`}
                        className="studio-input font-mono text-xs"
                      />
                    </div>
                    <div className="space-y-1">
                      <label htmlFor="ed-note" className="block text-xs font-medium text-slate-700">
                        变更备注
                      </label>
                      <input
                        id="ed-note"
                        type="text"
                        value={editChangeNote}
                        onChange={(e) => setEditChangeNote(e.target.value)}
                        placeholder="新增/修改问题"
                        className="studio-input text-xs"
                      />
                    </div>
                  </div>

                  <ErrorBanner error={editorError} onDismiss={() => setEditorError(null)} />

                  {valResult && (
                    <div
                      className={`rounded-md border px-3.5 py-2.5 text-xs ${
                        valResult.valid
                          ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
                          : 'border-rose-300 bg-rose-50 text-rose-950'
                      }`}
                    >
                      <div className="flex items-center gap-1.5 font-semibold">
                        {valResult.valid ? (
                          <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                        ) : (
                          <AlertTriangle className="h-4 w-4 text-rose-600" />
                        )}
                        <span>
                          {valResult.valid
                            ? '校验通过（可保存为新版本）'
                            : `校验未通过（${valResult.errors.length} 项错误）`}
                        </span>
                      </div>
                      {valResult.errors.length > 0 && (
                        <ul className="mt-1.5 list-disc pl-5 space-y-0.5">
                          {valResult.errors.map((er, i) => (
                            <li key={i}>
                              <code className="mr-1 rounded bg-white/80 px-1 py-0.5 font-mono text-[11px]">
                                {er.path}
                              </code>
                              {er.message}
                            </li>
                          ))}
                        </ul>
                      )}
                      {valResult.warnings.length > 0 && (
                        <ul className="mt-1.5 list-disc pl-5 space-y-0.5 text-amber-800">
                          {valResult.warnings.map((w, i) => (
                            <li key={i}>[警告] {w}</li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}

                  <div className="space-y-3">
                    {draftSchema.questions.map((q, idx) => (
                      <div
                        key={`${q.id}-${idx}`}
                        className="rounded-lg border border-line bg-white p-3.5 space-y-3"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-2">
                          <span className="font-mono text-xs font-semibold text-slate-500">
                            #{idx + 1} · {q.id}
                          </span>
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              disabled={idx === 0}
                              onClick={() => moveQuestion(idx, -1)}
                              className="studio-btn studio-btn-secondary h-7 px-2 text-[11px]"
                              title="上移"
                            >
                              <ArrowUp className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              disabled={idx === draftSchema.questions.length - 1}
                              onClick={() => moveQuestion(idx, 1)}
                              className="studio-btn studio-btn-secondary h-7 px-2 text-[11px]"
                              title="下移"
                            >
                              <ArrowDown className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => deleteQuestion(idx)}
                              className="studio-btn studio-btn-danger h-7 px-2 text-[11px]"
                              title="删除题目"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </div>

                        <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-6">
                          <div className="space-y-1">
                            <label className="block text-[11px] font-medium text-slate-600">ID</label>
                            <input
                              type="text"
                              value={q.id}
                              onChange={(e) => updateQuestion(idx, { id: e.target.value })}
                              className="studio-input font-mono text-xs py-1"
                            />
                          </div>
                          <div className="space-y-1">
                            <label className="block text-[11px] font-medium text-slate-600">Key</label>
                            <input
                              type="text"
                              value={q.key}
                              onChange={(e) => updateQuestion(idx, { key: e.target.value })}
                              className="studio-input font-mono text-xs py-1"
                            />
                          </div>
                          <div className="space-y-1 sm:col-span-2">
                            <label className="block text-[11px] font-medium text-slate-600">题干 Label</label>
                            <input
                              type="text"
                              value={q.label}
                              onChange={(e) => updateQuestion(idx, { label: e.target.value })}
                              className="studio-input text-xs py-1"
                            />
                          </div>
                          <div className="space-y-1">
                            <label className="block text-[11px] font-medium text-slate-600">题型</label>
                            <select
                              value={q.type}
                              onChange={(e) => {
                                const nextType = e.target.value as QuestionItemDTO['type'];
                                const needsOpts = nextType === 'single_select' || nextType === 'multi_select';
                                updateQuestion(idx, {
                                  type: nextType,
                                  options: needsOpts && (!q.options || q.options.length === 0)
                                    ? ['选项A', '选项B']
                                    : q.options,
                                });
                              }}
                              className="studio-select text-xs py-1"
                            >
                              <option value="single_select">single_select (单选)</option>
                              <option value="multi_select">multi_select (多选)</option>
                              <option value="text">text (文本)</option>
                              <option value="number">number (数值)</option>
                            </select>
                          </div>
                          <div className="flex items-end pb-1">
                            <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-slate-700">
                              <input
                                type="checkbox"
                                checked={q.required}
                                onChange={(e) => updateQuestion(idx, { required: e.target.checked })}
                                className="h-3.5 w-3.5 rounded accent-primary"
                              />
                              必填
                            </label>
                          </div>
                        </div>

                        <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
                          <div className="space-y-1">
                            <label className="block text-[11px] font-medium text-slate-600">
                              默认值 (default)
                            </label>
                            <input
                              type="text"
                              value={
                                Array.isArray(q.default)
                                  ? q.default.join(',')
                                  : q.default !== undefined
                                    ? String(q.default)
                                    : ''
                              }
                              onChange={(e) => {
                                const v = e.target.value;
                                if (q.type === 'number') {
                                  updateQuestion(idx, { default: v === '' ? undefined : Number(v) });
                                } else if (q.type === 'multi_select') {
                                  updateQuestion(idx, {
                                    default: v
                                      ? v.split(',').map((s) => s.trim()).filter(Boolean)
                                      : [],
                                  });
                                } else {
                                  updateQuestion(idx, { default: v || undefined });
                                }
                              }}
                              className="studio-input font-mono text-xs py-1"
                            />
                          </div>

                          {q.type === 'number' && (
                            <>
                              <div className="space-y-1">
                                <label className="block text-[11px] font-medium text-slate-600">
                                  最小值 (min)
                                </label>
                                <input
                                  type="number"
                                  value={q.min ?? ''}
                                  onChange={(e) =>
                                    updateQuestion(idx, {
                                      min: e.target.value === '' ? undefined : Number(e.target.value),
                                    })
                                  }
                                  className="studio-input font-mono text-xs py-1"
                                />
                              </div>
                              <div className="space-y-1">
                                <label className="block text-[11px] font-medium text-slate-600">
                                  最大值 (max)
                                </label>
                                <input
                                  type="number"
                                  value={q.max ?? ''}
                                  onChange={(e) =>
                                    updateQuestion(idx, {
                                      max: e.target.value === '' ? undefined : Number(e.target.value),
                                    })
                                  }
                                  className="studio-input font-mono text-xs py-1"
                                />
                              </div>
                            </>
                          )}

                          <div className="space-y-1 lg:col-span-2">
                            <label className="block text-[11px] font-medium text-slate-600">
                              条件显示 visible_when (key / op / value，留空忽略)
                            </label>
                            <div className="grid grid-cols-3 gap-1.5">
                              <input
                                type="text"
                                placeholder="key"
                                value={q.visible_when?.key ?? ''}
                                onChange={(e) => {
                                  const key = e.target.value;
                                  updateQuestion(idx, {
                                    visible_when: key
                                      ? {
                                          key,
                                          op: q.visible_when?.op ?? 'equals',
                                          value: q.visible_when?.value ?? '',
                                        }
                                      : null,
                                  });
                                }}
                                className="studio-input font-mono text-[11px] py-1"
                              />
                              <select
                                value={q.visible_when?.op ?? 'equals'}
                                onChange={(e) => {
                                  if (!q.visible_when) return;
                                  updateQuestion(idx, {
                                    visible_when: {
                                      ...q.visible_when,
                                      op: e.target.value as 'equals' | 'not_equals' | 'contains',
                                    },
                                  });
                                }}
                                className="studio-select text-[11px] py-1"
                              >
                                <option value="equals">equals</option>
                                <option value="not_equals">not_equals</option>
                                <option value="contains">contains</option>
                              </select>
                              <input
                                type="text"
                                placeholder="value"
                                value={q.visible_when?.value !== undefined ? String(q.visible_when.value) : ''}
                                onChange={(e) => {
                                  if (!q.visible_when) return;
                                  updateQuestion(idx, {
                                    visible_when: { ...q.visible_when, value: e.target.value },
                                  });
                                }}
                                className="studio-input font-mono text-[11px] py-1"
                              />
                            </div>
                          </div>
                        </div>

                        {(q.type === 'single_select' || q.type === 'multi_select') && (
                          <div className="space-y-1.5 rounded-md bg-slate-50 p-2.5">
                            <div className="flex items-center justify-between">
                              <span className="text-[11px] font-medium text-slate-600">
                                选项列表 ({(q.options || []).length})
                              </span>
                              <button
                                type="button"
                                onClick={() =>
                                  updateQuestion(idx, {
                                    options: [
                                      ...(q.options || []),
                                      `opt_${(q.options || []).length + 1}`,
                                    ],
                                  })
                                }
                                className="text-[11px] font-medium text-primary hover:underline"
                              >
                                + 添加选项
                              </button>
                            </div>
                            <div className="space-y-1.5">
                              {(q.options || []).map((opt, oIdx) => {
                                const isObj = typeof opt !== 'string';
                                return (
                                  <div key={oIdx} className="flex flex-wrap items-center gap-1.5">
                                    <input
                                      type="text"
                                      aria-label={`选项 ${oIdx + 1} 值`}
                                      value={optionValue(opt)}
                                      onChange={(e) => {
                                        const next = [...(q.options || [])];
                                        next[oIdx] = isObj
                                          ? { ...opt, value: e.target.value }
                                          : e.target.value;
                                        updateQuestion(idx, { options: next });
                                      }}
                                      placeholder="value"
                                      className="studio-input w-32 py-1 font-mono text-[11px]"
                                    />
                                    {isObj && (
                                      <>
                                        <input
                                          type="text"
                                          aria-label={`选项 ${oIdx + 1} 标签`}
                                          value={opt.label}
                                          onChange={(e) => {
                                            const next = [...(q.options || [])];
                                            next[oIdx] = { ...opt, label: e.target.value };
                                            updateQuestion(idx, { options: next });
                                          }}
                                          placeholder="显示标签"
                                          className="studio-input w-40 py-1 text-[11px]"
                                        />
                                        <select
                                          value={opt.kind || ''}
                                          onChange={(e) => {
                                            const next = [...(q.options || [])];
                                            next[oIdx] = {
                                              ...opt,
                                              kind: (e.target.value || undefined) as QuestionOptionObject['kind'],
                                            };
                                            updateQuestion(idx, { options: next });
                                          }}
                                          className="studio-select w-24 py-1 text-[11px]"
                                        >
                                          <option value="">kind:-</option>
                                          <option value="sensor">sensor</option>
                                          <option value="actuator">actuator</option>
                                        </select>
                                        <select
                                          value={opt.bus || ''}
                                          onChange={(e) => {
                                            const next = [...(q.options || [])];
                                            next[oIdx] = {
                                              ...opt,
                                              bus: (e.target.value || undefined) as QuestionOptionObject['bus'],
                                            };
                                            updateQuestion(idx, { options: next });
                                          }}
                                          className="studio-select w-20 py-1 text-[11px]"
                                        >
                                          <option value="">bus:-</option>
                                          <option value="gpio">gpio</option>
                                          <option value="i2c">i2c</option>
                                          <option value="pwm">pwm</option>
                                          <option value="adc">adc</option>
                                        </select>
                                      </>
                                    )}
                                    <button
                                      type="button"
                                      onClick={() => {
                                        const next = (q.options || []).filter((_, j) => j !== oIdx);
                                        updateQuestion(idx, { options: next });
                                      }}
                                      className="rounded p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                                      title="删除选项"
                                    >
                                      <Trash2 className="h-3.5 w-3.5" />
                                    </button>
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-4">
                    <button
                      type="button"
                      onClick={addQuestion}
                      className="studio-btn studio-btn-secondary"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      新增问题
                    </button>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={validating}
                        onClick={() => void handleValidateEditor()}
                        className="studio-btn studio-btn-secondary"
                      >
                        <ShieldCheck className="h-3.5 w-3.5" />
                        {validating ? '校验中...' : '实时校验 Schema'}
                      </button>
                      <button
                        type="button"
                        disabled={savingEditor}
                        onClick={() => void handleSaveEditor()}
                        className="studio-btn studio-btn-primary"
                      >
                        <Save className="h-3.5 w-3.5" />
                        {savingEditor ? '保存中...' : `保存为新版本 (r${detail.current_rev + 1})`}
                      </button>
                    </div>
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      )}

      {/* Upload JSON/YAML Modal */}
      <Modal
        open={uploadOpen}
        onClose={() => setUploadOpen(false)}
        title="上传问卷模板（JSON / YAML）"
        subtitle="后端执行严格结构校验：错误将返回 HTTP 422 并逐条列出 {path, message}。"
        size="md"
        footer={
          <>
            <button
              type="button"
              onClick={() => setUploadOpen(false)}
              className="studio-btn studio-btn-secondary"
            >
              取消
            </button>
            <button
              type="submit"
              form="quiz-upload-form"
              disabled={uploading}
              className="studio-btn studio-btn-primary"
            >
              <Upload className="h-3.5 w-3.5" />
              {uploading ? '校验并上传...' : '上传模板'}
            </button>
          </>
        }
      >
        <form id="quiz-upload-form" onSubmit={handleUploadSubmit} className="space-y-3">
          <ErrorBanner error={uploadError} onDismiss={() => setUploadError(null)} />
          <div className="space-y-1">
            <label htmlFor="quiz-file-input" className="block text-xs font-medium text-slate-700">
              选择文件（.json / .yaml / .yml）
            </label>
            <input
              id="quiz-file-input"
              type="file"
              accept=".json,.yaml,.yml"
              onChange={(e) => setUploadFile(e.target.files?.[0] ?? null)}
              className="studio-input py-1.5 text-xs"
            />
          </div>
          {selectedId && (
            <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-slate-700">
              <input
                type="checkbox"
                checked={uploadAppendToCurrent}
                onChange={(e) => setUploadAppendToCurrent(e.target.checked)}
                className="h-3.5 w-3.5 rounded accent-primary"
              />
              <span>
                作为当前模板 <code className="font-mono">{selectedId}</code> 的新版本追加
              </span>
            </label>
          )}
        </form>
      </Modal>

      {/* Version Diff Modal */}
      <Modal
        open={diffOpen}
        onClose={() => setDiffOpen(false)}
        title={`问卷版本 Diff · ${detail?.title ?? ''}`}
        size="lg"
        footer={
          <button
            type="button"
            onClick={() => setDiffOpen(false)}
            className="studio-btn studio-btn-secondary"
          >
            关闭
          </button>
        }
      >
        <div className="space-y-4">
          {detail && (
            <div className="flex flex-wrap items-center gap-2">
              <select
                aria-label="起始版本"
                value={diffFrom}
                onChange={(e) => setDiffFrom(Number(e.target.value))}
                className="studio-select w-36 text-xs font-mono"
              >
                {detail.versions.map((v) => (
                  <option key={v.rev} value={v.rev}>
                    r{v.rev} ({v.version_label})
                  </option>
                ))}
              </select>
              <span className="text-xs text-slate-500">→</span>
              <select
                aria-label="目标版本"
                value={diffTo}
                onChange={(e) => setDiffTo(Number(e.target.value))}
                className="studio-select w-36 text-xs font-mono"
              >
                {detail.versions.map((v) => (
                  <option key={v.rev} value={v.rev}>
                    r{v.rev} ({v.version_label})
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={diffLoading}
                onClick={() => void fetchDiff(detail.id, diffFrom, diffTo)}
                className="studio-btn studio-btn-primary text-xs"
              >
                {diffLoading ? '对比中...' : '执行对比'}
              </button>
            </div>
          )}

          <ErrorBanner error={diffError} onDismiss={() => setDiffError(null)} />

          {diffData && (
            <div className="space-y-3 text-xs">
              <div className="grid gap-3 sm:grid-cols-3">
                <div className="rounded-md border border-emerald-200 bg-emerald-50 p-3">
                  <div className="font-semibold text-emerald-800">新增问题 ({diffData.added.length})</div>
                  {diffData.added.length === 0 ? (
                    <div className="mt-1 text-emerald-700/70">无</div>
                  ) : (
                    <ul className="mt-1 space-y-1 font-mono text-[11px] text-emerald-900">
                      {diffData.added.map((q) => (
                        <li key={q.key}>+ {q.key} ({q.label})</li>
                      ))}
                    </ul>
                  )}
                </div>
                <div className="rounded-md border border-rose-200 bg-rose-50 p-3">
                  <div className="font-semibold text-rose-800">删除问题 ({diffData.removed.length})</div>
                  {diffData.removed.length === 0 ? (
                    <div className="mt-1 text-rose-700/70">无</div>
                  ) : (
                    <ul className="mt-1 space-y-1 font-mono text-[11px] text-rose-900">
                      {diffData.removed.map((q) => (
                        <li key={q.key}>- {q.key} ({q.label})</li>
                      ))}
                    </ul>
                  )}
                </div>
                <div className="rounded-md border border-amber-200 bg-amber-50 p-3">
                  <div className="font-semibold text-amber-800">变更问题 ({diffData.modified.length})</div>
                  {diffData.modified.length === 0 ? (
                    <div className="mt-1 text-amber-700/70">无</div>
                  ) : (
                    <ul className="mt-1 space-y-1.5 text-[11px] text-amber-950">
                      {diffData.modified.map((m) => (
                        <li key={m.key}>
                          <div className="font-mono font-semibold">{m.key}</div>
                          {m.changes.map((c, i) => (
                            <div key={i} className="text-amber-900">• {c}</div>
                          ))}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      </Modal>
    </div>
  );
}
