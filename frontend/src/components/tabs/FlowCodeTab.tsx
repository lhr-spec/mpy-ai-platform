import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  addEdge,
  applyEdgeChanges,
  applyNodeChanges,
  Background,
  BackgroundVariant,
  Controls,
  MarkerType,
  MiniMap,
  ReactFlow,
  SelectionMode,
  type Connection,
  type Edge,
  type EdgeChange,
  type NodeChange,
  type NodeTypes,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import {
  AlertTriangle,
  CheckCircle2,
  Code2,
  Copy,
  FileJson,
  GitCompare,
  History,
  Layers,
  Lock,
  Play,
  Plus,
  RefreshCw,
  Send,
  ShieldAlert,
  ShieldCheck,
  Sliders,
  Terminal,
  Unlock,
} from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import {
  copyToClipboard,
  formatShortTime,
  formatTime,
  formatUsd,
  parsePinInput,
  shortHash,
} from '../../lib/format';
import type {
  DeviceJobDetailDTO,
  DeviceJobSummaryDTO,
  FlowDetailDTO,
  FlowDiffResponse,
  FlowEdgeDTO,
  FlowNodeDTO,
  FlowNodeType,
  FlowSummaryDTO,
  FlowVersionDTO,
  GeneratedCodeDTO,
  ModelOptionDTO,
  UserDTO,
} from '../../types/api';
import { ErrorBanner } from '../ui/ErrorBanner';
import { Modal } from '../ui/Modal';
import { useToast } from '../ui/Toast';
import { FlowNode, type StudioFlowNode } from './FlowNode';

const nodeTypes: NodeTypes = {
  studioNode: FlowNode,
};

interface FlowCodeTabProps {
  user: UserDTO;
  selectedModel: ModelOptionDTO | null;
  incomingFlow: FlowDetailDTO | null;
  onIncomingFlowConsumed: () => void;
  onQuotaRefresh: () => void;
}

const NODE_TYPE_OPTIONS: Array<{ value: FlowNodeType; label: string }> = [
  { value: 'init', label: 'init（初始化）' },
  { value: 'sensor', label: 'sensor（传感器）' },
  { value: 'logic', label: 'logic（控制逻辑）' },
  { value: 'actuator', label: 'actuator（执行器）' },
  { value: 'output', label: 'output（输出上报）' },
  { value: 'error_handler', label: 'error_handler（异常处理）' },
];

const ERROR_POLICY_OPTIONS = [
  { value: '', label: '未设置' },
  { value: 'retry_3_then_safe_off', label: 'retry_3_then_safe_off（重试3次后关断）' },
  { value: 'immediate_safe_off', label: 'immediate_safe_off（立即安全关断）' },
  { value: 'keep_last_state_and_alarm', label: 'keep_last_state_and_alarm（保持状态并报警）' },
];

function dtoToRfNodes(
  nodes: FlowNodeDTO[],
  errorMap: Record<string, string>,
  prevSelectedIds: Set<string>,
): StudioFlowNode[] {
  return nodes.map((n) => ({
    id: n.id,
    type: 'studioNode',
    position: { x: n.position?.x ?? 0, y: n.position?.y ?? 0 },
    selected: prevSelectedIds.has(n.id),
    data: {
      nodeType: n.type,
      label: n.label,
      flowData: { ...(n.data || {}) },
      hasError: !!errorMap[n.id],
      errorMessage: errorMap[n.id],
    },
  }));
}

function dtoToRfEdges(edges: FlowEdgeDTO[]): Edge[] {
  return edges.map((e) => ({
    id: e.id,
    source: e.source,
    target: e.target,
    label: e.label,
    type: 'smoothstep',
    animated: false,
    markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16, color: '#64748b' },
    style: { stroke: '#64748b', strokeWidth: 1.5 },
    labelBgPadding: [4, 2] as [number, number],
    labelBgBorderRadius: 4,
    labelBgStyle: { fill: '#ffffff', fillOpacity: 0.92, stroke: '#e2e8f0' },
  }));
}

function rfToDtoNodes(nodes: StudioFlowNode[]): FlowNodeDTO[] {
  return nodes.map((n) => ({
    id: n.id,
    type: n.data.nodeType,
    label: n.data.label,
    position: {
      x: Math.round(n.position.x),
      y: Math.round(n.position.y),
    },
    data: { ...n.data.flowData },
  }));
}

function rfToDtoEdges(edges: Edge[]): FlowEdgeDTO[] {
  return edges.map((e) => ({
    id: e.id,
    source: e.source,
    target: e.target,
    label: typeof e.label === 'string' ? e.label : '',
  }));
}

