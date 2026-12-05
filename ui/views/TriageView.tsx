import { useEffect, useState } from 'preact/hooks';
import type { PanelTriageDto, PanelWikiChangeDto } from '../../src/panel/types.js';
import type { PanelBridge } from '../bridge.js';
import {
  AccessionStrip,
  EmptyState,
  MetaStrip,
  MobileBackBar,
  NoticeStrip,
  SplitDiffProof,
  shortHash,
} from '../components/Primitives.js';

type TriageFilter = 'all' | 'changes' | 'harvests' | 'conflicts' | 'ops';

interface SelectedTriageTarget {
  kind: 'change' | 'conflict' | 'candidate' | 'reminder' | 'hookJob' | 'closeout' | 'unharvested';
  id: string;
  closeoutId?: string;
}

export function TriageView({
  bridge,
  workspace,
  drill,
  onDrillChange,
  onNavigateKb,
  onNavigateSession,
  onRefreshOverview,
  refreshKey,
}: {
  bridge: PanelBridge;
  workspace?: string;
  drill: 'list' | 'detail';
  onDrillChange: (next: 'list' | 'detail') => void;
  onNavigateKb: (id: string) => void;
  onNavigateSession: (sessionId: string, tier?: 'workflow' | 'managed' | 'host') => void;
  onRefreshOverview: () => void;
  refreshKey: number;
}) {
  const [data, setData] = useState<PanelTriageDto | null>(null);
  const [allChanges, setAllChanges] = useState<PanelWikiChangeDto[]>([]);
  const [filter, setFilter] = useState<TriageFilter>('all');
  const [selected, setSelected] = useState<SelectedTriageTarget | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [publishTitle, setPublishTitle] = useState('');
  const [publishEntry, setPublishEntry] = useState('');
  const [routeSkill, setRouteSkill] = useState('');

  const load = async (clearFeedback = false) => {
    setLoading(true);
    if (clearFeedback) setFeedback(null);
    try {
      const [triage, changes] = await Promise.all([
        bridge.getTriage(workspace),
        bridge.listWikiChanges({ scope: 'project' }, workspace),
      ]);
      setData(triage);
      setAllChanges(changes);
      setSelected(prev => {
        if (prev) return prev;
        if (triage.pendingChanges[0]) return { kind: 'change', id: triage.pendingChanges[0].id };
        if (triage.harvests[0]?.candidates[0]) {
          const cand = triage.harvests[0].candidates[0];
          return { kind: 'candidate', id: String(cand.id ?? ''), closeoutId: triage.harvests[0].closeoutId };
        }
        if (triage.conflicts[0]) return { kind: 'conflict', id: triage.conflicts[0].conflict_id };
        if (triage.reminders[0]) return { kind: 'reminder', id: triage.reminders[0].id };
        if (triage.hookJobs[0]) return { kind: 'hookJob', id: triage.hookJobs[0].id };
        if (triage.closeoutJobs[0]) return { kind: 'closeout', id: triage.closeoutJobs[0].receipt_id };
        if (triage.unharvested[0]) return { kind: 'unharvested', id: triage.unharvested[0].id };
        return null;
      });
    } catch (err) {
      setFeedback({ tone: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, [workspace, refreshKey]);

  const selectItem = (item: SelectedTriageTarget) => {
    setSelected(item);
    setFeedback(null);
    onDrillChange('detail');
  };

  const runMutation = async (fn: () => Promise<string>) => {
    setBusy(true);
    setFeedback(null);
    try {
      const msg = await fn();
      await load(false);
      setFeedback({ tone: 'ok', text: msg });
      onRefreshOverview();
    } catch (err) {
      setFeedback({ tone: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const queueItems: Array<{
    target: SelectedTriageTarget;
    group: Exclude<TriageFilter, 'all'>;
    tag: string;
    tagClass: string;
    title: string;
    meta: string;
  }> = [];

  if (data) {
    for (const ch of allChanges) {
      if (ch.state !== 'pending' && filter !== 'changes') continue;
      queueItems.push({
        target: { kind: 'change', id: ch.id },
        group: 'changes',
        tag: ch.state === 'pending' ? `PROPOSAL · ${ch.operation.toUpperCase()}` : 'APPLIED',
        tagClass: ch.state === 'pending' ? 'tag-warn' : 'tag-ok',
        title: ch.entry,
        meta: `change:${ch.id.slice(0, 12)} · sources:${ch.sources.length}`,
      });
    }
    for (const hv of data.harvests) {
      for (const raw of hv.candidates) {
        const cid = String(raw.id ?? '');
        const summary = String(raw.title ?? raw.content ?? cid).slice(0, 64);
        const routeState = raw.route_state as { route?: string; status?: string } | undefined;
        queueItems.push({
          target: { kind: 'candidate', id: cid, closeoutId: hv.closeoutId },
          group: 'harvests',
          tag: routeState ? `${routeState.route}:${routeState.status}` : String(raw.candidate_kind ?? 'candidate'),
          tagClass: routeState?.status === 'applied' ? 'tag-ok' : 'tag-info',
          title: summary,
          meta: `closeout:${hv.closeoutId.slice(0, 10)} · cand:${cid.slice(0, 10)}`,
        });
      }
    }
    for (const cf of data.conflicts) {
      queueItems.push({
        target: { kind: 'conflict', id: cf.conflict_id },
        group: 'conflicts',
        tag: cf.status.toUpperCase(),
        tagClass: 'tag-err',
        title: `${cf.left_id} vs ${cf.right_id || 'evidence'}`,
        meta: `${cf.relation} · score ${cf.score.toFixed(2)} · ${cf.detected_by}`,
      });
    }
    for (const rem of data.reminders) {
      queueItems.push({
        target: { kind: 'reminder', id: rem.id },
        group: 'ops',
        tag: rem.kind,
        tagClass: 'tag-warn',
        title: rem.summary,
        meta: `host:${rem.host ?? 'unknown'} · session:${rem.session_id}`,
      });
    }
    for (const job of data.hookJobs) {
      queueItems.push({
        target: { kind: 'hookJob', id: job.id },
        group: 'ops',
        tag: `HOOK · ${job.state.toUpperCase()}`,
        tagClass: job.state === 'failed' ? 'tag-err' : job.state === 'done' ? 'tag-ok' : 'tag-info',
        title: `${job.host} · ${job.session}`,
        meta: `attempts:${job.attempts} · ${job.updated_at}`,
      });
    }
    for (const cl of data.closeoutJobs) {
      queueItems.push({
        target: { kind: 'closeout', id: cl.receipt_id },
        group: 'ops',
        tag: `CLOSEOUT · ${cl.state.toUpperCase()}`,
        tagClass: cl.state === 'failed' ? 'tag-err' : cl.state === 'done' ? 'tag-ok' : 'tag-warn',
        title: `Session ${cl.session_id}`,
        meta: `receipt:${cl.receipt_id.slice(0, 12)} · attempts:${cl.attempts}`,
      });
    }
    for (const uh of data.unharvested) {
      queueItems.push({
        target: { kind: 'unharvested', id: uh.id },
        group: 'ops',
        tag: 'UNHARVESTED',
        tagClass: uh.has_evolve_signals ? 'tag-warn' : 'tag-info',
        title: `Session ${uh.id}`,
        meta: `signals:${uh.evolve_signals.length} · ${uh.completed_at}`,
      });
    }
  }

  const visibleItems = filter === 'all' ? queueItems : queueItems.filter(item => item.group === filter);
  const selectedChange = selected?.kind === 'change' ? allChanges.find(c => c.id === selected.id) : undefined;
  const selectedConflict = selected?.kind === 'conflict' ? data?.conflicts.find(c => c.conflict_id === selected.id) : undefined;
  const selectedHarvest = selected?.kind === 'candidate' ? data?.harvests.find(h => h.closeoutId === selected.closeoutId) : undefined;
  const selectedCandidate = selectedHarvest?.candidates.find(c => String(c.id ?? '') === selected?.id);
  const selectedReminder = selected?.kind === 'reminder' ? data?.reminders.find(r => r.id === selected.id) : undefined;
  const selectedHookJob = selected?.kind === 'hookJob' ? data?.hookJobs.find(j => j.id === selected.id) : undefined;
  const selectedCloseout = selected?.kind === 'closeout' ? data?.closeoutJobs.find(j => j.receipt_id === selected.id) : undefined;
  const selectedUnharvested = selected?.kind === 'unharvested' ? data?.unharvested.find(u => u.id === selected.id) : undefined;

  return (
    <div class="studio-shell" data-drill={drill}>
      <section class="queue-col" aria-label="治理收件箱队列">
        <div class="col-header">
          <div class="col-head-meta">
            <h2>待审与收尾队列 Triage</h2>
            <div class="folio-sub">受治理 Wiki 变更、候选知识、冲突与 Hook 作业</div>
          </div>
          <button type="button" class="btn btn-sm" onClick={() => void load(true)} disabled={loading}>
            刷新
          </button>
        </div>

        <div class="filter-strip" role="group" aria-label="队列过滤">
          {([
            ['all', `全部 (${queueItems.length})`],
            ['changes', 'Wiki 草案'],
            ['harvests', '收尾候选'],
            ['conflicts', '冲突'],
            ['ops', '提醒/作业'],
          ] as Array<[TriageFilter, string]>).map(([key, label]) => (
            <button
              key={key}
              type="button"
              class="filter-btn"
              aria-pressed={filter === key ? 'true' : 'false'}
              onClick={() => setFilter(key)}
            >
              {label}
            </button>
          ))}
        </div>

        <div class="queue-list">
          {loading && !data && (
            <div class="folio-body">
              <div class="skeleton-block" style="width:72%;" />
              <div class="skeleton-block" style="width:92%;" />
              <div class="skeleton-block" style="width:64%;" />
            </div>
          )}
          {!loading && visibleItems.length === 0 && (
            <div class="folio-body">
              <EmptyState
                title="当前过滤下无待办项"
                description="所有 Wiki 变更已应用、冲突已清零且无待收获宿主会话。"
                actionLabel="刷新检查"
                onAction={() => void load()}
              />
            </div>
          )}
          {visibleItems.map(item => {
            const isSel = selected?.kind === item.target.kind
              && selected?.id === item.target.id
              && selected?.closeoutId === item.target.closeoutId;
            return (
              <button
                key={`${item.target.kind}:${item.target.closeoutId ?? ''}:${item.target.id}`}
                type="button"
                class="q-item"
                aria-selected={isSel ? 'true' : 'false'}
                onClick={() => selectItem(item.target)}
              >
                <div class="q-item-top">
                  <span class={`tag ${item.tagClass}`}>{item.tag}</span>
                </div>
                <div class="q-item-title">{item.title}</div>
                <div class="q-item-meta">{item.meta}</div>
              </button>
            );
          })}
        </div>
      </section>

      <section class="detail-col" aria-label="样本检查详情">
        <MobileBackBar label={selected?.id.slice(0, 18)} onBack={() => onDrillChange('list')} />
        {feedback && <NoticeStrip tone={feedback.tone} message={feedback.text} />}

        {selectedChange && (
          <>
            <AccessionStrip
              nodes={[
                ...(selectedChange.candidate ? [{ label: `closeout:${selectedChange.candidate.closeout.slice(0, 10)}` }] : []),
                { label: `change:${selectedChange.id.slice(0, 12)}`, active: true },
                { label: selectedChange.entry, onClick: selectedChange.state === 'applied' ? () => onNavigateKb(selectedChange.entry) : undefined },
              ]}
            />
            <div class="folio-body">
              <div class="folio-head">
                <div>
                  <h1>{selectedChange.entry}</h1>
                  <div class="folio-sub">
                    变更 SHA <span class="mono">{selectedChange.id}</span>
                  </div>
                </div>
                <span class={`tag ${selectedChange.state === 'pending' ? 'tag-warn' : 'tag-ok'}`}>
                  {selectedChange.operation.toUpperCase()} · {selectedChange.state.toUpperCase()}
                </span>
              </div>

              <MetaStrip
                cells={[
                  { key: 'Baseline SHA-256', value: shortHash(selectedChange.beforeSha256) },
                  { key: 'Result SHA-256', value: shortHash(selectedChange.afterSha256) },
                  { key: 'Evidence Sources', value: selectedChange.sources.join(', ') || 'none' },
                ]}
              />

              {selectedChange.review && (
                <NoticeStrip
                  tone="info"
                  message={`关系判定 (${selectedChange.review.relationship}): ${selectedChange.review.rationale}`}
                />
              )}

              <SplitDiffProof
                leftTitle="Before (基线内容)"
                leftSubtitle={shortHash(selectedChange.beforeSha256)}
                leftBody={selectedChange.before ?? ''}
                rightTitle="After (拟应用内容)"
                rightSubtitle={shortHash(selectedChange.afterSha256)}
                rightBody={selectedChange.after}
              />
            </div>

            <div class="action-bar">
              <span class="folio-sub">CAS 前置校验：应用前会核验基线 SHA 与文件状态一致</span>
              <div class="btn-row">
                {selectedChange.state === 'applied' && (
                  <button type="button" class="btn" onClick={() => onNavigateKb(selectedChange.entry)}>
                    在知识库中查看
                  </button>
                )}
                {selectedChange.state === 'pending' && (
                  <button
                    type="button"
                    class="btn btn-primary"
                    disabled={busy}
                    onClick={() => void runMutation(async () => {
                      const res = await bridge.applyWikiChange(selectedChange.id, {
                        expectedBaselineSha256: selectedChange.beforeSha256,
                      }, workspace);
                      return res.replayed
                        ? `变更 ${res.id.slice(0, 12)} 此前已应用（幂等重放）`
                        : `已批准并发布至 ${res.entry}`;
                    })}
                  >
                    批准并应用变更 (kb apply)
                  </button>
                )}
              </div>
            </div>
          </>
        )}

        {selectedCandidate && selectedHarvest && (
          <>
            <AccessionStrip
              nodes={[
                ...(selectedHarvest.sessionId ? [{ label: `session:${selectedHarvest.sessionId}`, onClick: () => onNavigateSession(selectedHarvest.sessionId!, 'host') }] : []),
                { label: `closeout:${selectedHarvest.closeoutId.slice(0, 10)}` },
                { label: `cand:${String(selectedCandidate.id ?? '').slice(0, 10)}`, active: true },
              ]}
            />
            <div class="folio-body">
              <div class="folio-head">
                <div>
                  <h1>{String(selectedCandidate.title ?? '收获候选知识')}</h1>
                  <div class="folio-sub">Closeout: {selectedHarvest.closeoutId}</div>
                </div>
                <span class="tag tag-info">{String(selectedCandidate.candidate_kind ?? 'reference')}</span>
              </div>
              <pre class="code-pre">{String(selectedCandidate.content ?? '')}</pre>

              <div class="inline-drawer">
                <div class="sub-heading">发布为正式 Reference 或路由至 Skill 流程</div>
                <div class="form-grid">
                  <div class="field-group">
                    <label class="field-label" for="pub-title">发布标题 Title</label>
                    <input
                      id="pub-title"
                      class="text-input"
                      placeholder={String(selectedCandidate.title ?? '输入知识条目标题')}
                      value={publishTitle}
                      onInput={e => setPublishTitle((e.target as HTMLInputElement).value)}
                    />
                  </div>
                  <div class="field-group">
                    <label class="field-label" for="pub-entry">Wiki Entry ID (可选)</label>
                    <input
                      id="pub-entry"
                      class="text-input"
                      placeholder="entries/example-note"
                      value={publishEntry}
                      onInput={e => setPublishEntry((e.target as HTMLInputElement).value)}
                    />
                  </div>
                  <div class="field-group">
                    <label class="field-label" for="route-skill">目标 Skill ID (路由至 Skill Design/Evolve)</label>
                    <input
                      id="route-skill"
                      class="text-input"
                      placeholder="例如 ew-orchestrate"
                      value={routeSkill}
                      onInput={e => setRouteSkill((e.target as HTMLInputElement).value)}
                    />
                  </div>
                </div>
              </div>
            </div>

            <div class="action-bar">
              <span class="folio-sub">候选 ID: {String(selectedCandidate.id ?? '').slice(0, 16)}</span>
              <div class="btn-row">
                <button
                  type="button"
                  class="btn"
                  disabled={busy}
                  onClick={() => void runMutation(async () => {
                    await bridge.routeCandidate({
                      closeoutId: selectedHarvest.closeoutId,
                      candidateId: String(selectedCandidate.id ?? ''),
                      route: 'skill-design',
                      status: 'routed',
                      skillId: routeSkill || undefined,
                    }, workspace);
                    return '已标记路由至 ew-skill-design';
                  })}
                >
                  路由至 Skill Design
                </button>
                <button
                  type="button"
                  class="btn"
                  disabled={busy}
                  onClick={() => void runMutation(async () => {
                    await bridge.routeCandidate({
                      closeoutId: selectedHarvest.closeoutId,
                      candidateId: String(selectedCandidate.id ?? ''),
                      route: 'skill-addition',
                      status: 'routed',
                      skillId: routeSkill || undefined,
                    }, workspace);
                    return '已标记路由至 Skill Addition';
                  })}
                >
                  路由至 Skill Addition
                </button>
                <button
                  type="button"
                  class="btn btn-primary"
                  disabled={busy}
                  onClick={() => void runMutation(async () => {
                    const res = await bridge.publishCandidate({
                      closeoutId: selectedHarvest.closeoutId,
                      candidateId: String(selectedCandidate.id ?? ''),
                      title: publishTitle.trim() || String(selectedCandidate.title ?? 'Harvested Reference'),
                      entry: publishEntry.trim() || undefined,
                    }, workspace);
                    return `已发布为 ${res.id}`;
                  })}
                >
                  发布为 Reference
                </button>
              </div>
            </div>
          </>
        )}

        {selectedConflict && (
          <>
            <div class="folio-body">
              <div class="folio-head">
                <div>
                  <h1>知识冲突裁决 · {selectedConflict.conflict_id}</h1>
                  <div class="folio-sub">{selectedConflict.reason}</div>
                </div>
                <span class="tag tag-err">{selectedConflict.status}</span>
              </div>
              <MetaStrip
                cells={[
                  { key: 'Left Target', value: <button type="button" class="link-chip" onClick={() => onNavigateKb(selectedConflict.left_id)}>{selectedConflict.left_id}</button> },
                  { key: 'Right Target', value: selectedConflict.right_id ? <button type="button" class="link-chip" onClick={() => onNavigateKb(selectedConflict.right_id)}>{selectedConflict.right_id}</button> : 'evidence feedback' },
                  { key: 'Relation / Score', value: `${selectedConflict.relation} (${selectedConflict.score.toFixed(2)})` },
                ]}
              />
              <pre class="code-pre">{JSON.stringify(selectedConflict.evidence, null, 2)}</pre>
            </div>
            <div class="action-bar">
              <span class="folio-sub">裁决仅更新遥测状态，不直接覆盖源文件</span>
              <div class="btn-row">
                <button
                  type="button"
                  class="btn"
                  disabled={busy}
                  onClick={() => void runMutation(async () => {
                    await bridge.resolveConflict({ conflictId: selectedConflict.conflict_id, status: 'dismissed', rationale: 'Resolved via Evolve Studio Triage' }, workspace);
                    return `已标记忽略冲突 ${selectedConflict.conflict_id}`;
                  })}
                >
                  忽略冲突 (Dismiss)
                </button>
                <button
                  type="button"
                  class="btn btn-primary"
                  disabled={busy}
                  onClick={() => void runMutation(async () => {
                    await bridge.resolveConflict({ conflictId: selectedConflict.conflict_id, status: 'resolved_merged', rationale: 'Merged via Evolve Studio Triage' }, workspace);
                    return `已标记合并不一致冲突 ${selectedConflict.conflict_id}`;
                  })}
                >
                  标记已合并 (Merged)
                </button>
              </div>
            </div>
          </>
        )}

        {selectedReminder && (
          <>
            <div class="folio-body">
              <div class="folio-head">
                <div>
                  <h1>提醒事项 · {selectedReminder.kind}</h1>
                  <div class="folio-sub">ID: {selectedReminder.id}</div>
                </div>
                <span class="tag tag-warn">{selectedReminder.host ?? 'workflow'}</span>
              </div>
              <p class="prose-block">{selectedReminder.summary}</p>
              <MetaStrip
                cells={[
                  { key: 'Session', value: selectedReminder.session_id },
                  { key: 'Signals', value: selectedReminder.signals.join(', ') || 'none' },
                  { key: 'Recommended', value: selectedReminder.recommended_command },
                ]}
              />
            </div>
            <div class="action-bar">
              <button type="button" class="btn" onClick={() => onNavigateSession(selectedReminder.session_id, selectedReminder.host ? 'host' : 'workflow')}>
                查看关联会话
              </button>
              <button
                type="button"
                class="btn btn-primary"
                disabled={busy}
                onClick={() => void runMutation(async () => {
                  const res = await bridge.ackReminder(selectedReminder.id, workspace);
                  return `已确认 ${res.acknowledged} 条提醒（剩余 ${res.remaining} 条）`;
                })}
              >
                确认提醒 (Ack)
              </button>
            </div>
          </>
        )}

        {selectedHookJob && (
          <>
            <div class="folio-body">
              <div class="folio-head">
                <div>
                  <h1>Hook 提取作业 · {selectedHookJob.id}</h1>
                  <div class="folio-sub">Transcript: {selectedHookJob.transcript_path}</div>
                </div>
                <span class={`tag ${selectedHookJob.state === 'failed' ? 'tag-err' : 'tag-info'}`}>{selectedHookJob.state.toUpperCase()}</span>
              </div>
              {selectedHookJob.last_error && <NoticeStrip tone="error" message={selectedHookJob.last_error} />}
              <MetaStrip
                cells={[
                  { key: 'Host', value: selectedHookJob.host },
                  { key: 'Session', value: selectedHookJob.session },
                  { key: 'Attempts', value: selectedHookJob.attempts },
                ]}
              />
            </div>
            <div class="action-bar">
              <button type="button" class="btn" onClick={() => onNavigateSession(selectedHookJob.session, 'host')}>
                在会话查看器中打开
              </button>
              <button
                type="button"
                class="btn btn-primary"
                disabled={busy}
                onClick={() => void runMutation(async () => {
                  const res = await bridge.retryHookJobs(selectedHookJob.id, workspace);
                  return `已重新入队 ${res.retried} 个 Hook 作业`;
                })}
              >
                重试提取作业 (Retry)
              </button>
            </div>
          </>
        )}

        {selectedCloseout && (
          <>
            <div class="folio-body">
              <div class="folio-head">
                <div>
                  <h1>Session 收尾队列 · {selectedCloseout.session_id}</h1>
                  <div class="folio-sub">Receipt: {selectedCloseout.receipt_id}</div>
                </div>
                <span class={`tag ${selectedCloseout.state === 'failed' ? 'tag-err' : 'tag-warn'}`}>{selectedCloseout.state.toUpperCase()}</span>
              </div>
              {selectedCloseout.last_error && <NoticeStrip tone="error" message={selectedCloseout.last_error} />}
              <pre class="code-pre">{JSON.stringify(selectedCloseout.receipt, null, 2)}</pre>
            </div>
            <div class="action-bar">
              <button type="button" class="btn" onClick={() => onNavigateSession(selectedCloseout.session_id, 'workflow')}>
                前往 Workflow Session
              </button>
            </div>
          </>
        )}

        {selectedUnharvested && (
          <>
            <div class="folio-body">
              <div class="folio-head">
                <div>
                  <h1>未收获 Workflow Session · {selectedUnharvested.id}</h1>
                  <div class="folio-sub">Completed: {selectedUnharvested.completed_at}</div>
                </div>
                <span class="tag tag-warn">UNHARVESTED</span>
              </div>
              <MetaStrip
                cells={[
                  { key: 'Closeout Command', value: selectedUnharvested.closeout_command },
                  { key: 'Review Command', value: selectedUnharvested.review_command },
                  { key: 'Evolve Signals', value: selectedUnharvested.evolve_signals.join(', ') || 'none' },
                ]}
              />
            </div>
            <div class="action-bar">
              <button type="button" class="btn" onClick={() => onNavigateSession(selectedUnharvested.id, 'workflow')}>
                前往 Workflow Session
              </button>
              <button
                type="button"
                class="btn btn-primary"
                disabled={busy}
                onClick={() => void runMutation(async () => {
                  const res = await bridge.completeWorkflow({ sessionId: selectedUnharvested.id }, workspace) as { closeout_command?: string };
                  return res?.closeout_command
                    ? `已刷新收尾队列：${res.closeout_command}`
                    : `已将 ${selectedUnharvested.id} 加入收尾入队`;
                })}
              >
                入队收尾候选 (Complete Session)
              </button>
            </div>
          </>
        )}

        {!selectedChange && !selectedCandidate && !selectedConflict && !selectedReminder && !selectedHookJob && !selectedCloseout && !selectedUnharvested && !loading && (
          <EmptyState
            title="选择左侧待办项"
            description="点击队列中的 Wiki 草案、收尾候选、冲突或 Hook 作业，即可在此检查 Diff 与执行治理。"
          />
        )}
      </section>
    </div>
  );
}
