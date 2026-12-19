import { Handle, Position, type Node, type NodeProps } from '@xyflow/react';
import {
  AlertTriangle,
  Cpu,
  Gauge,
  GitBranch,
  Power,
  ShieldAlert,
  Terminal,
} from 'lucide-react';
import type { FlowNodeDataDTO, FlowNodeType } from '../../types/api';

export interface StudioNodeData extends Record<string, unknown> {
  nodeType: FlowNodeType;
  label: string;
  flowData: FlowNodeDataDTO;
  hasError?: boolean;
  errorMessage?: string;
}

export type StudioFlowNode = Node<StudioNodeData, 'studioNode'>;

const TYPE_META: Record<
  FlowNodeType,
  { iconBg: string; iconColor: string; dotColor: string; title: string; Icon: typeof Cpu }
> = {
  init: {
    iconBg: 'bg-[#1d1d1f]/[0.08]',
    iconColor: 'text-[#1d1d1f]',
    dotColor: 'bg-[#1d1d1f]',
    title: '初始化',
    Icon: Cpu,
  },
  sensor: {
    iconBg: 'bg-[#0071e3]/12',
    iconColor: 'text-[#0071e3]',
    dotColor: 'bg-[#0071e3]',
    title: '传感器',
    Icon: Gauge,
  },
  logic: {
    iconBg: 'bg-[#5856d6]/12',
    iconColor: 'text-[#5856d6]',
    dotColor: 'bg-[#5856d6]',
    title: '控制逻辑',
    Icon: GitBranch,
  },
  actuator: {
    iconBg: 'bg-[#248a3d]/12',
    iconColor: 'text-[#1d7533]',
    dotColor: 'bg-[#34c759]',
    title: '执行器',
    Icon: Power,
  },
  output: {
    iconBg: 'bg-[#007aff]/10',
    iconColor: 'text-[#0062c4]',
    dotColor: 'bg-[#30b0c7]',
    title: '状态输出',
    Icon: Terminal,
  },
  error_handler: {
    iconBg: 'bg-[#ff3b30]/10',
    iconColor: 'text-[#d70015]',
    dotColor: 'bg-[#ff3b30]',
    title: '异常保护',
    Icon: ShieldAlert,
  },
};

export function FlowNode({ data, selected }: NodeProps<StudioFlowNode>) {
  const meta = TYPE_META[data.nodeType] || TYPE_META.logic;
  const Icon = meta.Icon;
  const d = data.flowData || {};

  let pinBadge: string | null = null;
  if (
    d.bus === 'i2c' ||
    (d.sda !== undefined && d.sda !== null && d.scl !== undefined && d.scl !== null)
  ) {
    pinBadge = `SDA ${d.sda ?? '?'} · SCL ${d.scl ?? '?'}`;
  } else if (d.pin !== undefined && d.pin !== null) {
    pinBadge = `GPIO${d.pin}`;
  }

  return (
    <div
      className={`min-w-[212px] max-w-[252px] rounded-[16px] bg-white/95 text-ink backdrop-blur-md transition-all duration-150 ${
        data.hasError
          ? 'border border-[#d70015] ring-2 ring-[#d70015]/25 shadow-[0_6px_20px_-6px_rgba(215,0,21,0.22)]'
          : selected
            ? 'border border-[#0071e3] ring-[3px] ring-[#0071e3]/20 shadow-[0_8px_24px_-6px_rgba(0,113,227,0.22)]'
            : 'border border-black/[0.09] shadow-[0_1px_2px_rgba(0,0,0,0.04),0_6px_18px_-6px_rgba(0,0,0,0.08)] hover:border-black/[0.16]'
      }`}
    >
      <Handle
        type="target"
        position={Position.Left}
        className="!h-2.5 !w-2.5 !border-2 !border-white !bg-[#8e8e93] transition-colors hover:!bg-[#0071e3]"
      />

      {/* Restrained Apple-style node header (tinted squircle icon + clean label, zero loud bar) */}
      <div className="flex items-center justify-between gap-2 border-b border-black/[0.05] px-3 py-2">
        <div className="flex items-center gap-2 min-w-0">
          <div
            className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-[7px] ${meta.iconBg} ${meta.iconColor}`}
          >
            <Icon className="h-3.5 w-3.5 stroke-[2]" />
          </div>
          <span className="text-[11px] font-semibold tracking-[-0.01em] text-[#48484a]">
            {meta.title}
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          {d.bus && (
            <span className="rounded-full bg-black/[0.05] px-2 py-0.5 font-mono text-[9.5px] font-semibold uppercase text-[#48484a]">
              {d.bus}
            </span>
          )}
          <span className={`h-1.5 w-1.5 rounded-full ${meta.dotColor}`} />
        </div>
      </div>

      <div className="space-y-1.5 px-3 py-2">
        <div className="text-[12.5px] font-semibold leading-snug tracking-[-0.012em] text-ink break-words">
          {data.label || '未命名节点'}
        </div>

        {(d.board || d.peripheral) && (
          <div className="truncate font-mono text-[11px] text-[#636366]">
            {d.board ? `板卡 ${d.board}` : d.peripheral}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-1.5">
          {pinBadge && (
            <span className="inline-flex items-center rounded-full border border-black/[0.07] bg-[#f5f5f7] px-2 py-0.5 font-mono text-[10.5px] font-semibold text-ink">
              {pinBadge}
            </span>
          )}
          {d.pin_auto && (
            <span
              title="自动分配的空闲引脚，可在右侧面板修改"
              className="inline-flex items-center rounded-full bg-[#ff9500]/12 px-2 py-0.5 text-[10px] font-medium text-[#9a4500]"
            >
              自动分配
            </span>
          )}
          {d.interval !== undefined && (
            <span className="rounded-full bg-[#0071e3]/10 px-2 py-0.5 font-mono text-[10.5px] font-medium text-[#0071e3]">
              {d.interval}ms
            </span>
          )}
          {d.freq !== undefined && (
            <span className="rounded-full bg-[#248a3d]/10 px-2 py-0.5 font-mono text-[10.5px] font-medium text-[#1d7533]">
              {d.freq}Hz
            </span>
          )}
        </div>

        {d.goal && (
          <div className="line-clamp-2 rounded-[9px] bg-[#f5f5f7] px-2 py-1.5 text-[10.5px] leading-relaxed text-[#48484a]">
            {d.goal}
          </div>
        )}

        {d.on_error && (
          <div className="truncate font-mono text-[10px] text-[#636366]">
            异常策略 · {d.on_error}
          </div>
        )}

        {data.hasError && data.errorMessage && (
          <div className="flex items-start gap-1.5 rounded-[10px] border border-[#d70015]/20 bg-[#ff3b30]/[0.07] px-2 py-1.5 text-[10.5px] text-[#b80012]">
            <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0 text-[#d70015]" />
            <span className="break-words">{data.errorMessage}</span>
          </div>
        )}
      </div>

      <Handle
        type="source"
        position={Position.Right}
        className="!h-2.5 !w-2.5 !border-2 !border-white !bg-[#8e8e93] transition-colors hover:!bg-[#0071e3]"
      />
    </div>
  );
}
