import { useEffect, useRef, useState } from 'preact/hooks';
import type { KnowledgeScope } from '../src/kb.js';
import type { PanelOverviewDto, PanelTabId } from '../src/panel/types.js';
import { PanelBridge, type HostDeepLinkPayload } from './bridge.js';
import { NavIcon, NoticeStrip } from './components/Primitives.js';
import { CodegraphView } from './views/CodegraphView.js';
import { KbView } from './views/KbView.js';
import { PluginsView } from './views/PluginsView.js';
import { SessionsView, type SessionTier } from './views/SessionsView.js';
import { TelemetryView } from './views/TelemetryView.js';
import { TriageView } from './views/TriageView.js';

const TAB_DEFS: Array<{ id: PanelTabId; label: string; shortLabel: string }> = [
  { id: 'triage', label: '待审 Triage', shortLabel: 'Triage' },
  { id: 'kb', label: '知识库 KB', shortLabel: 'KB' },
  { id: 'telemetry', label: '遥测 Telemetry', shortLabel: 'Telemetry' },
  { id: 'sessions', label: '会话 Sessions', shortLabel: 'Sessions' },
  { id: 'codegraph', label: '代码图 Graph', shortLabel: 'Graph' },
  { id: 'plugins', label: '插件 Doctor', shortLabel: 'Doctor' },
];

