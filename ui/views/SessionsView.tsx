import { useEffect, useState } from 'preact/hooks';
import type {
  PanelArtifactDto,
  PanelHistoryEntriesDto,
  PanelSessionsOverviewDto,
} from '../../src/panel/types.js';
import type { PanelBridge } from '../bridge.js';
import {
  AccessionStrip,
  EmptyState,
  MetaStrip,
  MobileBackBar,
  NoticeStrip,
} from '../components/Primitives.js';

export type SessionTier = 'workflow' | 'managed' | 'host';

export function SessionsView({
  bridge,
  workspace,
  initialSessionId,
  initialTier,
  agentLogLines,
  drill,
  onDrillChange,
  onNavigateTriage,
  onRefreshOverview,
  refreshKey,
}: {
  bridge: PanelBridge;
  workspace?: string;
  initialSessionId?: string;
  initialTier?: SessionTier;
  agentLogLines: string[];
  drill: 'list' | 'detail';
  onDrillChange: (next: 'list' | 'detail') => void;
  onNavigateTriage: () => void;
  onRefreshOverview: () => void;
  refreshKey: number;
}) {
  const [tier, setTier] = useState<SessionTier>(initialTier ?? 'workflow');
  const [allProjects, setAllProjects] = useState(false);
  const [data, setData] = useState<PanelSessionsOverviewDto | null>(null);
  const [selectedId, setSelectedId] = useState<string | undefined>(initialSessionId);
  const [selectedHostKey, setSelectedHostKey] = useState<string | undefined>(undefined);
  const [artifact, setArtifact] = useState<PanelArtifactDto | null>(null);
  const [hostDetail, setHostDetail] = useState<PanelHistoryEntriesDto | null>(null);
  const [hostQuery, setHostQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);

  // Forms
  const [decideVerdict, setDecideVerdict] = useState<'proceed' | 'fix' | 'escalate'>('proceed');
  const [decideSummary, setDecideSummary] = useState('');
  const [newProvider, setNewProvider] = useState('');
  const [newMode, setNewMode] = useState<'analysis' | 'write'>('analysis');
  const [newWorktree, setNewWorktree] = useState(true);
  const [turnPrompt, setTurnPrompt] = useState('');

  const load = async (wfId?: string, clearNotice = false) => {
    setLoading(true);
    if (clearNotice) setNotice(null);
    try {
      const res = await bridge.getSessions({
        selectedWorkflowId: wfId ?? (tier === 'workflow' ? selectedId : undefined),
        allProjects,
        limit: 40,
      }, workspace);
      setData(res);
      if (!newProvider && res.managed.providers[0]) {
        setNewProvider(res.managed.providers[0].id);
      }
      if (tier === 'workflow' && !selectedId && res.workflow.sessions[0]) {
        setSelectedId(res.workflow.sessions[0].id);
      } else if (tier === 'managed' && !selectedId && res.managed.sessions[0]) {
        setSelectedId(res.managed.sessions[0].id);
      } else if (tier === 'host' && !selectedHostKey && res.host.sessions[0]) {
        const first = res.host.sessions[0];
        setSelectedHostKey(`${first.host}:${first.session}`);
      }
    } catch (err) {
      setNotice({ tone: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (initialTier) setTier(initialTier);
    if (initialSessionId) setSelectedId(initialSessionId);
  }, [initialTier, initialSessionId]);

  useEffect(() => {
    void load(tier === 'workflow' ? selectedId : undefined);
  }, [workspace, allProjects, tier, refreshKey]);

  const loadWorkflowDetail = async (id: string) => {
    setSelectedId(id);
    setArtifact(null);
    onDrillChange('detail');
    try {
      const selected = await bridge.getWorkflowSession(id, workspace);
      setData(prev => (prev ? { ...prev, workflow: { ...prev.workflow, selected } } : prev));
    } catch (err) {
      setNotice({ tone: 'error', text: err instanceof Error ? err.message : String(err) });
    }
  };

  const loadHostDetail = async (host: 'codex' | 'claude' | 'agy', session: string) => {
    setSelectedHostKey(`${host}:${session}`);
    onDrillChange('detail');
    try {
      const detail = await bridge.showHostSession({ host, session, allProjects, limit: 30 }, workspace);
      setHostDetail(detail);
    } catch (err) {
      setNotice({ tone: 'error', text: err instanceof Error ? err.message : String(err) });
    }
  };

  const workflowSel = data?.workflow.selected;
  const activeDecisionStep = workflowSel?.steps.find(s => s.decision_ref && !s.decision && s.status !== 'skipped');
  const activeRun = workflowSel?.runs.find(r => r.status === 'running' || r.status === 'blocked');
  const managedSel = data?.managed.sessions.find(s => s.id === selectedId);
  const hostSummarySel = data?.host.sessions.find(s => `${s.host}:${s.session}` === selectedHostKey);

  return (
    <div class="studio-shell" data-drill={drill}>
      <section class="queue-col" aria-label="三层统一会话列表">
        <div class="col-header">
          <div class="col-head-meta">
            <h2>统一会话 Sessions</h2>
            <div class="folio-sub">Workflow · Managed Agent · Host Transcript</div>
          </div>
          <button type="button" class="btn btn-sm" onClick={() => void load(undefined, true)} disabled={loading}>
            刷新
          </button>
        </div>

        <div class="filter-strip" role="group" aria-label="会话层级切换">
          {([
            ['workflow', `Workflow (${data?.workflow.sessions.length ?? 0})`],
            ['managed', `Agents (${data?.managed.sessions.length ?? 0})`],
            ['host', `Host (${data?.host.sessions.length ?? 0})`],
          ] as Array<[SessionTier, string]>).map(([key, label]) => (
            <button
              key={key}
              type="button"
              class="filter-btn"
              aria-pressed={tier === key ? 'true' : 'false'}
              onClick={() => { setTier(key); setNotice(null); }}
            >
              {label}
            </button>
          ))}
        </div>

        {tier === 'host' && (
          <div class="search-box-wrap">
            <div class="search-row">
              <input
                type="search"
                class="text-input"
                placeholder="筛选 Host 会话 / 关键词..."
                value={hostQuery}
                onInput={e => setHostQuery((e.target as HTMLInputElement).value)}
              />
              <button
                type="button"
                class="btn btn-sm"
                disabled={busy}
                onClick={() => void (async () => {
                  setBusy(true);
                  try {
                    await bridge.syncHost('all', undefined, workspace);
                    setNotice({ tone: 'ok', text: '已触发全宿主增量 Sync' });
                    await load();
                  } catch (err) {
                    setNotice({ tone: 'error', text: err instanceof Error ? err.message : String(err) });
                  } finally {
                    setBusy(false);
                  }
                })()}
              >
                同步全部
              </button>
            </div>
            <label style="display:flex;align-items:center;gap:6px;font-size:12px;color:var(--ink-muted);">
              <input
                type="checkbox"
                checked={allProjects}
                onChange={e => setAllProjects((e.target as HTMLInputElement).checked)}
              />
              包含跨项目历史 (--all-projects)
            </label>
          </div>
        )}

        <div class="queue-list">
          {tier === 'workflow' && (data?.workflow.sessions.length ? data.workflow.sessions.map(wf => (
            <button
              key={wf.id}
              type="button"
              class="q-item"
              aria-selected={workflowSel?.id === wf.id ? 'true' : 'false'}
              onClick={() => void loadWorkflowDetail(wf.id)}
            >
              <div class="q-item-top">
                <span class={`tag ${wf.status === 'completed' ? 'tag-ok' : wf.pending_decision ? 'tag-warn' : 'tag-info'}`}>
                  {wf.status.toUpperCase()} {wf.pending_decision ? '· DECISION' : ''}
                </span>
                <span class="mono folio-sub">{wf.completed_steps}/{wf.step_count} steps</span>
              </div>
              <div class="q-item-title">{wf.objective}</div>
              <div class="q-item-meta">{wf.id} · {wf.updated_at}</div>
            </button>
          )) : (
            <div class="folio-body">
              <EmptyState title="暂无 Workflow Session" description="运行 `/ew-orchestrate` 或 `evolve session create` 后，会话步骤链与 Run 产物将在此显示。" />
            </div>
          ))}

          {tier === 'managed' && (
            <>
              <div class="inline-drawer" style="border-left:0;border-right:0;">
                <div class="sub-heading" style="margin:0;">启动受管代理会话 (AgentManager)</div>
                <div class="form-grid">
                  <select
                    class="select-input"
                    aria-label="Provider"
                    value={newProvider}
                    onChange={e => setNewProvider((e.target as HTMLSelectElement).value)}
                  >
                    {(data?.managed.providers ?? []).map(p => (
                      <option key={p.id} value={p.id}>{p.id} ({p.available ? 'ready' : 'unavailable'})</option>
                    ))}
                  </select>
                  <select
                    class="select-input"
                    aria-label="Mode"
                    value={newMode}
                    onChange={e => setNewMode((e.target as HTMLSelectElement).value as 'analysis' | 'write')}
                  >
                    <option value="analysis">analysis</option>
                    <option value="write">write</option>
                  </select>
                </div>
                <div class="q-item-top">
                  <label style="font-size:12px;display:flex;align-items:center;gap:6px;">
                    <input type="checkbox" checked={newWorktree} onChange={e => setNewWorktree((e.target as HTMLInputElement).checked)} />
                    隔离 Git Worktree
                  </label>
                  <button
                    type="button"
                    class="btn btn-sm btn-primary"
                    disabled={busy || !newProvider}
                    onClick={() => void (async () => {
                      setBusy(true);
                      try {
                        const created = await bridge.createManagedAgent({ provider: newProvider, mode: newMode, worktree: newWorktree }, workspace) as { id: string };
                        setSelectedId(created.id);
                        setNotice({ tone: 'ok', text: `已创建受管会话 ${created.id}` });
                        await load();
                        onRefreshOverview();
                      } catch (err) {
                        setNotice({ tone: 'error', text: err instanceof Error ? err.message : String(err) });
                      } finally {
                        setBusy(false);
                      }
                    })()}
                  >
                    新建代理会话
                  </button>
                </div>
              </div>
              {data?.managed.sessions.map(ag => (
                <button
                  key={ag.id}
                  type="button"
                  class="q-item"
                  aria-selected={selectedId === ag.id ? 'true' : 'false'}
                  onClick={() => { setSelectedId(ag.id); onDrillChange('detail'); }}
                >
                  <div class="q-item-top">
                    <span class={`tag ${ag.status === 'running' ? 'tag-warn' : ag.status === 'failed' ? 'tag-err' : 'tag-ok'}`}>
                      {ag.provider} · {ag.status}
                    </span>
                    <span class="mono folio-sub">{ag.turns.length} turns</span>
                  </div>
                  <div class="q-item-title">{ag.id}</div>
                  <div class="q-item-meta">{ag.mode} · {ag.worktree?.branch ?? ag.cwd}</div>
                </button>
              ))}
            </>
          )}

          {tier === 'host' && (data?.host.sessions
            .filter(s => !hostQuery.trim() || `${s.session} ${s.title ?? ''} ${s.signals.join(' ')}`.toLowerCase().includes(hostQuery.toLowerCase()))
            .map(hs => (
              <button
                key={`${hs.host}:${hs.session}`}
                type="button"
                class="q-item"
                aria-selected={selectedHostKey === `${hs.host}:${hs.session}` ? 'true' : 'false'}
                onClick={() => void loadHostDetail(hs.host, hs.session)}
              >
                <div class="q-item-top">
                  <span class={`tag ${hs.error_count > 0 ? 'tag-err' : 'tag-info'}`}>{hs.host.toUpperCase()}</span>
                  <span class="mono folio-sub">{hs.message_count} msgs / {hs.error_count} err</span>
                </div>
                <div class="q-item-title">{hs.title || hs.session}</div>
                <div class="q-item-meta">{hs.session} · {hs.updated_at}</div>
              </button>
            )))}
        </div>
      </section>

      <section class="detail-col" aria-label="会话详情面板">
        <MobileBackBar label={selectedId ?? selectedHostKey} onBack={() => onDrillChange('list')} />
        {notice && <NoticeStrip tone={notice.tone} message={notice.text} />}

        {tier === 'workflow' && workflowSel && (
          <>
            <AccessionStrip
              nodes={[
                { label: `session:${workflowSel.id}`, active: true },
                ...(activeRun ? [{ label: `run:${activeRun.id}` }] : []),
                ...(activeDecisionStep?.decision_ref ? [{ label: `decision:${activeDecisionStep.decision_ref}` }] : []),
              ]}
            />
            <div class="folio-body">
              <div class="folio-head">
                <div>
                  <h1>{workflowSel.objective}</h1>
                  <div class="folio-sub">DoD: {workflowSel.definition_of_done}</div>
                </div>
                <span class={`tag ${workflowSel.status === 'completed' ? 'tag-ok' : 'tag-info'}`}>
                  rev {workflowSel.orchestration_revision} · {workflowSel.status.toUpperCase()}
                </span>
              </div>

              <div>
                <div class="sub-heading">步骤链 Steps ({workflowSel.steps.length})</div>
                <div class="step-rail">
                  {workflowSel.steps.map(step => (
                    <div key={step.id} class={`step-cell${step.status === 'running' ? ' active' : ''}`}>
                      <div class="q-item-top">
                        <strong class="mono">{step.id}</strong>
                        <span class={`tag ${step.status === 'completed' ? 'tag-ok' : step.status === 'running' ? 'tag-warn' : 'tag-void'}`}>
                          {step.status}
                        </span>
                      </div>
                      <div class="folio-sub">{step.command}</div>
                      {step.decision && <div class="mono" style="font-size:12px;">decision: {step.decision}</div>}
                    </div>
                  ))}
                </div>
              </div>

              {activeDecisionStep?.decision_ref && (
                <div class="inline-drawer">
                  <div class="sub-heading" style="margin:0;">待裁决关卡: {activeDecisionStep.decision_ref}</div>
                  <div class="form-grid">
                    <select class="select-input" value={decideVerdict} onChange={e => setDecideVerdict((e.target as HTMLSelectElement).value as 'proceed' | 'fix' | 'escalate')}>
                      <option value="proceed">proceed</option>
                      <option value="fix">fix</option>
                      <option value="escalate">escalate</option>
                    </select>
                    <input
                      class="text-input"
                      placeholder="裁决说明 summary..."
                      value={decideSummary}
                      onInput={e => setDecideSummary((e.target as HTMLInputElement).value)}
                    />
                  </div>
                  <div class="btn-row">
                    <button
                      type="button"
                      class="btn btn-primary btn-sm"
                      disabled={busy || !decideSummary.trim()}
                      onClick={() => void (async () => {
                        setBusy(true);
                        try {
                          await bridge.decideWorkflow({
                            sessionId: workflowSel.id,
                            decisionId: activeDecisionStep.decision_ref!,
                            verdict: decideVerdict,
                            summary: decideSummary.trim(),
                            revision: workflowSel.orchestration_revision,
                          }, workspace);
                          setDecideSummary('');
                          setNotice({ tone: 'ok', text: `已提交裁决 ${decideVerdict}` });
                          await load(workflowSel.id);
                        } catch (err) {
                          setNotice({ tone: 'error', text: err instanceof Error ? err.message : String(err) });
                        } finally {
                          setBusy(false);
                        }
                      })()}
                    >
                      提交裁决 (run decide)
                    </button>
                  </div>
                </div>
              )}

              <div>
                <div class="sub-heading">封存产物 Artifacts ({Object.keys(workflowSel.artifacts).length})</div>
                <div class="btn-row">
                  {Object.keys(workflowSel.artifacts).map(artId => (
                    <button
                      key={artId}
                      type="button"
                      class="link-chip"
                      onClick={() => void bridge.readArtifact(workflowSel.id, artId, workspace).then(setArtifact).catch(e => setNotice({ tone: 'error', text: String(e) }))}
                    >
                      {artId}
                    </button>
                  ))}
                </div>
                {artifact && (
                  <pre class="code-pre" style="margin-top:10px;max-height:280px;overflow:auto;">
                    {artifact.content}
                  </pre>
                )}
              </div>
            </div>

            <div class="action-bar">
              <span class="folio-sub">continuation: {JSON.stringify(workflowSel.continuation)}</span>
              <div class="btn-row">
                {activeRun && (
                  <button
                    type="button"
                    class="btn btn-danger btn-sm"
                    disabled={busy}
                    onClick={() => void (async () => {
                      setBusy(true);
                      try {
                        await bridge.transitionWorkflow({
                          sessionId: workflowSel.id,
                          runId: activeRun.id,
                          status: 'cancelled',
                          reason: 'Cancelled from Evolve Studio',
                          revision: workflowSel.orchestration_revision,
                          runRevision: activeRun.revision,
                        }, workspace);
                        setNotice({ tone: 'ok', text: `已取消 Run ${activeRun.id}` });
                        await load(workflowSel.id);
                      } catch (err) {
                        setNotice({ tone: 'error', text: err instanceof Error ? err.message : String(err) });
                      } finally {
                        setBusy(false);
                      }
                    })()}
                  >
                    取消当前 Run
                  </button>
                )}
                {workflowSel.status !== 'completed' && (
                  <button
                    type="button"
                    class="btn btn-primary btn-sm"
                    disabled={busy}
                    onClick={() => void (async () => {
                      setBusy(true);
                      try {
                        await bridge.completeWorkflow({ sessionId: workflowSel.id, revision: workflowSel.orchestration_revision }, workspace);
                        setNotice({ tone: 'ok', text: `已完成 Session ${workflowSel.id} 并触发收尾入队` });
                        await load(workflowSel.id);
                        onRefreshOverview();
                      } catch (err) {
                        setNotice({ tone: 'error', text: err instanceof Error ? err.message : String(err) });
                      } finally {
                        setBusy(false);
                      }
                    })()}
                  >
                    完成 Session (session complete)
                  </button>
                )}
              </div>
            </div>
          </>
        )}

        {tier === 'managed' && managedSel && (
          <>
            <div class="folio-body">
              <div class="folio-head">
                <div>
                  <h1>受管代理 · {managedSel.id}</h1>
                  <div class="folio-sub">Provider: {managedSel.provider} · CWD: {managedSel.effectiveCwd}</div>
                </div>
                <span class="tag tag-info">{managedSel.status.toUpperCase()}</span>
              </div>

              <div class="inline-drawer">
                <div class="field-group">
                  <label class="field-label" for="agent-turn-prompt">发送指令 Turn Prompt</label>
                  <textarea
                    id="agent-turn-prompt"
                    class="textarea-input"
                    value={turnPrompt}
                    onInput={e => setTurnPrompt((e.target as HTMLTextAreaElement).value)}
                    placeholder="向受管子代理下发只读分析或修改任务..."
                  />
                </div>
                <div class="btn-row">
                  <button
                    type="button"
                    class="btn btn-primary btn-sm"
                    disabled={busy || !turnPrompt.trim()}
                    onClick={() => void (async () => {
                      setBusy(true);
                      try {
                        await bridge.sendManagedTurn({ sessionId: managedSel.id, prompt: turnPrompt.trim() }, workspace);
                        setTurnPrompt('');
                        await load();
                      } catch (err) {
                        setNotice({ tone: 'error', text: err instanceof Error ? err.message : String(err) });
                      } finally {
                        setBusy(false);
                      }
                    })()}
                  >
                    执行回合 (run turn)
                  </button>
                  <button type="button" class="btn btn-sm" disabled={busy} onClick={() => void bridge.interruptManagedAgent(managedSel.id, workspace)}>
                    中断 (Interrupt)
                  </button>
                  <button
                    type="button"
                    class="btn btn-danger btn-sm"
                    disabled={busy}
                    onClick={() => void (async () => {
                      setBusy(true);
                      try {
                        await bridge.closeManagedAgent({ sessionId: managedSel.id, removeWorktree: Boolean(managedSel.worktree) }, workspace);
                        setNotice({ tone: 'ok', text: `已关闭代理会话 ${managedSel.id}` });
                        await load();
                        onRefreshOverview();
                      } catch (err) {
                        setNotice({ tone: 'error', text: err instanceof Error ? err.message : String(err) });
                      } finally {
                        setBusy(false);
                      }
                    })()}
                  >
                    关闭会话{managedSel.worktree ? '并清理 Worktree' : ''}
                  </button>
                </div>
              </div>

              {managedSel.turns.length > 0 && (
                <div>
                  <div class="sub-heading">历史回合 Turns ({managedSel.turns.length})</div>
                  <pre class="code-pre" style="max-height:240px;overflow:auto;">
                    {managedSel.turns.map(t => `[${t.turnId}] (${t.status}) Prompt: ${t.promptPreview}\nOutput: ${t.outputPreview}\n`).join('\n---\n')}
                  </pre>
                </div>
              )}

              {agentLogLines.length > 0 && (
                <div>
                  <div class="sub-heading">实时流式事件流 SSE Log</div>
                  <pre class="code-pre" style="max-height:200px;overflow:auto;">{agentLogLines.join('\n')}</pre>
                </div>
              )}
            </div>
          </>
        )}

        {tier === 'host' && (hostDetail || hostSummarySel) && (
          <>
            <div class="folio-body">
              <div class="folio-head">
                <div>
                  <h1>宿主会话 · {hostDetail?.session ?? hostSummarySel?.session}</h1>
                  <div class="folio-sub">
                    Host: {hostDetail?.host ?? hostSummarySel?.host} · Path: {hostDetail?.path ?? hostSummarySel?.path}
                  </div>
                </div>
                <span class="tag tag-info">{hostDetail?.total ?? hostSummarySel?.message_count ?? 0} entries</span>
              </div>
              {hostDetail && (
                <pre class="code-pre" style="max-height:460px;overflow:auto;">
                  {hostDetail.entries.map(e => `[${e.timestamp}] ${e.role.toUpperCase()} (${e.kind}): ${e.content}`).join('\n\n')}
                </pre>
              )}
            </div>
            <div class="action-bar">
              <span class="folio-sub">可直接从宿主记录收获候选进入 Triage 收件箱</span>
              <div class="btn-row">
                <button
                  type="button"
                  class="btn btn-primary btn-sm"
                  disabled={busy}
                  onClick={() => void (async () => {
                    const hs = hostDetail ?? hostSummarySel;
                    if (!hs) return;
                    setBusy(true);
                    try {
                      await bridge.harvestHostSession(hs.session, hs.host, workspace);
                      setNotice({ tone: 'ok', text: `已完成宿主会话 ${hs.session} 收获，可在 Triage 查看候选` });
                      onRefreshOverview();
                    } catch (err) {
                      setNotice({ tone: 'error', text: err instanceof Error ? err.message : String(err) });
                    } finally {
                      setBusy(false);
                    }
                  })()}
                >
                  收获候选 (kb harvest)
                </button>
                <button type="button" class="btn btn-sm" onClick={onNavigateTriage}>前往 Triage 队列</button>
              </div>
            </div>
          </>
        )}

        {((tier === 'workflow' && !workflowSel) || (tier === 'managed' && !managedSel) || (tier === 'host' && !hostDetail && !hostSummarySel)) && !loading && (
          <EmptyState
            title="选择左侧会话条目"
            description="支持审查 Workflow Run 步骤与产物、启动/发送受管 Agent 回合，或同步与收获宿主会话。"
          />
        )}
      </section>
    </div>
  );
}