const JOB_STATUS_BADGE: Record<DeviceJobSummaryDTO['status'], { label: string; cls: string }> = {
  queued: { label: '排队中', cls: 'bg-slate-100 text-slate-700 border-slate-200' },
  flashing: { label: '烧录中', cls: 'bg-blue-50 text-blue-700 border-blue-200' },
  running: { label: '运行中', cls: 'bg-amber-50 text-amber-800 border-amber-200' },
  completed: { label: '已完成', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  failed: { label: '失败', cls: 'bg-rose-50 text-rose-700 border-rose-200' },
};

const LOG_LEVEL_STYLE: Record<DeviceJobDetailDTO['logs'][number]['level'], string> = {
  INFO: 'text-emerald-300',
  WARN: 'text-amber-300',
  ERROR: 'text-rose-400',
  SYSTEM: 'text-sky-300',
};

export function FlowCodeTab({
  user,
  selectedModel,
  incomingFlow,
  onIncomingFlowConsumed,
  onQuotaRefresh,
}: FlowCodeTabProps) {
  const { pushToast } = useToast();

  const [flows, setFlows] = useState<FlowSummaryDTO[]>([]);
  const [selectedFlowId, setSelectedFlowId] = useState<string>('');
  const [flow, setFlow] = useState<FlowDetailDTO | null>(null);
  const [rfNodes, setRfNodes] = useState<StudioFlowNode[]>([]);
  const [rfEdges, setRfEdges] = useState<Edge[]>([]);
  const [nodeErrors, setNodeErrors] = useState<Record<string, string>>({});

  // Track previous confirmed hashes per flow for demonstrating stale-hash 409 after unlock
  const [staleHashes, setStaleHashes] = useState<Record<string, string>>({});

  const [rightTab, setRightTab] = useState<'inspector' | 'code' | 'device'>('inspector');
  const [flowError, setFlowError] = useState<ApiError | string | null>(null);
  const [conflictDetected, setConflictDetected] = useState(false);
  const [saveState, setSaveState] = useState<'idle' | 'dirty' | 'saving' | 'saved' | 'error'>('idle');
  const [busyAction, setBusyAction] = useState<string | null>(null);

  // Batch edit state
  const [batchPrefix, setBatchPrefix] = useState('');
  const [batchType, setBatchType] = useState<'' | FlowNodeType>('');
  const [batchPin, setBatchPin] = useState('');
  const [batchInterval, setBatchInterval] = useState('');
  const [batchOnError, setBatchOnError] = useState('');

  // Edge label editing modal
  const [editingEdge, setEditingEdge] = useState<{ id: string; label: string } | null>(null);

  // Frozen package modal
  const [frozenOpen, setFrozenOpen] = useState(false);

  // Version history + Diff modal
  const [historyOpen, setHistoryOpen] = useState(false);
  const [versions, setVersions] = useState<FlowVersionDTO[]>([]);
  const [diffFrom, setDiffFrom] = useState(1);
  const [diffTo, setDiffTo] = useState(1);
  const [diffData, setDiffData] = useState<FlowDiffResponse | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [historyError, setHistoryError] = useState<ApiError | string | null>(null);

  // Code generation state
  const [codes, setCodes] = useState<GeneratedCodeDTO[]>([]);
  const [activeCodeId, setActiveCodeId] = useState<string>('');
  const [codeError, setCodeError] = useState<ApiError | string | null>(null);
  const [generating, setGenerating] = useState(false);
  const [simulating, setSimulating] = useState(false);

  // Device queue state
  const [jobs, setJobs] = useState<DeviceJobSummaryDTO[]>([]);
  const [selectedJobId, setSelectedJobId] = useState<string>('');
  const [selectedJobDetail, setSelectedJobDetail] = useState<DeviceJobDetailDTO | null>(null);
  const [jobsError, setJobsError] = useState<ApiError | string | null>(null);

  // Single-flight saving channel refs
  const latestNodesRef = useRef<StudioFlowNode[]>([]);
  const latestEdgesRef = useRef<Edge[]>([]);
  const versionRef = useRef<number>(1);
  const flowIdRef = useRef<string>('');
  const flowTitleRef = useRef<string>('');
  const dirtyRef = useRef<boolean>(false);
  const conflictRef = useRef<boolean>(false);
  const savingPromiseRef = useRef<Promise<boolean> | null>(null);
  const debounceTimerRef = useRef<number | null>(null);

  latestNodesRef.current = rfNodes;
  latestEdgesRef.current = rfEdges;

  const isConfirmed = flow?.status === 'confirmed';
  const staleHash = flow ? staleHashes[flow.id] || '' : '';

  const applyFlowToCanvas = useCallback(
    (detail: FlowDetailDTO, preserveErrors = false) => {
      const prevSel = new Set<string>();
      const errMap = preserveErrors ? nodeErrors : {};
      if (!preserveErrors) setNodeErrors({});
      setFlow(detail);
      flowIdRef.current = detail.id;
      versionRef.current = detail.version;
      flowTitleRef.current = detail.title;
      dirtyRef.current = false;
      conflictRef.current = false;
      setConflictDetected(false);
      setSaveState('idle');
      if (debounceTimerRef.current) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
      setRfNodes(dtoToRfNodes(detail.nodes || [], errMap, prevSel));
      setRfEdges(dtoToRfEdges(detail.edges || []));
      if (detail.status === 'confirmed' && detail.snapshot_hash) {
        setStaleHashes((prev) => ({ ...prev, [detail.id]: detail.snapshot_hash as string }));
      }
    },
    [nodeErrors],
  );

  const loadFlowsList = useCallback(async (preferredId?: string) => {
    try {
      const res = await api.listFlows();
      setFlows(res.items);
      if (preferredId && res.items.some((f) => f.id === preferredId)) {
        setSelectedFlowId(preferredId);
      } else {
        setSelectedFlowId((cur) =>
          cur && res.items.some((f) => f.id === cur) ? cur : res.items[0]?.id || '',
        );
      }
    } catch (err) {
      setFlowError(err instanceof ApiError ? err : '加载流程图列表失败');
    }
  }, []);

  const loadFlowDetail = useCallback(
    async (id: string) => {
      if (!id) return;
      setFlowError(null);
      try {
        const [detail, codeRes] = await Promise.all([
          api.getFlow(id),
          api.listFlowCodes(id).catch(() => ({ items: [] as GeneratedCodeDTO[] })),
        ]);
        applyFlowToCanvas(detail, false);
        setCodes(codeRes.items);
        setActiveCodeId(codeRes.items[0]?.id || '');
      } catch (err) {
        setFlowError(err instanceof ApiError ? err : '加载流程图详情失败');
      }
    },
    [applyFlowToCanvas],
  );

  const refreshJobs = useCallback(async () => {
    try {
      const res = await api.listDeviceJobs();
      setJobs(res.items);
      setJobsError(null);
      setSelectedJobId((cur) => {
        if (cur && res.items.some((j) => j.id === cur)) return cur;
        const firstMine = res.items.find((j) => j.is_mine || user.role === 'B');
        return firstMine?.id || res.items[0]?.id || '';
      });
    } catch (err) {
      setJobsError(err instanceof ApiError ? err : '获取设备任务队列失败');
    }
  }, [user.role]);

  useEffect(() => {
    void loadFlowsList();
    void refreshJobs();
  }, [loadFlowsList, refreshJobs]);

  // Handle incoming flow from QuizTab submission
  useEffect(() => {
    if (incomingFlow) {
      void loadFlowsList(incomingFlow.id);
      setSelectedFlowId(incomingFlow.id);
      applyFlowToCanvas(incomingFlow, false);
      setCodes([]);
      setActiveCodeId('');
      setCodeError(null);
      setRightTab('inspector');
      onIncomingFlowConsumed();
    }
  }, [incomingFlow, loadFlowsList, applyFlowToCanvas, onIncomingFlowConsumed]);

  useEffect(() => {
    if (selectedFlowId && flowIdRef.current !== selectedFlowId) {
      void loadFlowDetail(selectedFlowId);
    }
  }, [selectedFlowId, loadFlowDetail]);

  // Poll device jobs every 1.2s while any job is active
  const hasActiveJobs = jobs.some(
    (j) => j.status === 'queued' || j.status === 'flashing' || j.status === 'running',
  );

  useEffect(() => {
    if (!hasActiveJobs) return;
    const timer = window.setInterval(() => {
      void refreshJobs();
    }, 1200);
    return () => window.clearInterval(timer);
  }, [hasActiveJobs, refreshJobs]);

  // Load selected job logs (only when mine or role B)
  useEffect(() => {
    if (!selectedJobId) {
      setSelectedJobDetail(null);
      return;
    }
    const summary = jobs.find((j) => j.id === selectedJobId);
    if (summary && !summary.is_mine && user.role !== 'B') {
      setSelectedJobDetail(null);
      return;
    }

    let cancelled = false;
    const loadJob = async () => {
      try {
        const d = await api.getDeviceJob(selectedJobId);
        if (!cancelled) setSelectedJobDetail(d);
      } catch {
        // ignore transient errors
      }
    };
    void loadJob();

    const active =
      summary &&
      (summary.status === 'queued' || summary.status === 'flashing' || summary.status === 'running');
    if (!active) return;

    const timer = window.setInterval(() => {
      void loadJob();
    }, 1200);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [selectedJobId, jobs, user.role]);

  // Sync error highlights onto rfNodes when nodeErrors updates
  useEffect(() => {
    setRfNodes((prev) =>
      prev.map((n) => ({
        ...n,
        data: {
          ...n.data,
          hasError: !!nodeErrors[n.id],
          errorMessage: nodeErrors[n.id],
        },
      })),
    );
  }, [nodeErrors]);

  // ==================== Single-Flight Save Channel ====================
  const flushSave = useCallback(async (): Promise<boolean> => {
    if (debounceTimerRef.current) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    if (savingPromiseRef.current) {
      await savingPromiseRef.current;
      if (!dirtyRef.current) return !conflictRef.current;
    }
    if (!dirtyRef.current || !flowIdRef.current || conflictRef.current) {
      return !conflictRef.current;
    }

    const run = async (): Promise<boolean> => {
      let ok = true;
      while (dirtyRef.current && !conflictRef.current && flowIdRef.current) {
        dirtyRef.current = false;
        setSaveState('saving');
        const payloadNodes = rfToDtoNodes(latestNodesRef.current);
        const payloadEdges = rfToDtoEdges(latestEdgesRef.current);
        try {
          const updated = await api.saveFlowLayout(flowIdRef.current, {
            base_version: versionRef.current,
            title: flowTitleRef.current,
            nodes: payloadNodes,
            edges: payloadEdges,
          });
          versionRef.current = updated.version;
          setFlow((prev) => {
            if (prev?.status === 'confirmed' && prev.snapshot_hash) {
              setStaleHashes((sh) => ({ ...sh, [prev.id]: prev.snapshot_hash as string }));
            }
            return updated;
          });
          setFlows((prev) =>
            prev.map((f) =>
              f.id === updated.id
                ? {
                    ...f,
                    status: updated.status,
                    version: updated.version,
                    confirm_round: updated.confirm_round,
                    snapshot_hash: updated.snapshot_hash,
                    updated_at: updated.updated_at,
                  }
                : f,
            ),
          );
          setFlowError(null);
          setSaveState(dirtyRef.current ? 'dirty' : 'saved');
        } catch (err) {
          ok = false;
          dirtyRef.current = false;
          if (err instanceof ApiError && err.status === 409) {
            conflictRef.current = true;
            setConflictDetected(true);
          }
          setFlowError(err instanceof ApiError ? err : '保存布局失败');
          setSaveState('error');
          break;
        }
      }
      return ok;
    };

    const p = run();
    savingPromiseRef.current = p;
    const result = await p;
    savingPromiseRef.current = null;
    return result;
  }, []);

  const scheduleSave = useCallback(() => {
    if (!flowIdRef.current || conflictRef.current) return;
    dirtyRef.current = true;
    setSaveState('dirty');
    if (debounceTimerRef.current) {
      window.clearTimeout(debounceTimerRef.current);
    }
    debounceTimerRef.current = window.setTimeout(() => {
      void flushSave();
    }, 600);
  }, [flushSave]);

  useEffect(() => {
    return () => {
      if (debounceTimerRef.current) window.clearTimeout(debounceTimerRef.current);
    };
  }, []);

  // ==================== ReactFlow Handlers ====================
  const onNodesChange = useCallback(
    (changes: NodeChange<StudioFlowNode>[]) => {
      setRfNodes((nds) => applyNodeChanges(changes, nds));
      if (!isConfirmed) {
        const structural = changes.some(
          (c) => c.type === 'remove' || c.type === 'add',
        );
        if (structural) {
          scheduleSave();
        }
      }
    },
    [isConfirmed, scheduleSave],
  );

  const onEdgesChange = useCallback(
    (changes: EdgeChange[]) => {
      setRfEdges((eds) => applyEdgeChanges(changes, eds));
      if (!isConfirmed) {
        const structural = changes.some(
          (c) => c.type === 'remove' || c.type === 'add',
        );
        if (structural) {
          scheduleSave();
        }
      }
    },
    [isConfirmed, scheduleSave],
  );

  const onNodeDragStop = useCallback(() => {
    if (!isConfirmed) scheduleSave();
  }, [isConfirmed, scheduleSave]);

  const onConnect = useCallback(
    (connection: Connection) => {
      if (isConfirmed) return;
      setRfEdges((eds) =>
        addEdge(
          {
            ...connection,
            id: `e_${Date.now().toString(36)}`,
            label: '条件流转',
            type: 'smoothstep',
            markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16, color: '#64748b' },
            style: { stroke: '#64748b', strokeWidth: 1.5 },
            labelBgPadding: [4, 2] as [number, number],
            labelBgBorderRadius: 4,
            labelBgStyle: { fill: '#ffffff', fillOpacity: 0.92, stroke: '#e2e8f0' },
          },
          eds,
        ),
      );
      scheduleSave();
    },
    [isConfirmed, scheduleSave],
  );

  const onEdgeDoubleClick = useCallback(
    (_: React.MouseEvent, edge: Edge) => {
      if (isConfirmed) return;
      setEditingEdge({ id: edge.id, label: typeof edge.label === 'string' ? edge.label : '' });
    },
    [isConfirmed],
  );

  const handleSaveEdgeLabel = (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingEdge) return;
    setRfEdges((eds) =>
      eds.map((ed) => (ed.id === editingEdge.id ? { ...ed, label: editingEdge.label.trim() } : ed)),
    );
    setEditingEdge(null);
    scheduleSave();
  };

  const handleAddNode = () => {
    if (isConfirmed || !flow) return;
    const id = `n_custom_${Date.now().toString(36).slice(-4)}`;
    const newNode: StudioFlowNode = {
      id,
      type: 'studioNode',
      position: {
        x: 240 + (rfNodes.length % 4) * 70,
        y: 120 + (rfNodes.length % 5) * 60,
      },
      selected: true,
      data: {
        nodeType: 'sensor',
        label: `新增外设 ${rfNodes.length + 1}`,
        flowData: {
          peripheral: 'generic_gpio',
          bus: 'gpio',
          pin: 15,
          interval: 1000,
          on_error: 'retry_3_then_safe_off',
        },
      },
    };
    setRfNodes((prev) => [
      ...prev.map((n) => ({ ...n, selected: false })),
      newNode,
    ]);
    scheduleSave();
    pushToast('info', '已添加新节点', '请在右侧面板配置引脚参数');
  };

  // ==================== Selection & Inspector ====================
  const selectedNodes = useMemo(() => rfNodes.filter((n) => n.selected), [rfNodes]);
  const singleSelectedNode = selectedNodes.length === 1 ? selectedNodes[0] : null;

  const updateSingleNode = (
    nodeId: string,
    patch: { label?: string; nodeType?: FlowNodeType; dataPatch?: Partial<FlowNodeDTO['data']> },
  ) => {
    if (isConfirmed) return;
    setRfNodes((prev) =>
      prev.map((n) => {
        if (n.id !== nodeId) return n;
        const nextFlowData = patch.dataPatch
          ? { ...n.data.flowData, ...patch.dataPatch }
          : n.data.flowData;
        return {
          ...n,
          data: {
            ...n.data,
            label: patch.label !== undefined ? patch.label : n.data.label,
            nodeType: patch.nodeType !== undefined ? patch.nodeType : n.data.nodeType,
            flowData: nextFlowData,
            hasError: false,
            errorMessage: undefined,
          },
        };
      }),
    );
    setNodeErrors((prev) => {
      if (!prev[nodeId]) return prev;
      const copy = { ...prev };
      delete copy[nodeId];
      return copy;
    });
    scheduleSave();
  };

  const handleBatchApply = () => {
    if (isConfirmed || selectedNodes.length < 2) return;
    const ids = new Set(selectedNodes.map((n) => n.id));
    const parsedPin = batchPin.trim() ? parsePinInput(batchPin) : undefined;
    if (batchPin.trim() && parsedPin === null) {
      pushToast('warning', '引脚格式无效', '请输入如 4 或 GPIO4');
      return;
    }
    const parsedInterval = batchInterval.trim() ? Number(batchInterval) : undefined;
    if (batchInterval.trim() && (!Number.isFinite(parsedInterval) || (parsedInterval as number) <= 0)) {
      pushToast('warning', '采样周期无效', '请输入正整数毫秒');
      return;
    }

    setRfNodes((prev) =>
      prev.map((n) => {
        if (!ids.has(n.id)) return n;
        const nextData = { ...n.data.flowData };
        if (parsedPin !== undefined && parsedPin !== null) {
          nextData.pin = parsedPin;
          nextData.pin_auto = false;
        }
        if (parsedInterval !== undefined) {
          nextData.interval = Math.round(parsedInterval);
        }
        if (batchOnError) {
          nextData.on_error = batchOnError;
        }
        const nextLabel =
          batchPrefix.trim() && !n.data.label.startsWith(batchPrefix.trim())
            ? `${batchPrefix.trim()}${n.data.label}`
            : n.data.label;
        return {
          ...n,
          data: {
            ...n.data,
            label: nextLabel,
            nodeType: batchType || n.data.nodeType,
            flowData: nextData,
          },
        };
      }),
    );
    scheduleSave();
    pushToast('success', `已批量圈改 ${selectedNodes.length} 个节点`, '将在 600ms 后自动保存');
    setBatchPrefix('');
    setBatchType('');
    setBatchPin('');
    setBatchInterval('');
    setBatchOnError('');
  };

  // ==================== Confirm / Unlock / Versions ====================
  const handleConfirm = async () => {
    if (!flow) return;
    setBusyAction('confirm');
    setFlowError(null);
    setNodeErrors({});
    try {
      const savedOk = await flushSave();
      if (!savedOk) return;
      const updated = await api.confirmFlow(flow.id, versionRef.current);
      applyFlowToCanvas(updated, false);
      setFlows((prev) =>
        prev.map((f) =>
          f.id === updated.id
            ? {
                ...f,
                status: updated.status,
                version: updated.version,
                confirm_round: updated.confirm_round,
                confirmed_by: updated.confirmed_by,
                confirmed_at: updated.confirmed_at,
                snapshot_hash: updated.snapshot_hash,
                updated_at: updated.updated_at,
              }
            : f,
        ),
      );
      pushToast(
        'success',
        `已锁定确认（第 ${updated.confirm_round} 轮）`,
        `snapshot_hash: ${shortHash(updated.snapshot_hash, 12)}`,
      );
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 409) {
          conflictRef.current = true;
          setConflictDetected(true);
        }
        if (err.status === 422 && err.errors.length > 0) {
          const map: Record<string, string> = {};
          for (const e of err.errors) {
            if (e.node_id) map[e.node_id] = e.message;
          }
          setNodeErrors(map);
        }
        setFlowError(err);
      } else {
        setFlowError('确认锁定失败');
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleUnlock = async () => {
    if (!flow) return;
    setBusyAction('unlock');
    setFlowError(null);
    const oldHash = flow.snapshot_hash;
    try {
      const updated = await api.unlockFlow(flow.id, versionRef.current);
      if (oldHash) {
        setStaleHashes((prev) => ({ ...prev, [flow.id]: oldHash }));
      }
      applyFlowToCanvas(updated, false);
      setFlows((prev) =>
        prev.map((f) =>
          f.id === updated.id
            ? {
                ...f,
                status: updated.status,
                version: updated.version,
                snapshot_hash: null,
                updated_at: updated.updated_at,
              }
            : f,
        ),
      );
      pushToast('warning', '已解锁退回 draft', '修改或重新确认前禁止生成代码（可用旧 hash 演示 409）');
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        conflictRef.current = true;
        setConflictDetected(true);
      }
      setFlowError(err instanceof ApiError ? err : '解锁失败');
    } finally {
      setBusyAction(null);
    }
  };

  const openHistoryModal = async () => {
    if (!flow) return;
    setHistoryOpen(true);
    setHistoryError(null);
    setDiffData(null);
    try {
      const res = await api.getFlowVersions(flow.id);
      setVersions(res.items);
      const vs = res.items.map((v) => v.version).sort((a, b) => a - b);
      const to = vs[vs.length - 1] ?? 1;
      const from = vs.length > 1 ? vs[vs.length - 2] : to;
      setDiffFrom(from);
      setDiffTo(to);
      if (from !== to) {
        void runFlowDiff(flow.id, from, to);
      }
    } catch (err) {
      setHistoryError(err instanceof ApiError ? err : '获取版本历史失败');
    }
  };

  const runFlowDiff = async (id: string, fromV: number, toV: number) => {
    setDiffLoading(true);
    setHistoryError(null);
    try {
      const res = await api.diffFlow(id, fromV, toV);
      setDiffData(res);
    } catch (err) {
      setHistoryError(err instanceof ApiError ? err : '版本对比失败');
    } finally {
      setDiffLoading(false);
    }
  };

  // ==================== Code Gen & Simulate ====================
  const handleGenerateCode = async (overrideHash?: string) => {
    if (!flow) return;
    setRightTab('code');
    setCodeError(null);
    setGenerating(true);
    try {
      const hashToSend =
        overrideHash !== undefined
          ? overrideHash
          : flow.status === 'confirmed'
            ? flow.snapshot_hash || ''
            : '';
      const provider = selectedModel?.provider || 'mock';
      const model = selectedModel?.model || 'mpy-template-v1';
      const res = await api.generateCode({
        flow_id: flow.id,
        snapshot_hash: hashToSend,
        provider,
        model,
      });
      setCodes((prev) => [res, ...prev]);
      setActiveCodeId(res.id);
      onQuotaRefresh();
      pushToast(
        res.syntax_ok && res.pin_ok ? 'success' : 'warning',
        `MicroPython 代码已生成 (${res.provider}/${res.model})`,
        `语法:${res.syntax_ok ? '通过' : '失败'} · 引脚:${res.pin_ok ? '通过' : '失败'} · ${formatUsd(res.cost_micro_usd, 6)}`,
      );
    } catch (err) {
      setCodeError(err instanceof ApiError ? err : '代码生成失败');
      onQuotaRefresh();
    } finally {
      setGenerating(false);
    }
  };

  const activeCode = codes.find((c) => c.id === activeCodeId) || codes[0] || null;

  const handleSimulate = async () => {
    if (!activeCode) {
      setCodeError('请先生成 MicroPython 代码');
      return;
    }
    setSimulating(true);
    setCodeError(null);
    try {
      const job = await api.simulateDevice(activeCode.id);
      pushToast('success', '已加入模拟设备下发队列', `任务 ID: ${job.id}`);
      setSelectedJobId(job.id);
      setRightTab('device');
      await refreshJobs();
    } catch (err) {
      setCodeError(err instanceof ApiError ? err : '下发模拟设备失败');
    } finally {
      setSimulating(false);
    }
  };

  const selectedJobSummary = jobs.find((j) => j.id === selectedJobId) || null;

  return (
    <div className="space-y-3">
      {/* Top Control Toolbar */}
      <div className="rounded-lg border border-line bg-surface p-3 shadow-sm space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor="flow-selector" className="text-xs font-medium text-slate-600">
              流程图
            </label>
            <select
              id="flow-selector"
              value={selectedFlowId}
              onChange={(e) => {
                setSelectedFlowId(e.target.value);
                void loadFlowDetail(e.target.value);
              }}
              className="studio-select h-8 w-[240px] py-0 text-xs"
            >
              {flows.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.title} ({f.board} · v{f.version} · {f.status === 'confirmed' ? '已锁' : '草稿'})
                </option>
              ))}
              {flows.length === 0 && <option value="">请先在问卷中心提交答卷</option>}
            </select>

            {flow && (
              <>
                <span
                  className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-xs font-semibold ${
                    isConfirmed
                      ? 'border-emerald-300 bg-emerald-50 text-emerald-800'
                      : 'border-amber-300 bg-amber-50 text-amber-800'
                  }`}
                >
                  {isConfirmed ? <Lock className="h-3 w-3" /> : <Unlock className="h-3 w-3" />}
                  {isConfirmed ? 'confirmed 已锁定' : 'draft 草稿'}
                </span>
                <span className="rounded border border-line bg-slate-50 px-2 py-0.5 font-mono text-xs text-slate-700">
                  v{flow.version}
                </span>
                <span className="rounded border border-line bg-slate-50 px-2 py-0.5 text-xs text-slate-700">
                  第 {flow.confirm_round} 轮确认
                </span>
                <span className="font-mono text-[11px] text-slate-500">
                  {saveState === 'saving'
                    ? '保存中...'
                    : saveState === 'dirty'
                      ? '待保存(600ms防抖)...'
                      : saveState === 'saved'
                        ? '已自动保存'
                        : saveState === 'error'
                          ? '保存失败'
                          : ''}
                </span>
              </>
            )}
          </div>

          {flow && (
            <div className="flex flex-wrap items-center gap-1.5">
              {!isConfirmed && (
                <button
                  type="button"
                  onClick={handleAddNode}
                  className="studio-btn studio-btn-secondary h-8 text-xs"
                >
                  <Plus className="h-3.5 w-3.5" />
                  新增节点
                </button>
              )}
              <button
                type="button"
                onClick={() => void openHistoryModal()}
                className="studio-btn studio-btn-secondary h-8 text-xs"
              >
                <History className="h-3.5 w-3.5" />
                版本历史与 Diff
              </button>
              {isConfirmed ? (
                <>
                  <button
                    type="button"
                    onClick={() => setFrozenOpen(true)}
                    className="studio-btn studio-btn-secondary h-8 text-xs"
                  >
                    <FileJson className="h-3.5 w-3.5" />
                    冻结包 JSON
                  </button>
                  <button
                    type="button"
                    disabled={busyAction === 'unlock'}
                    onClick={() => void handleUnlock()}
                    className="studio-btn studio-btn-amber h-8 text-xs font-semibold"
                  >
                    <Unlock className="h-3.5 w-3.5" />
                    {busyAction === 'unlock' ? '解锁中...' : '解锁编辑（退回 draft）'}
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  disabled={busyAction === 'confirm'}
                  onClick={() => void handleConfirm()}
                  className="studio-btn studio-btn-emerald h-8 text-xs font-semibold"
                >
                  <ShieldCheck className="h-3.5 w-3.5" />
                  {busyAction === 'confirm' ? '预检并锁定中...' : '确认锁定'}
                </button>
              )}
            </div>
          )}
        </div>

        {/* Confirmed Apple System Green Banner */}
        {flow && isConfirmed && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-[14px] border border-[#248a3d]/22 bg-[#34c759]/[0.09] px-4 py-2.5 text-xs text-[#124d22]">
            <div className="flex flex-wrap items-center gap-2">
              <CheckCircle2 className="h-4 w-4 shrink-0 text-[#248a3d]" />
              <span className="font-semibold">画布已只读锁定 · 第 {flow.confirm_round} 轮确认</span>
              <span className="text-[#1d7533]">
                确认人：<code className="font-mono font-semibold">{flow.confirmed_by}</code>
              </span>
              <span className="text-[#1d7533]">
                时间：<code className="font-mono">{formatTime(flow.confirmed_at)}</code>
              </span>
              <button
                type="button"
                onClick={async () => {
                  if (flow.snapshot_hash && (await copyToClipboard(flow.snapshot_hash))) {
                    pushToast('info', '已复制完整 snapshot_hash', flow.snapshot_hash);
                  }
                }}
                className="inline-flex items-center gap-1 rounded-full border border-[#248a3d]/25 bg-white/90 px-2.5 py-0.5 font-mono text-[11px] text-[#1d7533] transition-colors hover:bg-white"
                title={flow.snapshot_hash || ''}
              >
                hash: {shortHash(flow.snapshot_hash, 12)}
                <Copy className="h-3 w-3" />
              </button>
            </div>
            <span className="text-[11px] text-[#1d7533]">
              当前状态可安全生成代码；修改请先点击「解锁编辑」。
            </span>
          </div>
        )}

        <ErrorBanner
          error={flowError}
          onDismiss={() => setFlowError(null)}
          action={
            conflictDetected && flow ? (
              <button
                type="button"
                onClick={() => void loadFlowDetail(flow.id)}
                className="studio-btn studio-btn-danger h-7 px-2.5 text-[11px]"
              >
                <RefreshCw className="h-3 w-3" />
                加载最新
              </button>
            ) : undefined
          }
        />
      </div>

      {/* Main Split Workspace (65% Canvas / 35% Right Panel) */}
      {!flow ? (
        <div className="rounded-lg border border-dashed border-slate-300 bg-white p-14 text-center text-sm text-slate-500">
          暂无流程图数据。请前往「问卷中心」填写并提交一份问卷以自动生成初始流程图。
        </div>
      ) : (
        <div className="grid gap-3 lg:grid-cols-12">
          {/* Left: ReactFlow Canvas */}
          <div className="relative h-[640px] lg:col-span-8 rounded-[18px] border border-line bg-[#fbfbfd] shadow-apple overflow-hidden">
            {/* Batch Edit Floating Frosted Toolbar */}
            {!isConfirmed && selectedNodes.length >= 2 && (
              <div className="apple-vibrancy absolute left-3 right-3 top-3 z-20 rounded-[14px] border border-[#0071e3]/25 p-2.5 shadow-apple-lg">
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <span className="inline-flex items-center gap-1 rounded-full bg-[#0071e3] px-2.5 py-1 text-[11px] font-semibold text-white">
                    <Layers className="h-3 w-3" />
                    批量圈改已选 {selectedNodes.length} 个节点
                  </span>
                  <input
                    type="text"
                    placeholder="label 前缀"
                    value={batchPrefix}
                    onChange={(e) => setBatchPrefix(e.target.value)}
                    className="studio-input h-7 w-28 py-0 text-[11px]"
                  />
                  <select
                    value={batchType}
                    onChange={(e) => setBatchType(e.target.value as '' | FlowNodeType)}
                    className="studio-select h-7 w-28 py-0 text-[11px]"
                  >
                    <option value="">type(不变)</option>
                    {NODE_TYPE_OPTIONS.map((o) => (
                      <option key={o.value} value={o.value}>
                        {o.value}
                      </option>
                    ))}
                  </select>
                  <input
                    type="text"
                    placeholder="pin (如 GPIO6)"
                    value={batchPin}
                    onChange={(e) => setBatchPin(e.target.value)}
                    className="studio-input h-7 w-24 py-0 font-mono text-[11px]"
                  />
                  <input
                    type="number"
                    placeholder="interval(ms)"
                    value={batchInterval}
                    onChange={(e) => setBatchInterval(e.target.value)}
                    className="studio-input h-7 w-24 py-0 font-mono text-[11px]"
                  />
                  <select
                    value={batchOnError}
                    onChange={(e) => setBatchOnError(e.target.value)}
                    className="studio-select h-7 w-36 py-0 text-[11px]"
                  >
                    <option value="">on_error(不变)</option>
                    {ERROR_POLICY_OPTIONS.filter((o) => o.value).map((o) => (
                      <option key={o.value} value={o.value}>
                        {o.value}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    onClick={handleBatchApply}
                    className="studio-btn studio-btn-primary h-7 px-2.5 text-[11px]"
                  >
                    应用圈改
                  </button>
                </div>
              </div>
            )}

            <div className="apple-vibrancy pointer-events-none absolute bottom-3 left-3 z-10 rounded-full border border-black/[0.07] px-3 py-1 text-[10.5px] text-[#636366] shadow-sm">
              {isConfirmed
                ? '只读锁定态：拖拽 / 连线 / 删除 / 框选已全部禁用'
                : '左键框选多节点圈改 · 中/右键拖拽平移 · 双击连线改标签 · Backspace 删除'}
            </div>

            <ReactFlow
              nodes={rfNodes}
              edges={rfEdges}
              nodeTypes={nodeTypes}
              onNodesChange={onNodesChange}
              onEdgesChange={onEdgesChange}
              onNodeDragStop={onNodeDragStop}
              onConnect={onConnect}
              onEdgeDoubleClick={onEdgeDoubleClick}
              nodesDraggable={!isConfirmed}
              nodesConnectable={!isConfirmed}
              elementsSelectable={!isConfirmed}
              deleteKeyCode={isConfirmed ? null : ['Backspace', 'Delete']}
              selectionOnDrag={!isConfirmed}
              panOnDrag={isConfirmed ? true : [1, 2]}
              selectionMode={SelectionMode.Partial}
              fitView
              fitViewOptions={{ padding: 0.22 }}
              minZoom={0.35}
              maxZoom={1.8}
            >
              <Background variant={BackgroundVariant.Dots} gap={20} size={1.1} color="rgba(0,0,0,0.14)" />
              <Controls showInteractive={false} />
              <MiniMap
                pannable
                zoomable
                nodeColor={(n) => {
                  const t = (n.data as { nodeType?: FlowNodeType })?.nodeType;
                  switch (t) {
                    case 'init':
                      return '#334155';
                    case 'sensor':
                      return '#2563eb';
                    case 'logic':
                      return '#4f46e5';
                    case 'actuator':
                      return '#059669';
                    case 'output':
                      return '#0e7490';
                    case 'error_handler':
                      return '#e11d48';
                    default:
                      return '#94a3b8';
                  }
                }}
              />
            </ReactFlow>
          </div>

          {/* Right: Inspector / Code & Validation / Device Queue */}
          <div className="flex h-[640px] lg:col-span-4 flex-col rounded-lg border border-line bg-surface shadow-sm overflow-hidden">
            <div className="border-b border-line bg-slate-50/80 px-2">
              <div role="tablist" aria-label="流程图右侧工具栏" className="studio-tablist">
                <button
                  type="button"
                  role="tab"
                  id="flow-panel-inspector"
                  aria-selected={rightTab === 'inspector'}
                  onClick={() => setRightTab('inspector')}
                  className={`studio-tab inline-flex items-center gap-1.5 px-3 py-2.5 text-xs font-medium ${
                    rightTab === 'inspector' ? 'text-primary' : 'text-slate-600 hover:text-ink'
                  }`}
                >
                  <Sliders className="h-3.5 w-3.5" />
                  节点参数
                </button>
                <button
                  type="button"
                  role="tab"
                  id="flow-panel-code"
                  aria-selected={rightTab === 'code'}
                  onClick={() => setRightTab('code')}
                  className={`studio-tab inline-flex items-center gap-1.5 px-3 py-2.5 text-xs font-medium ${
                    rightTab === 'code' ? 'text-primary' : 'text-slate-600 hover:text-ink'
                  }`}
                >
                  <Code2 className="h-3.5 w-3.5" />
                  代码与校验
                </button>
                <button
                  type="button"
                  role="tab"
                  id="flow-panel-device"
                  aria-selected={rightTab === 'device'}
                  onClick={() => setRightTab('device')}
                  className={`studio-tab inline-flex items-center gap-1.5 px-3 py-2.5 text-xs font-medium ${
                    rightTab === 'device' ? 'text-primary' : 'text-slate-600 hover:text-ink'
                  }`}
                >
                  <Terminal className="h-3.5 w-3.5" />
                  设备队列
                  {hasActiveJobs && (
                    <span className="h-1.5 w-1.5 rounded-full bg-amber-500 animate-pulse" />
                  )}
                </button>
              </div>
            </div>

            {/* Quick persistent Generate button bar above panels when on inspector? Better inside Code panel & quick action */}
            <div className="flex flex-wrap items-center gap-1.5 border-b border-line bg-slate-50/40 px-3 py-2">
              <button
                type="button"
                disabled={generating}
                onClick={() => void handleGenerateCode()}
                className="studio-btn studio-btn-primary h-7 flex-1 text-xs"
                title={
                  isConfirmed
                    ? '使用当前冻结 snapshot_hash 生成代码'
                    : '故意允许草稿态点击，以实测后端 HTTP 409 FLOW_NOT_CONFIRMED 门禁'
                }
              >
                <Play className="h-3 w-3" />
                {generating ? '生成中...' : '生成 MicroPython 代码'}
              </button>
              {!isConfirmed && staleHash && (
                <button
                  type="button"
                  disabled={generating}
                  onClick={() => void handleGenerateCode(staleHash)}
                  className="studio-btn studio-btn-danger h-7 px-2 text-[11px]"
                  title={`使用旧 snapshot_hash (${shortHash(staleHash, 10)}) 试生成，演示后端 409 拦截`}
                >
                  <ShieldAlert className="h-3 w-3" />
                  用旧 hash 试生成（演示 409）
                </button>
              )}
            </div>

            {/* Panel Body */}
            <div className="flex-1 overflow-y-auto p-3.5">
              {rightTab === 'inspector' && (
                <div role="tabpanel" aria-labelledby="flow-panel-inspector" className="space-y-3">
                  {!singleSelectedNode ? (
                    <div className="space-y-3 text-xs text-slate-500">
                      <div className="rounded-md border border-dashed border-slate-300 bg-slate-50 p-4 text-center">
                        {selectedNodes.length >= 2
                          ? `已选中 ${selectedNodes.length} 个节点，请使用画布顶部浮动工具栏进行批量圈改。`
                          : '点击画布中的单个节点查看或编辑其参数。'}
                      </div>
                      <div className="rounded-md border border-line bg-white p-3 space-y-1.5 text-[11px]">
                        <div className="font-semibold text-slate-700">当前流程概览</div>
                        <div className="flex justify-between">
                          <span className="text-slate-500">板卡</span>
                          <span className="font-mono text-ink">{flow.board}</span>
                        </div>
                        <div className="flex justify-between">
                          <span className="text-slate-500">节点 / 连线</span>
                          <span className="font-mono text-ink">
                            {rfNodes.length} / {rfEdges.length}
                          </span>
                        </div>
                        <div className="flex justify-between">
                          <span className="text-slate-500">问卷来源</span>
                          <span className="font-mono text-ink">
                            {flow.questionnaire_id} (r{flow.questionnaire_rev})
                          </span>
                        </div>
                        <div className="flex justify-between">
                          <span className="text-slate-500">属主</span>
                          <span className="font-mono text-ink">{flow.owner_username}</span>
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div className="space-y-3 text-xs">
                      <div className="flex items-center justify-between border-b border-line pb-2">
                        <span className="font-mono font-semibold text-ink">
                          节点 {singleSelectedNode.id}
                        </span>
                        {isConfirmed && (
                          <span className="inline-flex items-center gap-1 rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] text-emerald-700 border border-emerald-200">
                            <Lock className="h-2.5 w-2.5" />
                            只读
                          </span>
                        )}
                      </div>

                      <div className="space-y-1">
                        <label className="block text-[11px] font-medium text-slate-600">节点标签</label>
                        <input
                          type="text"
                          disabled={isConfirmed}
                          value={singleSelectedNode.data.label}
                          onChange={(e) =>
                            updateSingleNode(singleSelectedNode.id, { label: e.target.value })
                          }
                          className="studio-input text-xs py-1 disabled:bg-slate-100"
                        />
                      </div>

                      <div className="grid grid-cols-2 gap-2">
                        <div className="space-y-1">
                          <label className="block text-[11px] font-medium text-slate-600">类型</label>
                          <select
                            disabled={isConfirmed}
                            value={singleSelectedNode.data.nodeType}
                            onChange={(e) =>
                              updateSingleNode(singleSelectedNode.id, {
                                nodeType: e.target.value as FlowNodeType,
                              })
                            }
                            className="studio-select text-xs py-1 disabled:bg-slate-100"
                          >
                            {NODE_TYPE_OPTIONS.map((o) => (
                              <option key={o.value} value={o.value}>
                                {o.value}
                              </option>
                            ))}
                          </select>
                        </div>

                        <div className="space-y-1">
                          <label className="block text-[11px] font-medium text-slate-600">总线</label>
                          <select
                            disabled={isConfirmed}
                            value={singleSelectedNode.data.flowData.bus || ''}
                            onChange={(e) =>
                              updateSingleNode(singleSelectedNode.id, {
                                dataPatch: {
                                  bus: (e.target.value || undefined) as FlowNodeDTO['data']['bus'],
                                },
                              })
                            }
                            className="studio-select text-xs py-1 disabled:bg-slate-100"
                          >
                            <option value="">无 / 默认</option>
                            <option value="gpio">gpio</option>
                            <option value="i2c">i2c</option>
                            <option value="pwm">pwm</option>
                            <option value="adc">adc</option>
                          </select>
                        </div>
                      </div>

                      {(singleSelectedNode.data.nodeType === 'init' ||
                        singleSelectedNode.data.flowData.board) && (
                        <div className="space-y-1">
                          <label className="block text-[11px] font-medium text-slate-600">板卡</label>
                          <input
                            type="text"
                            disabled={isConfirmed}
                            value={singleSelectedNode.data.flowData.board || ''}
                            onChange={(e) =>
                              updateSingleNode(singleSelectedNode.id, {
                                dataPatch: { board: e.target.value },
                              })
                            }
                            className="studio-input font-mono text-xs py-1 disabled:bg-slate-100"
                          />
                        </div>
                      )}

                      {(singleSelectedNode.data.nodeType === 'sensor' ||
                        singleSelectedNode.data.nodeType === 'actuator' ||
                        singleSelectedNode.data.flowData.peripheral) && (
                        <div className="space-y-1">
                          <label className="block text-[11px] font-medium text-slate-600">外设型号</label>
                          <input
                            type="text"
                            disabled={isConfirmed}
                            value={singleSelectedNode.data.flowData.peripheral || ''}
                            onChange={(e) =>
                              updateSingleNode(singleSelectedNode.id, {
                                dataPatch: { peripheral: e.target.value },
                              })
                            }
                            className="studio-input font-mono text-xs py-1 disabled:bg-slate-100"
                          />
                        </div>
                      )}

                      {singleSelectedNode.data.flowData.bus === 'i2c' ? (
                        <div className="grid grid-cols-2 gap-2">
                          <div className="space-y-1">
                            <label className="block text-[11px] font-medium text-slate-600">SDA 引脚</label>
                            <input
                              type="number"
                              disabled={isConfirmed}
                              value={singleSelectedNode.data.flowData.sda ?? ''}
                              onChange={(e) =>
                                updateSingleNode(singleSelectedNode.id, {
                                  dataPatch: {
                                    sda: e.target.value === '' ? null : Number(e.target.value),
                                  },
                                })
                              }
                              className="studio-input font-mono text-xs py-1 disabled:bg-slate-100"
                            />
                          </div>
                          <div className="space-y-1">
                            <label className="block text-[11px] font-medium text-slate-600">SCL 引脚</label>
                            <input
                              type="number"
                              disabled={isConfirmed}
                              value={singleSelectedNode.data.flowData.scl ?? ''}
                              onChange={(e) =>
                                updateSingleNode(singleSelectedNode.id, {
                                  dataPatch: {
                                    scl: e.target.value === '' ? null : Number(e.target.value),
                                  },
                                })
                              }
                              className="studio-input font-mono text-xs py-1 disabled:bg-slate-100"
                            />
                          </div>
                        </div>
                      ) : (
                        <div className="grid grid-cols-2 gap-2">
                          <div className="space-y-1">
                            <label className="block text-[11px] font-medium text-slate-600">
                              GPIO 引脚（整数）
                            </label>
                            <input
                              type="number"
                              disabled={isConfirmed}
                              value={singleSelectedNode.data.flowData.pin ?? ''}
                              onChange={(e) =>
                                updateSingleNode(singleSelectedNode.id, {
                                  dataPatch: {
                                    pin: e.target.value === '' ? null : Number(e.target.value),
                                    pin_auto: false,
                                  },
                                })
                              }
                              className="studio-input font-mono text-xs py-1 disabled:bg-slate-100"
                            />
                          </div>
                          <div className="space-y-1">
                            <label className="block text-[11px] font-medium text-slate-600">
                              采样周期 (ms)
                            </label>
                            <input
                              type="number"
                              disabled={isConfirmed}
                              value={singleSelectedNode.data.flowData.interval ?? ''}
                              onChange={(e) =>
                                updateSingleNode(singleSelectedNode.id, {
                                  dataPatch: {
                                    interval:
                                      e.target.value === '' ? undefined : Number(e.target.value),
                                  },
                                })
                              }
                              className="studio-input font-mono text-xs py-1 disabled:bg-slate-100"
                            />
                          </div>
                        </div>
                      )}

                      {singleSelectedNode.data.flowData.bus === 'pwm' && (
                        <div className="space-y-1">
                          <label className="block text-[11px] font-medium text-slate-600">
                            PWM 频率 (Hz)
                          </label>
                          <input
                            type="number"
                            disabled={isConfirmed}
                            value={singleSelectedNode.data.flowData.freq ?? ''}
                            onChange={(e) =>
                              updateSingleNode(singleSelectedNode.id, {
                                dataPatch: {
                                  freq: e.target.value === '' ? undefined : Number(e.target.value),
                                },
                              })
                            }
                            className="studio-input font-mono text-xs py-1 disabled:bg-slate-100"
                          />
                        </div>
                      )}

                      {singleSelectedNode.data.nodeType === 'logic' && (
                        <div className="space-y-2">
                          <div className="space-y-1">
                            <label className="block text-[11px] font-medium text-slate-600">控制目标</label>
                            <textarea
                              rows={2}
                              disabled={isConfirmed}
                              value={singleSelectedNode.data.flowData.goal || ''}
                              onChange={(e) =>
                                updateSingleNode(singleSelectedNode.id, {
                                  dataPatch: { goal: e.target.value },
                                })
                              }
                              className="studio-textarea text-xs py-1 disabled:bg-slate-100"
                            />
                          </div>
                          <div className="grid grid-cols-2 gap-2">
                            <div className="space-y-1">
                              <label className="block text-[11px] font-medium text-slate-600">
                                开启阈值
                              </label>
                              <input
                                type="number"
                                disabled={isConfirmed}
                                value={singleSelectedNode.data.flowData.threshold_on ?? ''}
                                onChange={(e) =>
                                  updateSingleNode(singleSelectedNode.id, {
                                    dataPatch: {
                                      threshold_on:
                                        e.target.value === '' ? undefined : Number(e.target.value),
                                    },
                                  })
                                }
                                className="studio-input font-mono text-xs py-1 disabled:bg-slate-100"
                              />
                            </div>
                            <div className="space-y-1">
                              <label className="block text-[11px] font-medium text-slate-600">
                                关闭阈值
                              </label>
                              <input
                                type="number"
                                disabled={isConfirmed}
                                value={singleSelectedNode.data.flowData.threshold_off ?? ''}
                                onChange={(e) =>
                                  updateSingleNode(singleSelectedNode.id, {
                                    dataPatch: {
                                      threshold_off:
                                        e.target.value === '' ? undefined : Number(e.target.value),
                                    },
                                  })
                                }
                                className="studio-input font-mono text-xs py-1 disabled:bg-slate-100"
                              />
                            </div>
                          </div>
                        </div>
                      )}

                      <div className="space-y-1">
                        <label className="block text-[11px] font-medium text-slate-600">异常处理策略</label>
                        <select
                          disabled={isConfirmed}
                          value={singleSelectedNode.data.flowData.on_error || ''}
                          onChange={(e) =>
                            updateSingleNode(singleSelectedNode.id, {
                              dataPatch: { on_error: e.target.value || undefined },
                            })
                          }
                          className="studio-select text-xs py-1 disabled:bg-slate-100"
                        >
                          {ERROR_POLICY_OPTIONS.map((o) => (
                            <option key={o.value} value={o.value}>
                              {o.label}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {rightTab === 'code' && (
                <div role="tabpanel" aria-labelledby="flow-panel-code" className="space-y-3">
                  <ErrorBanner error={codeError} onDismiss={() => setCodeError(null)} />

                  {codes.length > 0 && (
                    <div className="flex items-center justify-between gap-2">
                      <select
                        aria-label="历史生成代码"
                        value={activeCodeId}
                        onChange={(e) => setActiveCodeId(e.target.value)}
                        className="studio-select h-7 py-0 font-mono text-[11px]"
                      >
                        {codes.map((c) => (
                          <option key={c.id} value={c.id}>
                            v{c.flow_version} · {c.provider}/{c.model} · {formatShortTime(c.created_at)}
                          </option>
                        ))}
                      </select>
                      {activeCode && (
                        <button
                          type="button"
                          onClick={async () => {
                            if (await copyToClipboard(activeCode.code)) {
                              pushToast('info', '已复制 MicroPython 代码');
                            }
                          }}
                          className="studio-btn studio-btn-secondary h-7 px-2 text-[11px]"
                        >
                          <Copy className="h-3 w-3" />
                          复制
                        </button>
                      )}
                    </div>
                  )}

                  {activeCode ? (
                    <>
                      {/* Validation Report Card */}
                      <div className="rounded-md border border-line bg-slate-50/80 p-2.5 space-y-2 text-[11px]">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span
                            className={`rounded border px-1.5 py-0.5 font-semibold ${
                              activeCode.syntax_ok
                                ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                                : 'border-rose-200 bg-rose-50 text-rose-700'
                            }`}
                          >
                            syntax_ok: {String(activeCode.syntax_ok)}
                          </span>
                          <span
                            className={`rounded border px-1.5 py-0.5 font-semibold ${
                              activeCode.pin_ok
                                ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                                : 'border-rose-200 bg-rose-50 text-rose-700'
                            }`}
                          >
                            pin_ok: {String(activeCode.pin_ok)}
                          </span>
                          <span className="rounded border border-line bg-white px-1.5 py-0.5 font-mono text-slate-600">
                            {formatUsd(activeCode.cost_micro_usd, 6)}
                          </span>
                        </div>
                        <div className="font-mono text-slate-500 break-all">
                          知识基线: {activeCode.board_knowledge_ref || '无固定包（空约束）'}
                        </div>
                        {activeCode.validation.pins_used.length > 0 && (
                          <div className="flex flex-wrap gap-1">
                            {activeCode.validation.pins_used.map((p, i) => (
                              <span
                                key={i}
                                className="rounded border border-blue-200 bg-blue-50 px-1.5 py-0.5 font-mono text-[10px] text-blue-800"
                              >
                                GPIO{p.pin}: {p.usage}
                              </span>
                            ))}
                          </div>
                        )}
                        {activeCode.validation.errors.length > 0 && (
                          <ul className="list-disc pl-4 text-rose-700 space-y-0.5">
                            {activeCode.validation.errors.map((e, i) => (
                              <li key={i}>{e}</li>
                            ))}
                          </ul>
                        )}
                        {activeCode.validation.warnings.length > 0 && (
                          <ul className="list-disc pl-4 text-amber-800 space-y-0.5">
                            {activeCode.validation.warnings.map((w, i) => (
                              <li key={i} className="flex items-start gap-1">
                                <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
                                <span>{w}</span>
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>

                      <button
                        type="button"
                        disabled={simulating}
                        onClick={() => void handleSimulate()}
                        className="studio-btn studio-btn-emerald w-full h-8 text-xs"
                      >
                        <Send className="h-3.5 w-3.5" />
                        {simulating ? '下发入队中...' : '模拟下发到设备'}
                      </button>

                      <pre className="max-h-[340px] overflow-auto rounded-md border border-slate-800 bg-slate-950 p-3 font-mono text-[11px] leading-relaxed text-slate-100 whitespace-pre">
                        {activeCode.code}
                      </pre>
                    </>
                  ) : (
                    <div className="rounded-md border border-dashed border-slate-300 bg-slate-50 p-6 text-center text-xs text-slate-500">
                      点击上方「生成 MicroPython 代码」。草稿态点击可实测后端 <code className="font-mono">409</code> 门禁。
                    </div>
                  )}
                </div>
              )}

              {rightTab === 'device' && (
                <div role="tabpanel" aria-labelledby="flow-panel-device" className="space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-slate-700">
                      并发任务队列 ({jobs.length})
                    </span>
                    <button
                      type="button"
                      onClick={() => void refreshJobs()}
                      className="studio-btn studio-btn-secondary h-7 px-2 text-[11px]"
                    >
                      <RefreshCw className="h-3 w-3" />
                      刷新
                    </button>
                  </div>

                  <ErrorBanner error={jobsError} onDismiss={() => setJobsError(null)} />

                  <div className="max-h-44 space-y-1.5 overflow-y-auto pr-0.5">
                    {jobs.length === 0 ? (
                      <div className="rounded border border-dashed border-slate-300 p-4 text-center text-xs text-slate-400">
                        暂无模拟设备任务
                      </div>
                    ) : (
                      jobs.map((j) => {
                        const badge = JOB_STATUS_BADGE[j.status];
                        const isSel = j.id === selectedJobId;
                        return (
                          <button
                            key={j.id}
                            type="button"
                            onClick={() => setSelectedJobId(j.id)}
                            className={`flex w-full items-center justify-between gap-2 rounded-md border px-2.5 py-2 text-left text-[11px] transition-colors ${
                              isSel
                                ? 'border-blue-400 bg-blue-50/70'
                                : 'border-line bg-white hover:bg-slate-50'
                            }`}
                          >
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5">
                                <span className="font-mono font-semibold text-ink">
                                  {j.username}
                                </span>
                                {j.is_mine && (
                                  <span className="rounded bg-blue-100 px-1 py-0 text-[9px] text-blue-700">
                                    我
                                  </span>
                                )}
                                <span className="font-mono text-slate-500">{j.board}</span>
                              </div>
                              <div className="font-mono text-[10px] text-slate-400 truncate">
                                {j.id} · {formatShortTime(j.created_at)}
                              </div>
                            </div>
                            <span
                              className={`shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-medium ${badge.cls}`}
                            >
                              {badge.label}
                            </span>
                          </button>
                        );
                      })
                    )}
                  </div>

                  {/* Terminal Logs */}
                  {selectedJobSummary && (
                    <div className="space-y-1.5">
                      <div className="text-[11px] font-semibold text-slate-700">
                        串口模拟终端 · {selectedJobSummary.id}
                      </div>
                      {!selectedJobSummary.is_mine && user.role !== 'B' ? (
                        <div className="flex items-center gap-2 rounded-md border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
                          <Lock className="h-4 w-4 shrink-0 text-amber-600" />
                          <span>
                            他人任务（用户名已脱敏为 <code className="font-mono">{selectedJobSummary.username}</code>），A 角色仅可查看并发队列状态，无权查看日志与源码。
                          </span>
                        </div>
                      ) : (
                        <div className="max-h-[290px] overflow-y-auto rounded-md border border-slate-800 bg-slate-950 p-3 font-mono text-[11px] leading-relaxed space-y-1">
                          {selectedJobDetail?.logs && selectedJobDetail.logs.length > 0 ? (
                            selectedJobDetail.logs.map((entry, idx) => (
                              <div key={idx} className="break-words">
                                <span className="text-slate-500 mr-1.5">
                                  [{formatShortTime(entry.ts)}]
                                </span>
                                <span className={`font-semibold mr-1.5 ${LOG_LEVEL_STYLE[entry.level]}`}>
                                  [{entry.level}]
                                </span>
                                <span className="text-slate-400 mr-1.5">({entry.stage})</span>
                                <span className="text-slate-100">{entry.message}</span>
                              </div>
                            ))
                          ) : (
                            <div className="text-slate-500">等待模拟设备输出日志...</div>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Edge Label Edit Modal */}
      <Modal
        open={!!editingEdge}
        onClose={() => setEditingEdge(null)}
        title="编辑连线标签"
        size="sm"
        footer={
          <>
            <button
              type="button"
              onClick={() => setEditingEdge(null)}
              className="studio-btn studio-btn-secondary"
            >
              取消
            </button>
            <button type="submit" form="edge-label-form" className="studio-btn studio-btn-primary">
              保存标签
            </button>
          </>
        }
      >
        <form id="edge-label-form" onSubmit={handleSaveEdgeLabel} className="space-y-2">
          <label htmlFor="edge-label-input" className="block text-xs font-medium text-slate-700">
            连线条件 / 说明
          </label>
          <input
            id="edge-label-input"
            type="text"
            autoFocus
            value={editingEdge?.label ?? ''}
            onChange={(e) =>
              setEditingEdge((prev) => (prev ? { ...prev, label: e.target.value } : prev))
            }
            placeholder="例如：采样正常 / 超时重试"
            className="studio-input text-sm"
          />
        </form>
      </Modal>

      {/* Frozen Package JSON Modal */}
      <Modal
        open={frozenOpen}
        onClose={() => setFrozenOpen(false)}
        title="冻结包 JSON（代码生成唯一合法输入）"
        subtitle={
          flow?.snapshot_hash ? `snapshot_hash: ${flow.snapshot_hash}` : undefined
        }
        size="xl"
        footer={
          <>
            <button
              type="button"
              onClick={async () => {
                if (
                  flow?.frozen_package &&
                  (await copyToClipboard(JSON.stringify(flow.frozen_package, null, 2)))
                ) {
                  pushToast('info', '已复制冻结包 JSON');
                }
              }}
              className="studio-btn studio-btn-secondary"
            >
              <Copy className="h-3.5 w-3.5" />
              复制 JSON
            </button>
            <button
              type="button"
              onClick={() => setFrozenOpen(false)}
              className="studio-btn studio-btn-primary"
            >
              关闭
            </button>
          </>
        }
      >
        <pre className="max-h-[65vh] overflow-auto rounded-md border border-slate-800 bg-slate-950 p-4 font-mono text-xs text-slate-100">
          {flow?.frozen_package
            ? JSON.stringify(flow.frozen_package, null, 2)
            : '当前无冻结包'}
        </pre>
      </Modal>

      {/* Version History & Diff Modal */}
      <Modal
        open={historyOpen}
        onClose={() => setHistoryOpen(false)}
        title={`流程图版本历史与 Diff · ${flow?.title ?? ''}`}
        size="xl"
        footer={
          <button
            type="button"
            onClick={() => setHistoryOpen(false)}
            className="studio-btn studio-btn-secondary"
          >
            关闭
          </button>
        }
      >
        <div className="space-y-4">
          <ErrorBanner error={historyError} onDismiss={() => setHistoryError(null)} />

          <div tabIndex={0} role="region" aria-label="流程图版本记录" className="table-wrapper max-h-60">
            <table className="studio-table">
              <thead>
                <tr>
                  <th scope="col">Version</th>
                  <th scope="col">事件</th>
                  <th scope="col">状态</th>
                  <th scope="col">Snapshot Hash</th>
                  <th scope="col">操作人</th>
                  <th scope="col">时间</th>
                </tr>
              </thead>
              <tbody>
                {versions.map((v) => (
                  <tr key={v.version}>
                    <th scope="row" className="font-mono">v{v.version}</th>
                    <td className="font-mono text-xs">{v.event_type}</td>
                    <td>
                      <span
                        className={`rounded border px-1.5 py-0.5 text-[11px] font-medium ${
                          v.status === 'confirmed'
                            ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                            : 'border-amber-200 bg-amber-50 text-amber-800'
                        }`}
                      >
                        {v.status}
                      </span>
                    </td>
                    <td className="font-mono text-[11px] text-slate-600">
                      {shortHash(v.snapshot_hash, 12)}
                    </td>
                    <td className="font-mono text-xs">{v.actor_name}</td>
                    <td className="font-mono text-[11px] text-slate-500">
                      {formatTime(v.created_at)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {versions.length >= 2 && flow && (
            <div className="space-y-3 border-t border-line pt-3">
              <div className="flex flex-wrap items-center gap-2">
                <GitCompare className="h-4 w-4 text-primary" />
                <span className="text-xs font-semibold text-ink">版本对比</span>
                <select
                  aria-label="起始版本"
                  value={diffFrom}
                  onChange={(e) => setDiffFrom(Number(e.target.value))}
                  className="studio-select h-8 w-24 py-0 font-mono text-xs"
                >
                  {versions.map((v) => (
                    <option key={v.version} value={v.version}>
                      v{v.version}
                    </option>
                  ))}
                </select>
                <span className="text-xs text-slate-400">→</span>
                <select
                  aria-label="目标版本"
                  value={diffTo}
                  onChange={(e) => setDiffTo(Number(e.target.value))}
                  className="studio-select h-8 w-24 py-0 font-mono text-xs"
                >
                  {versions.map((v) => (
                    <option key={v.version} value={v.version}>
                      v{v.version}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  disabled={diffLoading}
                  onClick={() => void runFlowDiff(flow.id, diffFrom, diffTo)}
                  className="studio-btn studio-btn-primary h-8 text-xs"
                >
                  {diffLoading ? '对比中...' : '对比'}
                </button>
              </div>

              {diffData && (
                <div className="grid gap-3 sm:grid-cols-2 text-xs">
                  <div className="rounded border border-emerald-200 bg-emerald-50 p-2.5">
                    <div className="font-semibold text-emerald-800">
                      新增节点 ({diffData.added_nodes.length}) / 新增连线 ({diffData.added_edges.length})
                    </div>
                    <div className="mt-1 font-mono text-[11px] text-emerald-900 space-y-0.5">
                      {diffData.added_nodes.map((id) => <div key={id}>+ 节点 {id}</div>)}
                      {diffData.added_edges.map((id) => <div key={id}>+ 连线 {id}</div>)}
                      {diffData.added_nodes.length === 0 && diffData.added_edges.length === 0 && (
                        <div className="opacity-70">无</div>
                      )}
                    </div>
                  </div>
                  <div className="rounded border border-rose-200 bg-rose-50 p-2.5">
                    <div className="font-semibold text-rose-800">
                      移除节点 ({diffData.removed_nodes.length}) / 移除连线 ({diffData.removed_edges.length})
                    </div>
                    <div className="mt-1 font-mono text-[11px] text-rose-900 space-y-0.5">
                      {diffData.removed_nodes.map((id) => <div key={id}>- 节点 {id}</div>)}
                      {diffData.removed_edges.map((id) => <div key={id}>- 连线 {id}</div>)}
                      {diffData.removed_nodes.length === 0 && diffData.removed_edges.length === 0 && (
                        <div className="opacity-70">无</div>
                      )}
                    </div>
                  </div>
                  <div className="sm:col-span-2 rounded border border-amber-200 bg-amber-50 p-2.5">
                    <div className="font-semibold text-amber-800">
                      变更节点 ({diffData.modified_nodes.length})
                    </div>
                    {diffData.modified_nodes.length === 0 ? (
                      <div className="mt-1 text-[11px] text-amber-700/70">无</div>
                    ) : (
                      <ul className="mt-1 space-y-1 text-[11px] text-amber-950">
                        {diffData.modified_nodes.map((m) => (
                          <li key={m.id}>
                            <span className="font-mono font-semibold">{m.id}</span> ({m.label})：
                            {m.changes.join('；')}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </Modal>
    </div>
  );
}