export function App() {
  const bridgeRef = useRef<PanelBridge | null>(null);
  const [connected, setConnected] = useState(false);
  const [connectError, setConnectError] = useState<string | null>(null);
  const [theme, setTheme] = useState<'light' | 'dark'>('light');
  const [controlsCollapsed, setControlsCollapsed] = useState(true);
  const [tab, setTab] = useState<PanelTabId>('triage');
  const [scope, setScope] = useState<KnowledgeScope>('local');
  const [workspace, setWorkspace] = useState<string | undefined>(undefined);
  const [overview, setOverview] = useState<PanelOverviewDto | null>(null);
  const [drill, setDrill] = useState<'list' | 'detail'>('list');
  const [deepKbId, setDeepKbId] = useState<string | undefined>(undefined);
  const [deepSession, setDeepSession] = useState<{ id?: string; tier?: SessionTier }>({});
  const [agentLogs, setAgentLogs] = useState<string[]>([]);
  const [refreshKey, setRefreshKey] = useState(0);
  const [wsPickerOpen, setWsPickerOpen] = useState(false);
  const [wsInput, setWsInput] = useState('');
  const [wsBusy, setWsBusy] = useState(false);
  const [wsError, setWsError] = useState<string | null>(null);

  if (!bridgeRef.current) {
    bridgeRef.current = new PanelBridge({
      onThemeChange: next => setTheme(next),
      onToolPayload: (payload: HostDeepLinkPayload) => {
        if (payload.workspace) setWorkspace(payload.workspace);
        if (payload.itemId) {
          setDeepKbId(payload.itemId);
          setTab('kb');
          setDrill('detail');
        } else if (payload.sessionId) {
          setDeepSession({ id: payload.sessionId, tier: payload.sessionTier });
          setTab('sessions');
          setDrill('detail');
        } else if (payload.tab) {
          setTab(payload.tab);
        }
        setRefreshKey(k => k + 1);
      },
      onServerEvent: (eventName, data) => {
        if (eventName === 'agent') {
          const entry = typeof data === 'object' && data ? JSON.stringify(data) : String(data);
          setAgentLogs(prev => [...prev.slice(-150), entry]);
          setRefreshKey(k => k + 1);
        } else if (eventName === 'mutation') {
          setRefreshKey(k => k + 1);
        }
      },
    });
  }

  const bridge = bridgeRef.current;

  const switchToWorkspace = async (nextRoot: string) => {
    const trimmed = nextRoot.trim();
    if (!trimmed) return;
    setWsBusy(true);
    setWsError(null);
    try {
      const res = await bridge.selectWorkspace(trimmed);
      setDeepKbId(undefined);
      setDeepSession({});
      setConnectError(null);
      setWorkspace(res.current);
      setWsPickerOpen(false);
      setWsInput('');
      setRefreshKey(k => k + 1);
    } catch (err) {
      setWsError(err instanceof Error ? err.message : String(err));
    } finally {
      setWsBusy(false);
    }
  };

  const refreshOverview = async (targetScope = scope, targetWs = workspace) => {
    try {
      const next = await bridge.getOverview(targetScope, targetWs);
      setOverview(next);
      setWorkspace(prev => prev ?? next.root);
    } catch (err) {
      setConnectError(err instanceof Error ? err.message : String(err));
    }
  };

  useEffect(() => {
    let active = true;
    bridge.connect()
      .then(() => {
        if (!active) return;
        setConnected(true);
        return refreshOverview();
      })
      .catch(err => {
        if (!active) return;
        setConnectError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      active = false;
      bridge.disconnect();
    };
  }, []);

  useEffect(() => {
    if (connected) {
      void refreshOverview(scope, workspace);
    }
  }, [scope, workspace, refreshKey]);

  const counts = overview?.counts;
  const tabCount = (id: PanelTabId): { num: number; warn?: boolean } => {
    if (!counts) return { num: 0 };
    switch (id) {
      case 'triage': {
        const total = counts.pendingChanges + counts.openConflicts + counts.openReminders + counts.pendingCloseouts + counts.unharvestedSessions;
        return { num: total, warn: total > 0 };
      }
      case 'kb':
        return { num: counts.constraints + counts.references + counts.episodic };
      case 'telemetry':
        return { num: counts.lintP0 + counts.lintP1 + counts.lintP2, warn: counts.lintP0 > 0 };
      case 'sessions':
        return { num: counts.workflowSessionsOpen + counts.managedAgentsActive + counts.hostSessions };
      case 'codegraph':
        return { num: counts.codeIndexed ? 1 : 0 };
      case 'plugins':
        return { num: counts.openReminders, warn: false };
    }
  };

  const navigateTab = (next: PanelTabId) => {
    setTab(next);
    setDrill('list');
  };

  const navigateKb = (id: string) => {
    setDeepKbId(id);
    setTab('kb');
    setDrill('detail');
  };

  const navigateSession = (sessionId: string, tier?: SessionTier) => {
    setDeepSession({ id: sessionId, tier });
    setTab('sessions');
    setDrill('detail');
  };

  return (
    <div id="evolve-workbench" data-theme={theme}>
      <header class="util-bar">
        <div class="util-group util-left">
          <span class="tag tag-info mono">
            {bridge.mode === 'http' ? 'HTTP · LOOPBACK' : 'MCP APP · SEP-1865'}
          </span>
          {overview && overview.workspaces.length > 0 && (
            <select
              class="select-input"
              style="width:auto;max-width:min(240px, 100%);padding:3px 8px;font-size:12px;"
              aria-label="选择工作区"
              title={workspace ?? overview.root}
              value={workspace ?? overview.root}
              onChange={e => void switchToWorkspace((e.target as HTMLSelectElement).value)}
            >
              {overview.workspaces.map(ws => (
                <option key={ws.root} value={ws.root} title={ws.root}>{ws.name} ({ws.id.slice(0, 8)})</option>
              ))}
            </select>
          )}
          <button
            type="button"
            class="btn btn-sm"
            onClick={() => {
              setWsPickerOpen(open => !open);
              if (!wsInput && (workspace ?? overview?.root)) {
                setWsInput(workspace ?? overview?.root ?? '');
              }
            }}
          >
            {wsPickerOpen ? '取消切换' : '切换目录'}
          </button>
          <button
            type="button"
            class="btn btn-sm sim-toggle-btn"
            onClick={() => setControlsCollapsed(c => !c)}
          >
            {controlsCollapsed ? '显示控制' : '收起'}
          </button>
        </div>

        <div class="util-group util-controls-group" data-collapsed={controlsCollapsed ? 'true' : 'false'}>
          {bridge.hasHostMessaging() && overview && (
            <button
              type="button"
              class="btn btn-sm"
              onClick={() => void bridge.sendChatContext(
                `Evolve Studio Workspace: ${overview.root} (Tab: ${tab}, Pending Changes: ${overview.counts.pendingChanges}, Open Conflicts: ${overview.counts.openConflicts})`,
              )}
            >
              同步摘要至对话
            </button>
          )}
          <div class="seg-group" role="group" aria-label="主题切换">
            <button type="button" class="seg-btn" aria-pressed={theme === 'light' ? 'true' : 'false'} onClick={() => setTheme('light')}>
              浅色 Light
            </button>
            <button type="button" class="seg-btn" aria-pressed={theme === 'dark' ? 'true' : 'false'} onClick={() => setTheme('dark')}>
              暗色 Dark
            </button>
          </div>
        </div>
      </header>

      {wsPickerOpen && (
        <form
          class="ws-picker-bar"
          onSubmit={evt => {
            evt.preventDefault();
            void switchToWorkspace(wsInput);
          }}
        >
          <input
            type="text"
            class="text-input ws-picker-input"
            aria-label="输入目标工作区路径"
            placeholder={"输入项目路径，例如 D:\\evolve_workflow"}
            value={wsInput}
            onInput={e => setWsInput((e.target as HTMLInputElement).value)}
          />
          <button type="submit" class="btn btn-sm btn-primary" disabled={wsBusy || !wsInput.trim()}>
            打开工作区
          </button>
        </form>
      )}
      {wsError && (
        <NoticeStrip
          tone="error"
          message={`工作区切换失败: ${wsError}`}
          actionLabel="关闭"
          onAction={() => setWsError(null)}
        />
      )}

      <nav class="narrow-nav" aria-label="窄屏工作区导航">
        <div class="narrow-tabs">
          {TAB_DEFS.map(item => {
            const c = tabCount(item.id);
            return (
              <button
                key={item.id}
                type="button"
                class="narrow-tab"
                aria-current={tab === item.id ? 'page' : undefined}
                onClick={() => navigateTab(item.id)}
              >
                <span class="narrow-tab-label">{item.shortLabel}</span>
                <span class="narrow-tab-count">{c.num}</span>
              </button>
            );
          })}
        </div>
      </nav>

      {connectError && <NoticeStrip tone="error" message={`连接错误: ${connectError}`} />}

      <div style="display:flex;flex:1;min-height:0;">
        <aside class="nav-rail" aria-label="工作区主导航">
          <div class="brand-block">
            <NavIcon id="logo" />
            <div>
              <div class="brand-title">Evolve Studio</div>
              <div class="brand-meta">v{overview?.version ?? '1.0.0'}</div>
            </div>
          </div>

          <div class="scope-bar">
            <span>Scope</span>
            <select
              class="scope-select"
              aria-label="知识库作用域"
              value={scope}
              onChange={e => setScope((e.target as HTMLSelectElement).value as KnowledgeScope)}
            >
              <option value="local">local</option>
              <option value="project">project</option>
              <option value="global">global</option>
            </select>
          </div>

          <div class="nav-list">
            {TAB_DEFS.map(item => {
              const c = tabCount(item.id);
              return (
                <button
                  key={item.id}
                  type="button"
                  class="nav-btn"
                  aria-current={tab === item.id ? 'page' : undefined}
                  onClick={() => navigateTab(item.id)}
                >
                  <span class="nav-btn-left">
                    <NavIcon id={item.id} />
                    <span>{item.label}</span>
                  </span>
                  <span class={`nav-count${c.warn ? ' warn' : ''}`}>{c.num}</span>
                </button>
              );
            })}
          </div>

          <div class="rail-foot">
            <div class="rail-status-row">
              <span>CodeGraph</span>
              <span class="mono" style="display:inline-flex;align-items:center;gap:5px;">
                <span
                  class="status-dot"
                  style={`background:${counts?.codeLocked ? 'var(--amber)' : counts?.codeIndexed ? 'var(--rail-emerald)' : 'var(--void-border)'};`}
                />
                {counts?.codeLocked ? 'Locked' : counts?.codeIndexed ? 'Ready' : 'None'}
              </span>
            </div>
            <div class="rail-status-row">
              <span>Constraints / Refs</span>
              <span class="mono">{counts ? `${counts.constraints} / ${counts.references}` : '-'}</span>
            </div>
            <div class="rail-status-row">
              <span>Episodic Records</span>
              <span class="mono">{counts?.episodic ?? '-'}</span>
            </div>
          </div>
        </aside>

        <main style="flex:1;min-width:0;display:flex;flex-direction:column;">
          {!connected && !connectError && (
            <div class="folio-body">
              <div class="skeleton-block" style="width:45%;height:24px;" />
              <div class="skeleton-block" style="width:85%;height:120px;" />
            </div>
          )}

          {connected && tab === 'triage' && (
            <TriageView
              bridge={bridge}
              workspace={workspace}
              drill={drill}
              onDrillChange={setDrill}
              onNavigateKb={navigateKb}
              onNavigateSession={navigateSession}
              onRefreshOverview={() => setRefreshKey(k => k + 1)}
              refreshKey={refreshKey}
            />
          )}

          {connected && tab === 'kb' && (
            <KbView
              bridge={bridge}
              workspace={workspace}
              scope={scope}
              initialSelectedId={deepKbId}
              drill={drill}
              onDrillChange={setDrill}
              onNavigateTriage={() => navigateTab('triage')}
              onRefreshOverview={() => setRefreshKey(k => k + 1)}
              refreshKey={refreshKey}
            />
          )}

          {connected && tab === 'telemetry' && (
            <TelemetryView
              bridge={bridge}
              workspace={workspace}
              scope={scope}
              onNavigateKb={navigateKb}
              refreshKey={refreshKey}
            />
          )}

          {connected && tab === 'sessions' && (
            <SessionsView
              bridge={bridge}
              workspace={workspace}
              initialSessionId={deepSession.id}
              initialTier={deepSession.tier}
              agentLogLines={agentLogs}
              drill={drill}
              onDrillChange={setDrill}
              onNavigateTriage={() => navigateTab('triage')}
              onRefreshOverview={() => setRefreshKey(k => k + 1)}
              refreshKey={refreshKey}
            />
          )}

          {connected && tab === 'codegraph' && (
            <CodegraphView
              bridge={bridge}
              workspace={workspace}
              codeIndexed={Boolean(counts?.codeIndexed)}
              drill={drill}
              onDrillChange={setDrill}
              onRefreshOverview={() => setRefreshKey(k => k + 1)}
            />
          )}

          {connected && tab === 'plugins' && (
            <PluginsView
              bridge={bridge}
              workspace={workspace}
              refreshKey={refreshKey}
            />
          )}
        </main>
      </div>
    </div>
  );
}
