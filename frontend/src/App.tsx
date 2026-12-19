import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ClipboardList,
  Database,
  Receipt,
  Search,
  Shield,
  ShieldAlert,
  Workflow,
} from 'lucide-react';
import { api, getToken, setToken, setUnauthorizedHandler } from './lib/api';
import type { FlowDetailDTO, LoginResponse, ModelOptionDTO, UserDTO } from './types/api';
import { LoginScreen } from './components/LoginScreen';
import { TopBar } from './components/TopBar';
import { ChatRagTab } from './components/tabs/ChatRagTab';
import { KnowledgeTab } from './components/tabs/KnowledgeTab';
import { QuizTab } from './components/tabs/QuizTab';
import { FlowCodeTab } from './components/tabs/FlowCodeTab';
import { BillingTab } from './components/tabs/BillingTab';
import { AdminAuditTab } from './components/tabs/AdminAuditTab';
import { ToastProvider, useToast } from './components/ui/Toast';

type TabKey = 'chat' | 'knowledge' | 'quiz' | 'flow' | 'billing' | 'admin';

function StudioApp() {
  const { pushToast } = useToast();
  const [user, setUser] = useState<UserDTO | null>(null);
  const [booting, setBooting] = useState(true);
  const [sessionNotice, setSessionNotice] = useState<string | null>(null);

  const [activeTab, setActiveTab] = useState<TabKey>('chat');
  const [models, setModels] = useState<ModelOptionDTO[]>([]);
  const [selectedModelKey, setSelectedModelKey] = useState<string>('');
  const [incomingFlow, setIncomingFlow] = useState<FlowDetailDTO | null>(null);

  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    setUnauthorizedHandler((err) => {
      setToken(null);
      setUser(null);
      setSessionNotice(`HTTP 401：${err.message}`);
    });
    return () => setUnauthorizedHandler(null);
  }, []);

  const loadModels = useCallback(async () => {
    try {
      const res = await api.listModels();
      setModels(res.items);
      setSelectedModelKey((cur) => {
        if (cur && res.items.some((m) => `${m.provider}::${m.model}` === cur && m.available)) {
          return cur;
        }
        const preferred =
          res.items.find((m) => m.available && !m.is_mock) ||
          res.items.find((m) => m.available) ||
          res.items[0];
        return preferred ? `${preferred.provider}::${preferred.model}` : '';
      });
    } catch {
      // ignore if unauthorized
    }
  }, []);

  const refreshMe = useCallback(async () => {
    try {
      const me = await api.me();
      setUser(me);
    } catch {
      // handled by unauthorizedHandler if 401
    }
  }, []);

  useEffect(() => {
    const token = getToken();
    if (!token) {
      setBooting(false);
      return;
    }
    api
      .me()
      .then((me) => {
        setUser(me);
        void loadModels();
      })
      .catch(() => {
        setToken(null);
      })
      .finally(() => setBooting(false));
  }, [loadModels]);

  const handleLoginSuccess = (res: LoginResponse) => {
    setToken(res.token);
    setUser(res.user);
    setSessionNotice(null);
    setActiveTab('chat');
    void loadModels();
    pushToast('success', `欢迎回来，${res.user.username}`, `当前身份：Role ${res.user.role}`);
  };

  const handleLogout = async () => {
    try {
      await api.logout();
    } catch {
      // clear local session regardless
    }
    setToken(null);
    setUser(null);
    setIncomingFlow(null);
    setSessionNotice(null);
  };

  const selectedModel = useMemo(() => {
    if (!selectedModelKey) return models.find((m) => m.available) || null;
    return models.find((m) => `${m.provider}::${m.model}` === selectedModelKey) || null;
  }, [models, selectedModelKey]);

  const tabs = useMemo(
    () => [
      { key: 'chat' as TabKey, label: '检索问答', Icon: Search },
      { key: 'knowledge' as TabKey, label: '知识库', Icon: Database },
      { key: 'quiz' as TabKey, label: '问卷中心', Icon: ClipboardList },
      { key: 'flow' as TabKey, label: '流程图门禁', Icon: Workflow },
      { key: 'billing' as TabKey, label: '计费配额', Icon: Receipt },
      {
        key: 'admin' as TabKey,
        label: user?.role === 'B' ? '系统审计' : '权限自测',
        Icon: user?.role === 'B' ? Shield : ShieldAlert,
      },
    ],
    [user?.role],
  );

  const handleTabKeyDown = (e: React.KeyboardEvent, idx: number) => {
    let next = idx;
    if (e.key === 'ArrowRight') next = (idx + 1) % tabs.length;
    else if (e.key === 'ArrowLeft') next = (idx - 1 + tabs.length) % tabs.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = tabs.length - 1;
    else return;
    e.preventDefault();
    setActiveTab(tabs[next].key);
    tabRefs.current[next]?.focus();
  };

  const handleFlowCreated = useCallback((flow: FlowDetailDTO) => {
    setIncomingFlow(flow);
    setActiveTab('flow');
  }, []);

  const handleIncomingFlowConsumed = useCallback(() => {
    setIncomingFlow(null);
  }, []);

  if (booting) {
    return (
      <div className="studio-grid-bg flex min-h-screen items-center justify-center text-[13px] text-[#636366]">
        正在恢复会话...
      </div>
    );
  }

  if (!user) {
    return <LoginScreen onSuccess={handleLoginSuccess} sessionNotice={sessionNotice} />;
  }

  const segmentedNav = (
    <nav aria-label="主功能区" className="max-w-full">
      <div role="tablist" aria-label="工作台标签页" className="studio-tablist">
        {tabs.map((tab, idx) => {
          const Icon = tab.Icon;
          const selected = activeTab === tab.key;
          return (
            <button
              key={tab.key}
              ref={(el) => {
                tabRefs.current[idx] = el;
              }}
              type="button"
              role="tab"
              id={`main-tab-${tab.key}`}
              aria-selected={selected}
              tabIndex={selected ? 0 : -1}
              onClick={() => setActiveTab(tab.key)}
              onKeyDown={(e) => handleTabKeyDown(e, idx)}
              className="studio-tab inline-flex items-center gap-1.5 px-3 py-1.5 text-[12.5px] font-medium"
            >
              <Icon
                className={`h-3.5 w-3.5 shrink-0 ${selected ? 'text-primary' : 'text-[#636366]'}`}
              />
              <span>{tab.label}</span>
            </button>
          );
        })}
      </div>
    </nav>
  );

  return (
    <div className="flex min-h-screen flex-col bg-ground">
      <TopBar
        user={user}
        models={models}
        selectedModelKey={selectedModelKey}
        onSelectModel={setSelectedModelKey}
        onLogout={() => void handleLogout()}
        navSlot={segmentedNav}
      />

      <main className="mx-auto w-full max-w-[1600px] flex-1 px-4 py-6 sm:px-6">
        <div role="tabpanel" aria-labelledby={`main-tab-${activeTab}`}>
          {activeTab === 'chat' && (
            <ChatRagTab
              user={user}
              selectedModel={selectedModel}
              onQuotaRefresh={() => void refreshMe()}
            />
          )}
          {activeTab === 'knowledge' && <KnowledgeTab user={user} />}
          {activeTab === 'quiz' && <QuizTab onFlowCreated={handleFlowCreated} />}
          {activeTab === 'flow' && (
            <FlowCodeTab
              user={user}
              selectedModel={selectedModel}
              incomingFlow={incomingFlow}
              onIncomingFlowConsumed={handleIncomingFlowConsumed}
              onQuotaRefresh={() => void refreshMe()}
            />
          )}
          {activeTab === 'billing' && (
            <BillingTab
              user={user}
              models={models}
              onModelsChanged={() => void loadModels()}
              onQuotaRefresh={() => void refreshMe()}
            />
          )}
          {activeTab === 'admin' && (
            <AdminAuditTab user={user} onQuotaRefresh={() => void refreshMe()} />
          )}
        </div>
      </main>
    </div>
  );
}

export default function App() {
  return (
    <ToastProvider>
      <StudioApp />
    </ToastProvider>
  );
}
