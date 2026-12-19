import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  Copy,
  Download,
  FileText,
  History,
  Lock,
  Pencil,
  RefreshCw,
  RotateCcw,
  Tag,
  Upload,
} from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import { copyToClipboard, formatBytes, formatTime, shortHash } from '../../lib/format';
import type {
  RagDocDetailDTO,
  RagDocSummaryDTO,
  RagScope,
  RagVersionDTO,
  UserDTO,
} from '../../types/api';
import { ErrorBanner } from '../ui/ErrorBanner';
import { Modal } from '../ui/Modal';
import { useToast } from '../ui/Toast';

interface KnowledgeTabProps {
  user: UserDTO;
}

const CHANGE_TYPE_LABELS: Record<RagVersionDTO['change_type'], string> = {
  create: '首次创建',
  upload_version: '上传新版本',
  patch_content: '修改正文',
  patch_meta: '修改元数据',
  rollback: '版本回滚',
};

export function KnowledgeTab({ user }: KnowledgeTabProps) {
  const { pushToast, pushError } = useToast();
  const isB = user.role === 'B';

  const [docs, setDocs] = useState<RagDocSummaryDTO[]>([]);
  const [loading, setLoading] = useState(false);
  const [filterScope, setFilterScope] = useState<'all' | RagScope>('all');
  const [filterBoard, setFilterBoard] = useState('');
  const [filterText, setFilterText] = useState('');
  const [listError, setListError] = useState<ApiError | string | null>(null);

  // Upload form
  const [upScope, setUpScope] = useState<RagScope>('fixed');
  const [upFile, setUpFile] = useState<File | null>(null);
  const [upTitle, setUpTitle] = useState('');
  const [upVersion, setUpVersion] = useState('');
  const [upBoard, setUpBoard] = useState('');
  const [upFirmware, setUpFirmware] = useState('');
  const [upTags, setUpTags] = useState('');
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<ApiError | string | null>(null);
  const [uploadWarnings, setUploadWarnings] = useState<string[]>([]);
  const [fileInputKey, setFileInputKey] = useState(0);

  // Export zip (B only)
  const [exportScope, setExportScope] = useState<'private' | 'fixed' | 'all'>('private');
  const [exporting, setExporting] = useState(false);

  // Modals
  const [versionTarget, setVersionTarget] = useState<RagDocSummaryDTO | null>(null);
  const [nvFile, setNvFile] = useState<File | null>(null);
  const [nvLabel, setNvLabel] = useState('');
  const [nvNote, setNvNote] = useState('');
  const [nvSubmitting, setNvSubmitting] = useState(false);
  const [nvError, setNvError] = useState<ApiError | string | null>(null);

  const [historyTarget, setHistoryTarget] = useState<RagDocSummaryDTO | null>(null);
  const [historyItems, setHistoryItems] = useState<RagVersionDTO[]>([]);
  const [historyCurrentRev, setHistoryCurrentRev] = useState(1);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<ApiError | string | null>(null);
  const [rollingBackRev, setRollingBackRev] = useState<number | null>(null);

  const [editTarget, setEditTarget] = useState<RagDocDetailDTO | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editContent, setEditContent] = useState('');
  const [editTags, setEditTags] = useState('');
  const [editBoard, setEditBoard] = useState('');
  const [editFirmware, setEditFirmware] = useState('');
  const [editVersion, setEditVersion] = useState('');
  const [editNote, setEditNote] = useState('');
  const [editSaving, setEditSaving] = useState(false);
  const [editError, setEditError] = useState<ApiError | string | null>(null);

  const [previewDoc, setPreviewDoc] = useState<RagDocDetailDTO | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);

  const loadDocs = useCallback(async () => {
    setLoading(true);
    setListError(null);
    try {
      const res = await api.listRagDocs(filterScope, filterBoard);
      setDocs(res.items);
    } catch (err) {
      setListError(err instanceof ApiError ? err : '加载文档列表失败');
    } finally {
      setLoading(false);
    }
  }, [filterScope, filterBoard]);

  useEffect(() => {
    void loadDocs();
  }, [loadDocs]);

  const handleUpload = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!upFile) {
      setUploadError('请先选择需要上传的文件（.md / .txt / .json，≤ 2 MB）');
      return;
    }
    setUploading(true);
    setUploadError(null);
    setUploadWarnings([]);
    try {
      const fd = new FormData();
      fd.append('file', upFile);
      fd.append('scope', upScope);
      if (upTitle.trim()) fd.append('title', upTitle.trim());
      if (upVersion.trim()) fd.append('version_label', upVersion.trim());
      if (upBoard.trim()) fd.append('board', upBoard.trim());
      if (upFirmware.trim()) fd.append('firmware', upFirmware.trim());
      if (isB && upTags.trim()) {
        fd.append('tags', upTags.trim());
      }
      const res = await api.uploadRag(fd);
      setUploadWarnings(res.warnings || []);
      pushToast(
        'success',
        res.action === 'new_version'
          ? `已归并生成新版本：${res.doc.title} r${res.doc.current_rev}`
          : `文档上传成功：${res.doc.title}`,
        `版本 ${res.doc.version_label} · 可立即在检索问答中命中`,
      );
      setUpFile(null);
      setUpTitle('');
      setUpVersion('');
      setUpNoteReset();
      setFileInputKey((k) => k + 1);
      await loadDocs();
    } catch (err) {
      setUploadError(err instanceof ApiError ? err : '上传失败');
    } finally {
      setUploading(false);
    }
  };

  const setUpNoteReset = () => {
    if (isB) setUpTags('');
  };

  const openHistory = async (doc: RagDocSummaryDTO) => {
    setHistoryTarget(doc);
    setHistoryItems([]);
    setHistoryError(null);
    setHistoryLoading(true);
    try {
      const res = await api.getRagVersions(doc.id);
      setHistoryItems(res.items);
      setHistoryCurrentRev(res.current_rev);
    } catch (err) {
      setHistoryError(err instanceof ApiError ? err : '读取版本历史失败');
    } finally {
      setHistoryLoading(false);
    }
  };

  const handleRollback = async (toRev: number) => {
    if (!historyTarget) return;
    setRollingBackRev(toRev);
    setHistoryError(null);
    try {
      const updated = await api.rollbackRagDoc(
        historyTarget.id,
        toRev,
        `从历史版本 r${toRev} 回滚`,
      );
      pushToast(
        'success',
        `已回滚并创建新版本 r${updated.current_rev}`,
        `版本标签：${updated.version_label}（历史版本全部保留）`,
      );
      await openHistory(historyTarget);
      await loadDocs();
    } catch (err) {
      setHistoryError(err instanceof ApiError ? err : '回滚失败');
    } finally {
      setRollingBackRev(null);
    }
  };

  const openNewVersionModal = (doc: RagDocSummaryDTO) => {
    setVersionTarget(doc);
    setNvFile(null);
    setNvLabel('');
    setNvNote('');
    setNvError(null);
  };

  const handleUploadNewVersion = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!versionTarget || !nvFile) {
      setNvError('请选择新版本文件');
      return;
    }
    setNvSubmitting(true);
    setNvError(null);
    try {
      const fd = new FormData();
      fd.append('file', nvFile);
      if (nvLabel.trim()) fd.append('version_label', nvLabel.trim());
      if (nvNote.trim()) fd.append('change_note', nvNote.trim());
      fd.append('base_rev', String(versionTarget.current_rev));
      const res = await api.uploadRagVersion(versionTarget.id, fd);
      pushToast(
        'success',
        `新版本上传成功：r${res.doc.current_rev} (${res.doc.version_label})`,
        res.warnings.length > 0 ? res.warnings.join('；') : '旧版本只读保留',
      );
      setVersionTarget(null);
      await loadDocs();
    } catch (err) {
      setNvError(err instanceof ApiError ? err : '上传新版本失败');
    } finally {
      setNvSubmitting(false);
    }
  };

  const openEditModal = async (doc: RagDocSummaryDTO) => {
    setEditError(null);
    try {
      const detail = await api.getRagDoc(doc.id);
      setEditTarget(detail);
      setEditTitle(detail.title);
      setEditContent(detail.content ?? '');
      setEditTags(detail.tags.join(', '));
      setEditBoard(detail.board);
      setEditFirmware(detail.firmware);
      setEditVersion('');
      setEditNote('');
    } catch (err) {
      pushError(err, '读取文档详情失败');
    }
  };

  const handlePatchSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editTarget) return;
    setEditSaving(true);
    setEditError(null);
    try {
      const tags = editTags
        .split(/[,，]/)
        .map((s) => s.trim())
        .filter(Boolean);
      const updated = await api.patchRagDoc(editTarget.id, {
        title: editTitle.trim(),
        content: editContent,
        tags,
        board: editBoard.trim(),
        firmware: editFirmware.trim(),
        version_label: editVersion.trim() || undefined,
        change_note: editNote.trim() || undefined,
        base_rev: editTarget.current_rev,
      });
      pushToast(
        'success',
        `已生成新版本 r${updated.current_rev} (${updated.version_label})`,
        '旧版本已只读归档',
      );
      setEditTarget(null);
      await loadDocs();
    } catch (err) {
      setEditError(err instanceof ApiError ? err : '修改文档失败');
    } finally {
      setEditSaving(false);
    }
  };

  const openPreview = async (doc: RagDocSummaryDTO) => {
    setPreviewLoading(true);
    setPreviewDoc(null);
    try {
      const detail = await api.getRagDoc(doc.id);
      setPreviewDoc(detail);
    } catch (err) {
      pushError(err, '查看文档失败');
    } finally {
      setPreviewLoading(false);
    }
  };

  const handleDownload = async (doc: RagDocSummaryDTO, rev?: number) => {
    try {
      const info = await api.downloadRagDoc(doc.id, doc.orig_filename || `${doc.title}.md`, rev);
      pushToast('success', '下载完成', `${info.filename} (${formatBytes(info.size)})`);
    } catch (err) {
      pushError(err, '下载文档被拒绝或失败');
    }
  };

  const handleExportZip = async () => {
    setExporting(true);
    try {
      const info = await api.exportRagZip(exportScope);
      pushToast('success', '导出知识库 zip 完成', `${info.filename} (${formatBytes(info.size)})`);
    } catch (err) {
      pushError(err, '导出 zip 失败');
    } finally {
      setExporting(false);
    }
  };

  const filteredDocs = docs.filter((d) => {
    if (!filterText.trim()) return true;
    const kw = filterText.trim().toLowerCase();
    return (
      d.title.toLowerCase().includes(kw) ||
      d.orig_filename.toLowerCase().includes(kw) ||
      d.board.toLowerCase().includes(kw) ||
      d.owner_username.toLowerCase().includes(kw) ||
      d.tags.some((t) => t.toLowerCase().includes(kw))
    );
  });

  return (
    <div className="space-y-4">
      {/* Header + Export ZIP (B only) */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-ink">知识库管理（SHA-256 去重与不可变版本）</h2>
          <p className="text-xs text-slate-500">
            上传新版本 ≠ 修改：旧版本行与磁盘文件永久只读。重复内容（含 CRLF 差异）后端一律返回 HTTP 409。
          </p>
        </div>
        {isB && (
          <div className="flex items-center gap-2 rounded-lg border border-line bg-surface p-1.5 shadow-sm">
            <label htmlFor="export-scope" className="pl-1.5 text-xs text-slate-600">
              导出范围
            </label>
            <select
              id="export-scope"
              name="export_scope"
              value={exportScope}
              onChange={(e) => setExportScope(e.target.value as 'private' | 'fixed' | 'all')}
              className="studio-select h-8 w-24 py-0 text-xs"
            >
              <option value="private">私有库</option>
              <option value="fixed">固定库</option>
              <option value="all">全部</option>
            </select>
            <button
              type="button"
              onClick={handleExportZip}
              disabled={exporting}
              className="studio-btn studio-btn-emerald h-8"
            >
              <Archive className="h-3.5 w-3.5" />
              {exporting ? '打包中...' : '导出 zip'}
            </button>
          </div>
        )}
      </div>

      {/* Upload Card */}
      <section className="rounded-lg border border-line bg-surface p-4 shadow-sm">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Upload className="h-4 w-4 text-primary" />
            <h3 className="text-sm font-semibold text-ink">上传知识文档（.md / .txt / .json，≤ 2 MB）</h3>
          </div>
          {!user.can_upload && !isB && (
            <span className="rounded border border-rose-200 bg-rose-50 px-2 py-0.5 text-xs font-medium text-rose-700">
              当前账号上传权限已关闭（提交将演示 HTTP 403）
            </span>
          )}
        </div>

        <form onSubmit={handleUpload} className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div className="space-y-1">
              <label htmlFor="up-scope" className="block text-xs font-medium text-slate-700">
                目标库作用域
              </label>
              <select
                id="up-scope"
                name="scope"
                value={upScope}
                onChange={(e) => setUpScope(e.target.value as RagScope)}
                className="studio-select text-xs"
              >
                <option value="fixed">fixed（固定板卡库，全员共享）</option>
                <option value="private">private（私有工艺库，租户/属主隔离）</option>
              </select>
            </div>

            <div className="space-y-1 lg:col-span-2">
              <label htmlFor="up-file" className="block text-xs font-medium text-slate-700">
                选择文件 <span aria-hidden="true" className="text-danger">*</span>
              </label>
              <input
                key={fileInputKey}
                id="up-file"
                name="file"
                type="file"
                accept=".md,.txt,.json"
                onChange={(e) => setUpFile(e.target.files?.[0] ?? null)}
                className="studio-input py-1 text-xs file:mr-2 file:rounded file:border-0 file:bg-slate-100 file:px-2.5 file:py-1 file:text-xs file:font-medium file:text-slate-700 hover:file:bg-slate-200"
              />
            </div>

            <div className="space-y-1">
              <label htmlFor="up-title" className="block text-xs font-medium text-slate-700">
                文档标题（可选，默认取文件名）
              </label>
              <input
                id="up-title"
                name="title"
                type="text"
                value={upTitle}
                onChange={(e) => setUpTitle(e.target.value)}
                placeholder="如：ESP32-S3 引脚规范"
                className="studio-input text-xs"
              />
            </div>

            <div className="space-y-1">
              <label htmlFor="up-version" className="block text-xs font-medium text-slate-700">
                版本号 {upScope === 'fixed' && <span className="text-amber-700">(固定库必填*)</span>}
              </label>
              <input
                id="up-version"
                name="version_label"
                type="text"
                value={upVersion}
                onChange={(e) => setUpVersion(e.target.value)}
                placeholder="如：1.1.0"
                className="studio-input font-mono text-xs"
              />
            </div>

            <div className="space-y-1">
              <label htmlFor="up-board" className="block text-xs font-medium text-slate-700">
                板卡 {upScope === 'fixed' && <span className="text-amber-700">(固定库必填*)</span>}
              </label>
              <input
                id="up-board"
                name="board"
                list="up-board-list"
                value={upBoard}
                onChange={(e) => setUpBoard(e.target.value)}
                placeholder="ESP32-S3 / RP2040"
                className="studio-input font-mono text-xs"
              />
              <datalist id="up-board-list">
                <option value="ESP32-S3" />
                <option value="RP2040" />
              </datalist>
            </div>

            <div className="space-y-1">
              <label htmlFor="up-firmware" className="block text-xs font-medium text-slate-700">
                固件版本 {upScope === 'fixed' && <span className="text-amber-700">(固定库必填*)</span>}
              </label>
              <input
                id="up-firmware"
                name="firmware"
                type="text"
                value={upFirmware}
                onChange={(e) => setUpFirmware(e.target.value)}
                placeholder="如：MicroPython 1.24"
                className="studio-input font-mono text-xs"
              />
            </div>

            {isB ? (
              <div className="space-y-1">
                <label htmlFor="up-tags" className="block text-xs font-medium text-slate-700">
                  行业标签（仅 B 可手填，逗号分隔）
                </label>
                <input
                  id="up-tags"
                  name="tags"
                  type="text"
                  value={upTags}
                  onChange={(e) => setUpTags(e.target.value)}
                  placeholder="温控工艺, 智慧农业"
                  className="studio-input text-xs"
                />
              </div>
            ) : (
              <div className="flex items-end">
                <div className="w-full rounded-md border border-dashed border-slate-300 bg-slate-50 px-2.5 py-2 text-[11px] text-slate-500">
                  标签由后端规则自动生成（A 不可手填覆盖）
                </div>
              </div>
            )}
          </div>

          {upScope === 'fixed' && (
            <p className="text-[11px] text-amber-700">
              提示：固定库要求填写版本号、板卡与固件（若文件 front-matter 或 JSON 顶层已包含可留空）；若上传与已有固定文档相同的{' '}
              <code className="font-mono">(board, title)</code>，将自动归并生成新版本。
            </p>
          )}

          <ErrorBanner error={uploadError} onDismiss={() => setUploadError(null)} />

          {uploadWarnings.length > 0 && (
            <div className="flex items-start gap-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
              <ul className="list-disc pl-4 space-y-0.5">
                {uploadWarnings.map((w, i) => (
                  <li key={i}>{w}</li>
                ))}
              </ul>
            </div>
          )}

          <div className="flex justify-end">
            <button type="submit" disabled={uploading} className="studio-btn studio-btn-primary">
              <Upload className="h-3.5 w-3.5" />
              {uploading ? '上传并建立 FTS5 索引...' : '上传入库'}
            </button>
          </div>
        </form>
      </section>

      {/* Filter Bar + Docs Table */}
      <section className="space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="按作用域筛选"
              value={filterScope}
              onChange={(e) => setFilterScope(e.target.value as 'all' | RagScope)}
              className="studio-select h-8 w-28 py-0 text-xs"
            >
              <option value="all">全部作用域</option>
              <option value="fixed">仅固定库</option>
              <option value="private">仅私有库</option>
            </select>
            <input
              aria-label="按板卡筛选"
              type="text"
              value={filterBoard}
              onChange={(e) => setFilterBoard(e.target.value)}
              placeholder="板卡筛选 (如 ESP32-S3)"
              className="studio-input h-8 w-44 py-0 text-xs font-mono"
            />
            <input
              aria-label="本地关键字过滤"
              type="search"
              value={filterText}
              onChange={(e) => setFilterText(e.target.value)}
              placeholder="过滤标题/标签/属主..."
              className="studio-input h-8 w-48 py-0 text-xs"
            />
          </div>
          <div className="flex items-center gap-2">
            <span className="text-xs text-slate-500">共 {filteredDocs.length} 份文档</span>
            <button
              type="button"
              onClick={() => void loadDocs()}
              disabled={loading}
              className="studio-btn studio-btn-secondary h-8 px-2.5 text-xs"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              刷新
            </button>
          </div>
        </div>

        <ErrorBanner error={listError} onDismiss={() => setListError(null)} />

        <div tabIndex={0} role="region" aria-label="知识库文档列表" className="table-wrapper max-h-[540px]">
          <table className="studio-table">
            <thead>
              <tr>
                <th scope="col">标题 / 原文件名</th>
                <th scope="col">作用域</th>
                <th scope="col">板卡 / 固件</th>
                <th scope="col">版本</th>
                <th scope="col">标签</th>
                <th scope="col">属主 / 托管</th>
                <th scope="col">Pinmap</th>
                <th scope="col">Checksum</th>
                <th scope="col">操作</th>
              </tr>
            </thead>
            <tbody>
              {filteredDocs.length === 0 ? (
                <tr>
                  <td colSpan={9} className="py-10 text-center text-xs text-slate-500">
                    {loading ? '正在加载文档列表...' : '暂无可见文档'}
                  </td>
                </tr>
              ) : (
                filteredDocs.map((doc) => (
                  <tr key={doc.id}>
                    <th scope="row" className="sticky-col max-w-[240px]">
                      <button
                        type="button"
                        onClick={() => void openPreview(doc)}
                        className="text-left group"
                      >
                        <div className="font-semibold text-ink group-hover:text-primary transition-colors truncate">
                          {doc.title}
                        </div>
                        <div className="font-mono text-[11px] font-normal text-slate-400 truncate">
                          {doc.orig_filename}
                        </div>
                      </button>
                    </th>
                    <td>
                      <span
                        className={`inline-flex items-center rounded border px-1.5 py-0.5 text-[11px] font-medium whitespace-nowrap ${
                          doc.scope === 'fixed'
                            ? 'border-slate-200 bg-slate-100 text-slate-700'
                            : 'border-blue-200 bg-blue-50 text-blue-700'
                        }`}
                      >
                        {doc.scope === 'fixed' ? '固定库' : '私有库'}
                      </span>
                    </td>
                    <td className="whitespace-nowrap">
                      <div className="font-mono text-xs text-ink">{doc.board || '—'}</div>
                      <div className="font-mono text-[11px] text-slate-400">{doc.firmware || '—'}</div>
                    </td>
                    <td className="whitespace-nowrap font-mono text-xs">
                      <span className="rounded bg-slate-100 px-1.5 py-0.5 font-semibold text-slate-800">
                        r{doc.current_rev}
                      </span>
                      <span className="ml-1 text-slate-600">{doc.version_label}</span>
                    </td>
                    <td className="max-w-[180px]">
                      <div className="flex flex-wrap gap-1">
                        {doc.tags.length > 0 ? (
                          doc.tags.map((t) => (
                            <span
                              key={t}
                              className="inline-flex items-center gap-0.5 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-700"
                            >
                              <Tag className="h-2.5 w-2.5 text-slate-400" />
                              {t}
                            </span>
                          ))
                        ) : (
                          <span className="text-[11px] text-slate-400">—</span>
                        )}
                      </div>
                    </td>
                    <td className="whitespace-nowrap text-xs">
                      <div className="font-mono text-slate-700">{doc.owner_username}</div>
                      {doc.managed_by_username && (
                        <span className="mt-0.5 inline-flex items-center rounded border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[10px] text-amber-800">
                          托管: {doc.managed_by_username}
                        </span>
                      )}
                    </td>
                    <td className="whitespace-nowrap">
                      <div className="flex flex-col gap-1">
                        {doc.has_pinmap ? (
                          <span className="inline-flex items-center gap-1 rounded border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700">
                            <CheckCircle2 className="h-3 w-3" />
                            含引脚表
                          </span>
                        ) : (
                          <span className="text-[11px] text-slate-400">未附引脚表</span>
                        )}
                        {doc.conflict_warning && (
                          <span
                            title={doc.conflict_warning}
                            className="inline-flex items-center gap-1 rounded border border-amber-300 bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-800"
                          >
                            <AlertTriangle className="h-3 w-3" />
                            冲突告警
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="whitespace-nowrap">
                      <button
                        type="button"
                        onClick={async () => {
                          const ok = await copyToClipboard(doc.checksum);
                          if (ok) pushToast('info', '已复制 Checksum', doc.checksum);
                        }}
                        className="inline-flex items-center gap-1 rounded border border-line bg-slate-50 px-1.5 py-0.5 font-mono text-[11px] text-slate-600 hover:bg-slate-100"
                        title={`点击复制完整哈希: ${doc.checksum}`}
                      >
                        {shortHash(doc.checksum, 10)}
                        <Copy className="h-2.5 w-2.5 text-slate-400" />
                      </button>
                    </td>
                    <td className="whitespace-nowrap">
                      <div className="flex items-center gap-1">
                        {(isB || doc.scope === 'fixed') && (
                          <button
                            type="button"
                            onClick={() => openNewVersionModal(doc)}
                            className="studio-btn studio-btn-secondary h-7 px-2 text-[11px]"
                            title="上传新版本（保留旧版）"
                          >
                            <Upload className="h-3 w-3" />
                            上传新版本
                          </button>
                        )}
                        {isB && (
                          <button
                            type="button"
                            onClick={() => void openEditModal(doc)}
                            className="studio-btn studio-btn-secondary h-7 px-2 text-[11px]"
                            title="在线编辑生成新版本（仅 B）"
                          >
                            <Pencil className="h-3 w-3" />
                            编辑新版本
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => void openHistory(doc)}
                          className="studio-btn studio-btn-secondary h-7 px-2 text-[11px]"
                        >
                          <History className="h-3 w-3" />
                          版本历史
                        </button>
                        {(isB || user.can_download) && (
                          <button
                            type="button"
                            onClick={() => void handleDownload(doc)}
                            className="studio-btn studio-btn-secondary h-7 px-2 text-[11px]"
                          >
                            <Download className="h-3 w-3" />
                            下载
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Upload New Version Modal */}
      <Modal
        open={!!versionTarget}
        onClose={() => setVersionTarget(null)}
        title={`上传新版本 · ${versionTarget?.title ?? ''}`}
        subtitle={
          versionTarget
            ? `当前版本 r${versionTarget.current_rev} (${versionTarget.version_label}) · 作用域 ${versionTarget.scope} · 旧版本全部只读保留`
            : undefined
        }
        size="md"
        footer={
          <>
            <button
              type="button"
              onClick={() => setVersionTarget(null)}
              className="studio-btn studio-btn-secondary"
            >
              取消
            </button>
            <button
              type="submit"
              form="upload-new-version-form"
              disabled={nvSubmitting}
              className="studio-btn studio-btn-primary"
            >
              <Upload className="h-3.5 w-3.5" />
              {nvSubmitting ? '提交中...' : '提交新版本'}
            </button>
          </>
        }
      >
        <form id="upload-new-version-form" onSubmit={handleUploadNewVersion} className="space-y-3">
          <ErrorBanner error={nvError} onDismiss={() => setNvError(null)} />
          <div className="space-y-1">
            <label htmlFor="nv-file" className="block text-xs font-medium text-slate-700">
              新版本文件 <span aria-hidden="true" className="text-danger">*</span>
            </label>
            <input
              id="nv-file"
              name="file"
              type="file"
              accept=".md,.txt,.json"
              onChange={(e) => setNvFile(e.target.files?.[0] ?? null)}
              className="studio-input py-1.5 text-xs"
            />
          </div>
          <div className="space-y-1">
            <label htmlFor="nv-label" className="block text-xs font-medium text-slate-700">
              新版本标签（留空自动末位 +1）
            </label>
            <input
              id="nv-label"
              name="version_label"
              type="text"
              value={nvLabel}
              onChange={(e) => setNvLabel(e.target.value)}
              placeholder="例如：1.1.0"
              className="studio-input font-mono text-xs"
            />
          </div>
          <div className="space-y-1">
            <label htmlFor="nv-note" className="block text-xs font-medium text-slate-700">
              变更说明（可选）
            </label>
            <textarea
              id="nv-note"
              name="change_note"
              rows={2}
              value={nvNote}
              onChange={(e) => setNvNote(e.target.value)}
              placeholder="简述本次修订内容..."
              className="studio-textarea text-xs"
            />
          </div>
          <p className="text-[11px] text-slate-500">
            若上传与当前或任何历史版本 SHA-256 相同的文件，后端将拒绝并提示{' '}
            <code className="font-mono">409 DUPLICATE_CONTENT / DUPLICATE_OF_HISTORY</code>。
          </p>
        </form>
      </Modal>

      {/* Edit New Version Modal (B only) */}
      <Modal
        open={!!editTarget}
        onClose={() => setEditTarget(null)}
        title={`在线编辑生成新版本 · ${editTarget?.title ?? ''}`}
        subtitle={
          editTarget
            ? `基线版本 r${editTarget.current_rev} (${editTarget.version_label}) · 保存后将新增 r${editTarget.current_rev + 1}，绝不覆盖旧版`
            : undefined
        }
        size="xl"
        footer={
          <>
            <button
              type="button"
              onClick={() => setEditTarget(null)}
              className="studio-btn studio-btn-secondary"
            >
              取消
            </button>
            <button
              type="submit"
              form="patch-rag-form"
              disabled={editSaving}
              className="studio-btn studio-btn-primary"
            >
              <Pencil className="h-3.5 w-3.5" />
              {editSaving ? '正在生成新版本...' : '保存为新版本 (PATCH)'}
            </button>
          </>
        }
      >
        <form id="patch-rag-form" onSubmit={handlePatchSave} className="space-y-3">
          <ErrorBanner error={editError} onDismiss={() => setEditError(null)} />
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div className="space-y-1 sm:col-span-2">
              <label htmlFor="edit-title" className="block text-xs font-medium text-slate-700">
                标题
              </label>
              <input
                id="edit-title"
                type="text"
                value={editTitle}
                onChange={(e) => setEditTitle(e.target.value)}
                className="studio-input text-xs"
              />
            </div>
            <div className="space-y-1">
              <label htmlFor="edit-board" className="block text-xs font-medium text-slate-700">
                板卡
              </label>
              <input
                id="edit-board"
                type="text"
                value={editBoard}
                onChange={(e) => setEditBoard(e.target.value)}
                className="studio-input font-mono text-xs"
              />
            </div>
            <div className="space-y-1">
              <label htmlFor="edit-firmware" className="block text-xs font-medium text-slate-700">
                固件版本
              </label>
              <input
                id="edit-firmware"
                type="text"
                value={editFirmware}
                onChange={(e) => setEditFirmware(e.target.value)}
                className="studio-input font-mono text-xs"
              />
            </div>
            <div className="space-y-1 sm:col-span-2">
              <label htmlFor="edit-tags" className="block text-xs font-medium text-slate-700">
                标签（逗号分隔）
              </label>
              <input
                id="edit-tags"
                type="text"
                value={editTags}
                onChange={(e) => setEditTags(e.target.value)}
                placeholder="温控工艺, 高可靠异常处理"
                className="studio-input text-xs"
              />
            </div>
            <div className="space-y-1">
              <label htmlFor="edit-ver" className="block text-xs font-medium text-slate-700">
                新版本号（留空自动递增）
              </label>
              <input
                id="edit-ver"
                type="text"
                value={editVersion}
                onChange={(e) => setEditVersion(e.target.value)}
                placeholder="留空自动生成"
                className="studio-input font-mono text-xs"
              />
            </div>
            <div className="space-y-1">
              <label htmlFor="edit-note" className="block text-xs font-medium text-slate-700">
                变更说明
              </label>
              <input
                id="edit-note"
                type="text"
                value={editNote}
                onChange={(e) => setEditNote(e.target.value)}
                placeholder="如：更新行业标签与说明"
                className="studio-input text-xs"
              />
            </div>
          </div>

          <div className="space-y-1">
            <label htmlFor="edit-content" className="block text-xs font-medium text-slate-700">
              文档正文（UTF-8 Markdown / TXT / JSON）
            </label>
            <textarea
              id="edit-content"
              rows={13}
              spellCheck={false}
              value={editContent}
              onChange={(e) => setEditContent(e.target.value)}
              className="studio-textarea font-mono text-xs leading-relaxed"
            />
          </div>
        </form>
      </Modal>

      {/* Version History Modal */}
      <Modal
        open={!!historyTarget}
        onClose={() => setHistoryTarget(null)}
        title={`不可变版本历史 · ${historyTarget?.title ?? ''}`}
        subtitle={`当前激活版本：r${historyCurrentRev} · 文档 ID：${historyTarget?.id ?? ''}`}
        size="xl"
        footer={
          <button
            type="button"
            onClick={() => setHistoryTarget(null)}
            className="studio-btn studio-btn-secondary"
          >
            关闭
          </button>
        }
      >
        <div className="space-y-3">
          <ErrorBanner error={historyError} onDismiss={() => setHistoryError(null)} />
          {historyLoading ? (
            <div className="py-8 text-center text-xs text-slate-500">正在加载版本历史...</div>
          ) : (
            <div tabIndex={0} role="region" aria-label="文档版本历史" className="table-wrapper">
              <table className="studio-table">
                <thead>
                  <tr>
                    <th scope="col">Rev</th>
                    <th scope="col">版本标签</th>
                    <th scope="col">变更类型</th>
                    <th scope="col">Content Hash</th>
                    <th scope="col">大小</th>
                    <th scope="col">创建人</th>
                    <th scope="col">时间</th>
                    <th scope="col">说明</th>
                    {(isB || user.can_download) && <th scope="col">操作</th>}
                  </tr>
                </thead>
                <tbody>
                  {historyItems.map((v) => (
                    <tr key={v.rev}>
                      <th scope="row" className="font-mono whitespace-nowrap">
                        r{v.rev}
                        {v.rev === historyCurrentRev && (
                          <span className="ml-1.5 rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] font-medium text-emerald-800">
                            当前
                          </span>
                        )}
                      </th>
                      <td className="font-mono text-xs whitespace-nowrap">{v.version_label}</td>
                      <td className="whitespace-nowrap">
                        <span className="rounded border border-line bg-slate-50 px-1.5 py-0.5 text-[11px] text-slate-700">
                          {CHANGE_TYPE_LABELS[v.change_type] || v.change_type}
                        </span>
                      </td>
                      <td className="font-mono text-[11px] whitespace-nowrap text-slate-600" title={v.content_hash}>
                        {shortHash(v.content_hash, 12)}
                      </td>
                      <td className="font-mono text-[11px] whitespace-nowrap text-slate-500">
                        {formatBytes(v.size_bytes)}
                      </td>
                      <td className="font-mono text-xs whitespace-nowrap">{v.created_by_username}</td>
                      <td className="font-mono text-[11px] whitespace-nowrap text-slate-500">
                        {formatTime(v.created_at)}
                      </td>
                      <td className="text-xs text-slate-600 max-w-[180px] truncate" title={v.change_note}>
                        {v.change_note || '—'}
                      </td>
                      {(isB || user.can_download) && (
                        <td className="whitespace-nowrap">
                          <div className="flex items-center gap-1">
                            {isB && v.rev !== historyCurrentRev && (
                              <button
                                type="button"
                                disabled={rollingBackRev === v.rev}
                                onClick={() => void handleRollback(v.rev)}
                                className="studio-btn studio-btn-amber h-7 px-2 text-[11px]"
                              >
                                <RotateCcw className="h-3 w-3" />
                                {rollingBackRev === v.rev ? '回滚中...' : '回滚到此版本'}
                              </button>
                            )}
                            {historyTarget && (isB || user.can_download) && (
                              <button
                                type="button"
                                onClick={() => void handleDownload(historyTarget, v.rev)}
                                className="studio-btn studio-btn-secondary h-7 px-2 text-[11px]"
                              >
                                <Download className="h-3 w-3" />
                                下载
                              </button>
                            )}
                          </div>
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </Modal>

      {/* Preview Document Modal */}
      <Modal
        open={!!previewDoc || previewLoading}
        onClose={() => {
          setPreviewDoc(null);
          setPreviewLoading(false);
        }}
        title={previewDoc ? `文档详情 · ${previewDoc.title}` : '正在加载文档...'}
        subtitle={
          previewDoc
            ? `r${previewDoc.current_rev} (${previewDoc.version_label}) · ${previewDoc.scope === 'fixed' ? '固定库' : '私有库'} · ${previewDoc.board || '通用'}`
            : undefined
        }
        size="lg"
        footer={
          <button
            type="button"
            onClick={() => setPreviewDoc(null)}
            className="studio-btn studio-btn-secondary"
          >
            关闭
          </button>
        }
      >
        {previewLoading ? (
          <div className="py-10 text-center text-xs text-slate-500">正在读取文档信息...</div>
        ) : previewDoc ? (
          <div className="space-y-4">
            {previewDoc.conflict_warning && (
              <div className="flex items-start gap-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
                <span>Pinmap 冲突告警：{previewDoc.conflict_warning}</span>
              </div>
            )}
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="inline-flex items-center gap-1 rounded border border-line bg-slate-50 px-2 py-0.5 font-mono">
                <FileText className="h-3.5 w-3.5 text-slate-500" />
                {previewDoc.orig_filename}
              </span>
              <span className="font-mono text-[11px] text-slate-500">
                {previewDoc.checksum}
              </span>
              {user.role === 'A' ? (
                <span className="inline-flex items-center gap-1 rounded border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] text-amber-800">
                  <Lock className="h-3 w-3" />
                  受限预览（A 角色响应不包含 content 字段）
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 rounded border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] text-emerald-800">
                  完整正文（B 角色）
                </span>
              )}
            </div>

            <pre className="max-h-[420px] overflow-auto rounded-md border border-line bg-slate-950 p-4 font-mono text-xs leading-relaxed text-slate-100 whitespace-pre-wrap break-words">
              {typeof previewDoc.content === 'string'
                ? previewDoc.content
                : previewDoc.snippet_preview}
            </pre>

            {previewDoc.pinmap && Object.keys(previewDoc.pinmap).length > 0 && (
              <div className="space-y-1.5">
                <h4 className="text-xs font-semibold text-slate-700">结构化 Pinmap</h4>
                <pre className="max-h-52 overflow-auto rounded-md border border-line bg-slate-50 p-3 font-mono text-[11px] text-slate-800">
                  {JSON.stringify(previewDoc.pinmap, null, 2)}
                </pre>
              </div>
            )}
          </div>
        ) : null}
      </Modal>
    </div>
  );
}
