import { Cpu, LogOut } from 'lucide-react';
import type { ModelOptionDTO, UserDTO } from '../types/api';
import { formatUsd } from '../lib/format';

interface TopBarProps {
  user: UserDTO;
  models: ModelOptionDTO[];
  selectedModelKey: string;
  onSelectModel: (key: string) => void;
  onLogout: () => void;
  navSlot?: React.ReactNode;
}

export function TopBar({
  user,
  models,
  selectedModelKey,
  onSelectModel,
  onLogout,
  navSlot,
}: TopBarProps) {
  const ratio =
    user.quota_micro_usd > 0
      ? Math.min(100, Math.round((user.used_micro_usd / user.quota_micro_usd) * 1000) / 10)
      : 100;
  const barColor =
    ratio >= 95 ? 'bg-[#d70015]' : ratio >= 75 ? 'bg-[#ff9500]' : 'bg-[#0071e3]';

  return (
    <header className="apple-vibrancy sticky top-0 z-30 border-b border-black/[0.07]">
      <div className="mx-auto flex max-w-[1600px] flex-wrap items-center justify-between gap-x-3 gap-y-2 px-4 py-2.5 sm:px-6 lg:flex-nowrap lg:py-0 lg:min-h-[60px]">
        {/* Left: Cupertino Brand Mark */}
        <div className="order-1 flex items-center gap-2.5 min-w-0 shrink-0">
          <div
            className="flex h-8 w-8 items-center justify-center rounded-[9px] bg-gradient-to-b from-[#2c2c2e] to-[#141416] text-white"
            style={{
              boxShadow:
                'inset 0 1px 0 rgba(255,255,255,0.2), 0 2px 6px rgba(0,0,0,0.22)',
            }}
          >
            <Cpu className="h-4 w-4 stroke-[1.8]" />
          </div>
          <div className="leading-tight">
            <div className="text-[14px] font-semibold tracking-[-0.02em] text-ink">
              MicroPython AI
            </div>
            <div className="hidden text-[11px] text-[#636366] xl:block">
              ESP32-S3 · RP2040 Studio
            </div>
          </div>
        </div>

        {/* Center: macOS Segmented Navigation (single DOM instance, responsive order) */}
        {navSlot && (
          <div className="order-3 flex w-full items-center justify-center border-t border-black/[0.05] pt-2 lg:order-2 lg:w-auto lg:border-t-0 lg:pt-0">
            {navSlot}
          </div>
        )}

        {/* Right: Compact Model Selector, Quota & Identity */}
        <div className="order-2 flex shrink-0 items-center gap-2 lg:order-3">
          <div className="hidden md:flex items-center">
            <label htmlFor="global-model-select" className="sr-only">
              全局模型切换
            </label>
            <select
              id="global-model-select"
              name="global_model"
              value={selectedModelKey}
              onChange={(e) => onSelectModel(e.target.value)}
              className="studio-select min-h-[34px] w-[168px] xl:w-[196px] rounded-full border-black/[0.1] bg-white/90 py-1 pl-3 pr-7 font-mono text-[12px] shadow-[0_1px_2px_rgba(0,0,0,0.03)]"
            >
              {models.map((m) => {
                const key = `${m.provider}::${m.model}`;
                return (
                  <option key={key} value={key} disabled={!m.available}>
                    {m.display_name || `${m.provider}/${m.model}`}{' '}
                    {m.available ? (m.is_mock ? '[Mock]' : '[可用]') : '[未配置]'}
                  </option>
                );
              })}
              {models.length === 0 && <option value="">加载模型中...</option>}
            </select>
          </div>

          {/* Quota Progress Pill */}
          <div className="hidden 2xl:flex flex-col w-32 shrink-0 rounded-[10px] border border-black/[0.07] bg-white/80 px-2.5 py-1">
            <div className="flex items-center justify-between font-mono text-[10px] text-[#636366]">
              <span>配额</span>
              <span>
                {formatUsd(user.used_micro_usd, 3)} / {formatUsd(user.quota_micro_usd, 1)}
              </span>
            </div>
            <div className="mt-1 h-1 w-full overflow-hidden rounded-full bg-black/[0.08]">
              <div
                className={`h-full rounded-full transition-all duration-300 ${barColor}`}
                style={{ width: `${Math.min(100, ratio)}%` }}
              />
            </div>
          </div>

          {/* User Identity Pill */}
          <div className="flex shrink-0 items-center gap-2 whitespace-nowrap rounded-full border border-black/[0.08] bg-white/90 py-1 pl-1.5 pr-3 shadow-[0_1px_2px_rgba(0,0,0,0.03)]">
            <span
              className={`inline-flex shrink-0 items-center whitespace-nowrap rounded-full px-2 py-0.5 font-mono text-[11px] font-semibold ${
                user.role === 'B'
                  ? 'bg-[#248a3d]/12 text-[#1d7533]'
                  : 'bg-[#0071e3]/12 text-[#0071e3]'
              }`}
            >
              Role {user.role}
            </span>
            <span className="max-w-[120px] truncate font-mono text-[12px] font-medium text-ink">
              {user.username}
            </span>
          </div>

          <button
            type="button"
            onClick={onLogout}
            className="studio-btn studio-btn-secondary min-h-[34px] shrink-0 rounded-full px-3 py-1 text-[12px]"
            title="退出当前会话"
          >
            <LogOut className="h-3.5 w-3.5 text-[#636366]" />
            <span className="hidden sm:inline">退出</span>
          </button>
        </div>
      </div>

      {/* Mobile Model Selector */}
      <div className="flex items-center gap-2 border-t border-black/[0.05] bg-white/60 px-4 py-1.5 md:hidden">
        <label
          htmlFor="global-model-select-mobile"
          className="text-[11px] font-medium text-[#636366] whitespace-nowrap"
        >
          模型
        </label>
        <select
          id="global-model-select-mobile"
          name="global_model_mobile"
          value={selectedModelKey}
          onChange={(e) => onSelectModel(e.target.value)}
          className="studio-select min-h-[30px] py-0.5 font-mono text-xs"
        >
          {models.map((m) => {
            const key = `${m.provider}::${m.model}`;
            return (
              <option key={key} value={key} disabled={!m.available}>
                {m.display_name || `${m.provider}/${m.model}`} {m.available ? '' : '[未配置]'}
              </option>
            );
          })}
        </select>
      </div>
    </header>
  );
}
