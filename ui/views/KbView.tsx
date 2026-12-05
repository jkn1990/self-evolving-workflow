import { useEffect, useState } from 'preact/hooks';
import type { KnowledgeKind, KnowledgeScope } from '../../src/kb.js';
import type { PanelKnowledgeDetailDto, PanelKnowledgeItemDto, PanelWikiChangeDto } from '../../src/panel/types.js';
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

export function KbView({
  bridge,
  workspace,
  scope,
  initialSelectedId,
  drill,
  onDrillChange,
  onNavigateTriage,
  onRefreshOverview,
  refreshKey,
}: {
  bridge: PanelBridge;
  workspace?: string;
  scope: KnowledgeScope;
  initialSelectedId?: string;
  drill: 'list' | 'detail';
  onDrillChange: (next: 'list' | 'detail') => void;
  onNavigateTriage: () => void;
  onRefreshOverview: () => void;
  refreshKey: number;
}) {
  const [query, setQuery] = useState('');
  const [searchMode, setSearchMode] = useState<'merged' | 'context'>('merged');
  const [kindFilter, setKindFilter] = useState<KnowledgeKind | ''>('');
  const [items, setItems] = useState<PanelKnowledgeItemDto[]>([]);
  const [contextSummary, setContextSummary] = useState<{ constraints: number; references: number; episodic: number; notice?: string } | null>(null);
  const [selectedId, setSelectedId] = useState<string | undefined>(initialSelectedId);
  const [detail, setDetail] = useState<PanelKnowledgeDetailDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [drawer, setDrawer] = useState<'none' | 'add-episodic' | 'edit-episodic' | 'propose-wiki'>('none');
  const [stagedChange, setStagedChange] = useState<PanelWikiChangeDto | null>(null);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'error' | 'warn'; text: string } | null>(null);

  // Form states
  const [epiContent, setEpiContent] = useState('');
  const [epiType, setEpiType] = useState('work_fact');
  const [epiScene, setEpiScene] = useState('');
  const [epiSources, setEpiSources] = useState('');

  const [wikiOp, setWikiOp] = useState<'create' | 'update' | 'promote' | 'retire'>('update');
  const [wikiEntry, setWikiEntry] = useState('');
  const [wikiTitle, setWikiTitle] = useState('');
  const [wikiMode, setWikiMode] = useState<'reference' | 'constraint'>('reference');
  const [wikiBody, setWikiBody] = useState('');
  const [wikiEvidence, setWikiEvidence] = useState('manual:evolve-studio');

  const loadList = async (searchText = query, activeMode = searchMode, activeKind = kindFilter, clearNotice = false) => {
    setLoading(true);
    if (clearNotice) setNotice(null);
    try {
      if (searchText.trim()) {
        const res = await bridge.searchKb({
          query: searchText.trim(),
          mode: activeMode,
          from: 'kb',
          scope,
          kind: activeKind || undefined,
          limit: 50,
        }, workspace);
        if (activeMode === 'context') {
          const constraints = (res.constraints as PanelKnowledgeItemDto[] | undefined) ?? [];
          const references = (res.references as PanelKnowledgeItemDto[] | undefined) ?? [];
          const episodic = (res.episodic as PanelKnowledgeItemDto[] | undefined) ?? [];
          setContextSummary({
            constraints: constraints.length,
            references: references.length,
            episodic: episodic.length,
            notice: typeof res.constraints_notice === 'string' ? res.constraints_notice : undefined,
          });
          const merged = [...constraints, ...references, ...episodic];
          setItems(merged);
          setSelectedId(prev => prev ?? merged[0]?.id);
        } else {
          setContextSummary(null);
          const results = ((res.results as Array<PanelKnowledgeItemDto & { source?: string }>) ?? [])
            .filter(item => item.source !== 'code');
          setItems(results);
          setSelectedId(prev => prev ?? results[0]?.id);
        }
      } else {
        setContextSummary(null);
        const listed = await bridge.listKb({
          scope,
          kind: activeKind || undefined,
          status: 'active',
          limit: 60,
        }, workspace);
        setItems(listed.results);
        setSelectedId(prev => prev ?? listed.results[0]?.id);
      }
    } catch (err) {
      setNotice({ tone: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (initialSelectedId) setSelectedId(initialSelectedId);
  }, [initialSelectedId]);

  useEffect(() => {
    void loadList(query, searchMode, kindFilter);
  }, [scope, workspace, kindFilter, refreshKey]);

  useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    void bridge.getKbItem(selectedId, { scope }, workspace)
      .then(res => {
        if (!cancelled) setDetail(res);
      })
      .catch(err => {
        if (!cancelled) setNotice({ tone: 'error', text: err instanceof Error ? err.message : String(err) });
      });
    return () => { cancelled = true; };
  }, [selectedId, scope, workspace, refreshKey]);

  const openWikiProposalDrawer = (op: 'create' | 'update' | 'promote' | 'retire') => {
    const rec = detail?.record;
    setWikiOp(op);
    setWikiEntry(op === 'create' ? 'entries/' : (rec?.rawId ?? 'entries/'));
    setWikiTitle(rec?.title ?? '');
    setWikiMode(op === 'promote' ? 'constraint' : (rec?.kind === 'constraint' ? 'constraint' : 'reference'));
    setWikiBody(op === 'create' ? '' : (rec?.content ?? ''));
    setWikiEvidence(rec?.sources?.join(', ') || 'manual:evolve-studio');
    setStagedChange(null);
    setDrawer('propose-wiki');
  };

  const openEditEpisodicDrawer = () => {
    const rec = detail?.record;
    if (!rec) return;
    setEpiContent(rec.content);
    setEpiType(rec.type ?? 'work_fact');
    setEpiScene(rec.scene ?? '');
    setEpiSources(rec.sources.join(', '));
    setDrawer('edit-episodic');
  };

  const submitEpisodicAdd = async (evt: Event) => {
    evt.preventDefault();
    setBusy(true);
    setNotice(null);
    try {
      const saved = await bridge.addEpisodic({
        content: epiContent,
        type: epiType,
        scene: epiScene || undefined,
        sources: epiSources.split(',').map(s => s.trim()).filter(Boolean),
        scope: scope === 'global' ? 'global' : 'project',
      }, workspace) as { id?: string };
      setDrawer('none');
      setEpiContent('');
      setNotice({ tone: 'ok', text: `已保存 Episodic 记忆 ${saved?.id ?? ''}` });
      await loadList();
      if (saved?.id) setSelectedId(saved.id);
      onRefreshOverview();
    } catch (err) {
      setNotice({ tone: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const submitEpisodicEdit = async (evt: Event) => {
    evt.preventDefault();
    if (!detail) return;
    setBusy(true);
    setNotice(null);
    try {
      await bridge.updateEpisodic({
        id: detail.record.rawId,
        content: epiContent,
        type: epiType,
        scene: epiScene || undefined,
        sources: epiSources ? epiSources.split(',').map(s => s.trim()).filter(Boolean) : undefined,
        layerScope: detail.record.scope,
      }, workspace);
      setDrawer('none');
      setNotice({ tone: 'ok', text: `已更新记忆 ${detail.record.id}` });
      await loadList();
      const updated = await bridge.getKbItem(detail.record.id, { scope }, workspace);
      setDetail(updated);
    } catch (err) {
      setNotice({ tone: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const submitProposeWiki = async (evt: Event) => {
    evt.preventDefault();
    setBusy(true);
    setNotice(null);
    try {
      const evidence = wikiEvidence.split(',').map(s => s.trim()).filter(Boolean);
      const change = await bridge.proposeWikiChange({
        scope: scope === 'global' ? 'global' : 'project',
        operation: wikiOp,
        entry: wikiEntry.trim(),
        title: wikiOp === 'retire' ? undefined : (wikiTitle.trim() || undefined),
        mode: wikiOp === 'update' || wikiOp === 'create' ? wikiMode : undefined,
        body: wikiOp === 'retire' ? undefined : wikiBody,
        evidence: evidence.length ? evidence : ['manual:evolve-studio'],
      }, workspace);
      setStagedChange(change);
      setNotice({ tone: 'warn', text: `已生成草案 ${change.id.slice(0, 12)}，请核对 Before/After Diff 后再批准应用` });
      onRefreshOverview();
    } catch (err) {
      setNotice({ tone: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const applyStaged = async () => {
    if (!stagedChange) return;
    setBusy(true);
    try {
      const res = await bridge.applyWikiChange(stagedChange.id, {
        scope: scope === 'global' ? 'global' : 'project',
        expectedBaselineSha256: stagedChange.beforeSha256,
      }, workspace);
      setDrawer('none');
      setStagedChange(null);
      setNotice({ tone: 'ok', text: `已发布 Wiki 条目 ${res.entry}` });
      await loadList();
      onRefreshOverview();
    } catch (err) {
      setNotice({ tone: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const rec = detail?.record;

  return (
    <div class="studio-shell" data-drill={drill}>
      <section class="queue-col" aria-label="知识库检索与列表">
        <div class="col-header">
          <div class="col-head-meta">
            <h2>知识索引 Knowledge</h2>
            <div class="folio-sub">Scope: {scope} · 共 {items.length} 条</div>
          </div>
          <div class="btn-row">
            <button
              type="button"
              class="btn btn-sm"
              onClick={() => { setEpiContent(''); setEpiScene(''); setEpiSources(''); setDrawer('add-episodic'); onDrillChange('detail'); }}
            >
              + 记忆
            </button>
            <button
              type="button"
              class="btn btn-sm btn-primary"
              onClick={() => { openWikiProposalDrawer('create'); onDrillChange('detail'); }}
            >
              + Wiki 草案
            </button>
          </div>
        </div>

        <form
          class="search-box-wrap"
          onSubmit={evt => { evt.preventDefault(); void loadList(query, searchMode, kindFilter, true); }}
        >
          <div class="search-row">
            <input
              type="search"
              class="text-input"
              placeholder="检索约束、参考条目或记忆..."
              value={query}
              onInput={e => setQuery((e.target as HTMLInputElement).value)}
              aria-label="知识检索词"
            />
            <button type="submit" class="btn btn-primary btn-sm">检索</button>
          </div>
          <div class="search-row">
            <span class="util-label">模式:</span>
            <div class="seg-group" role="group" aria-label="检索模式">
              <button type="button" class="seg-btn" aria-pressed={searchMode === 'merged' ? 'true' : 'false'} onClick={() => setSearchMode('merged')}>
                Merged 排序
              </button>
              <button type="button" class="seg-btn" aria-pressed={searchMode === 'context' ? 'true' : 'false'} onClick={() => setSearchMode('context')}>
                Context Gate
              </button>
            </div>
          </div>
        </form>

        <div class="filter-strip" role="group" aria-label="知识类型过滤">
          {([
            ['', '全部'],
            ['constraint', 'Constraint'],
            ['reference', 'Reference'],
            ['episodic', 'Episodic'],
          ] as Array<[KnowledgeKind | '', string]>).map(([val, label]) => (
            <button
              key={val || 'all'}
              type="button"
              class="filter-btn"
              aria-pressed={kindFilter === val ? 'true' : 'false'}
              onClick={() => setKindFilter(val)}
            >
              {label}
            </button>
          ))}
        </div>

        {contextSummary && (
          <div class="notice-strip" style="border-left:0;border-right:0;">
            <span class="mono" style="font-size:12px;">
              Context Gate: {contextSummary.constraints} 约束 / {contextSummary.references} 参考 / {contextSummary.episodic} 记忆
              {contextSummary.notice ? ` · ${contextSummary.notice}` : ''}
            </span>
          </div>
        )}

        <div class="queue-list">
          {loading && items.length === 0 && (
            <div class="folio-body">
              <div class="skeleton-block" style="width:80%;" />
              <div class="skeleton-block" style="width:65%;" />
            </div>
          )}
          {!loading && items.length === 0 && (
            <div class="folio-body">
              <EmptyState
                title="未检索到知识记录"
                description="尝试清空关键词，或点击右上角新增 Episodic 记忆 / 起草 Wiki 条目。"
              />
            </div>
          )}
          {items.map(item => (
            <button
              key={`${item.scope}:${item.id}`}
              type="button"
              class="q-item"
              data-superseded={item.status === 'deprecated' || Boolean(item.supersededBy) ? 'true' : 'false'}
              aria-selected={selectedId === item.id ? 'true' : 'false'}
              onClick={() => { setSelectedId(item.id); setDrawer('none'); onDrillChange('detail'); }}
            >
              <div class="q-item-top">
                <span class={`tag ${item.kind === 'constraint' ? 'tag-warn' : item.kind === 'reference' ? 'tag-info' : 'tag-ok'}`}>
                  {item.kind.toUpperCase()} · {item.scope}
                </span>
                {item.score !== undefined && <span class="mono folio-sub">{item.score.toFixed(2)}</span>}
              </div>
              <div class="q-item-title">{item.title}</div>
              <div class="q-item-meta">{item.id} · {item.authority}</div>
            </button>
          ))}
        </div>
      </section>

      <section class="detail-col" aria-label="知识详情档案">
        <MobileBackBar label={selectedId} onBack={() => onDrillChange('list')} />
        {notice && <NoticeStrip tone={notice.tone} message={notice.text} />}

        {drawer === 'add-episodic' && (
          <form class="folio-body" onSubmit={submitEpisodicAdd}>
            <div class="folio-head">
              <div>
                <h1>新增 Episodic 记忆 ({scope === 'global' ? 'global' : 'project'})</h1>
                <div class="folio-sub">保留实时纠错与决策证据（自动执行冲突启发式扫描）</div>
              </div>
              <button type="button" class="btn btn-sm" onClick={() => setDrawer('none')}>取消</button>
            </div>
            <div class="form-grid">
              <div class="field-group">
                <label class="field-label" for="add-type">Type</label>
                <select id="add-type" class="select-input" value={epiType} onChange={e => setEpiType((e.target as HTMLSelectElement).value)}>
                  <option value="work_fact">work_fact</option>
                  <option value="correction">correction</option>
                  <option value="verified_fix">verified_fix</option>
                  <option value="error">error</option>
                </select>
              </div>
              <div class="field-group">
                <label class="field-label" for="add-scene">Scene (可选)</label>
                <input id="add-scene" class="text-input" value={epiScene} onInput={e => setEpiScene((e.target as HTMLInputElement).value)} placeholder="e.g. build / review" />
              </div>
            </div>
            <div class="field-group">
              <label class="field-label" for="add-sources">Evidence Sources (逗号分隔)</label>
              <input id="add-sources" class="text-input" value={epiSources} onInput={e => setEpiSources((e.target as HTMLInputElement).value)} placeholder="msg-12, src/http.ts:45" />
            </div>
            <div class="field-group">
              <label class="field-label" for="add-content">内容 Content</label>
              <textarea id="add-content" class="textarea-input" required value={epiContent} onInput={e => setEpiContent((e.target as HTMLTextAreaElement).value)} />
            </div>
            <div class="btn-row">
              <button type="submit" class="btn btn-primary" disabled={busy}>保存 Episodic 记忆</button>
            </div>
          </form>
        )}

        {drawer === 'edit-episodic' && detail && (
          <form class="folio-body" onSubmit={submitEpisodicEdit}>
            <div class="folio-head">
              <div>
                <h1>编辑 Episodic · {detail.record.id}</h1>
                <div class="folio-sub">修改前当前版本将归档至 memory_history</div>
              </div>
              <button type="button" class="btn btn-sm" onClick={() => setDrawer('none')}>取消</button>
            </div>
            <div class="form-grid">
              <div class="field-group">
                <label class="field-label" for="ed-type">Type</label>
                <input id="ed-type" class="text-input" value={epiType} onInput={e => setEpiType((e.target as HTMLInputElement).value)} />
              </div>
              <div class="field-group">
                <label class="field-label" for="ed-scene">Scene</label>
                <input id="ed-scene" class="text-input" value={epiScene} onInput={e => setEpiScene((e.target as HTMLInputElement).value)} />
              </div>
            </div>
            <div class="field-group">
              <label class="field-label" for="ed-src">Evidence Sources (留空保持现有 provenance)</label>
              <input id="ed-src" class="text-input" value={epiSources} onInput={e => setEpiSources((e.target as HTMLInputElement).value)} />
            </div>
            <div class="field-group">
              <label class="field-label" for="ed-content">Content</label>
              <textarea id="ed-content" class="textarea-input" required value={epiContent} onInput={e => setEpiContent((e.target as HTMLTextAreaElement).value)} />
            </div>
            <div class="btn-row">
              <button type="submit" class="btn btn-primary" disabled={busy}>提交更新</button>
            </div>
          </form>
        )}

        {drawer === 'propose-wiki' && (
          <div class="folio-body">
            <div class="folio-head">
              <div>
                <h1>受治理 Wiki 变更草案 ({wikiOp.toUpperCase()})</h1>
                <div class="folio-sub">遵循 Knowlege Gate：所有正式知识必须经 propose 生成 SHA Diff 后方能 apply</div>
              </div>
              <button type="button" class="btn btn-sm" onClick={() => { setDrawer('none'); setStagedChange(null); }}>关闭</button>
            </div>

            {!stagedChange ? (
              <form style="display:flex;flex-direction:column;gap:12px;" onSubmit={submitProposeWiki}>
                <div class="form-grid">
                  <div class="field-group">
                    <label class="field-label" for="w-entry">Entry ID (例如 entries/my-rule)</label>
                    <input id="w-entry" class="text-input" required value={wikiEntry} onInput={e => setWikiEntry((e.target as HTMLInputElement).value)} />
                  </div>
                  <div class="field-group">
                    <label class="field-label" for="w-mode">Mode</label>
                    <select id="w-mode" class="select-input" value={wikiMode} onChange={e => setWikiMode((e.target as HTMLSelectElement).value as 'reference' | 'constraint')}>
                      <option value="reference">reference</option>
                      <option value="constraint">constraint</option>
                    </select>
                  </div>
                </div>
                {wikiOp !== 'retire' && (
                  <>
                    <div class="field-group">
                      <label class="field-label" for="w-title">Title</label>
                      <input id="w-title" class="text-input" required={wikiOp === 'create'} value={wikiTitle} onInput={e => setWikiTitle((e.target as HTMLInputElement).value)} />
                    </div>
                    <div class="field-group">
                      <label class="field-label" for="w-body">Markdown Body</label>
                      <textarea id="w-body" class="textarea-input" required value={wikiBody} onInput={e => setWikiBody((e.target as HTMLTextAreaElement).value)} />
                    </div>
                  </>
                )}
                <div class="field-group">
                  <label class="field-label" for="w-ev">Evidence (必填单行来源，逗号分隔)</label>
                  <input id="w-ev" class="text-input" required value={wikiEvidence} onInput={e => setWikiEvidence((e.target as HTMLInputElement).value)} />
                </div>
                <div class="btn-row">
                  <button type="submit" class="btn btn-primary" disabled={busy}>生成待审草案 (kb propose)</button>
                </div>
              </form>
            ) : (
              <>
                <MetaStrip
                  cells={[
                    { key: 'Change ID', value: stagedChange.id.slice(0, 16) },
                    { key: 'Baseline SHA', value: shortHash(stagedChange.beforeSha256) },
                    { key: 'Result SHA', value: shortHash(stagedChange.afterSha256) },
                  ]}
                />
                <SplitDiffProof
                  leftTitle="Before (当前文件)"
                  leftSubtitle={shortHash(stagedChange.beforeSha256)}
                  leftBody={stagedChange.before ?? ''}
                  rightTitle="After (草案内容)"
                  rightSubtitle={shortHash(stagedChange.afterSha256)}
                  rightBody={stagedChange.after}
                />
                <div class="btn-row">
                  <button type="button" class="btn btn-primary" disabled={busy} onClick={() => void applyStaged()}>
                    批准并应用此变更 (kb apply)
                  </button>
                  <button type="button" class="btn" onClick={onNavigateTriage}>
                    留待 Triage 队列审核
                  </button>
                </div>
              </>
            )}
          </div>
        )}

        {drawer === 'none' && rec && detail && (
          <>
            <AccessionStrip
              nodes={[
                { label: `${rec.storageKind}:${rec.scope}` },
                { label: rec.kind },
                { label: rec.id, active: true },
                ...(detail.backlinks.slice(0, 3).map(b => ({ label: `backlink:${b}`, onClick: () => setSelectedId(b) }))),
              ]}
            />
            <div class="folio-body">
              <div class="folio-head">
                <div>
                  <h1>{rec.title}</h1>
                  <div class="folio-sub">
                    {rec.id} · authority: {rec.authority}
                  </div>
                </div>
                <div class="btn-row">
                  <span class={`tag ${rec.status === 'active' ? 'tag-ok' : 'tag-void'}`}>{rec.status.toUpperCase()}</span>
                </div>
              </div>

              <MetaStrip
                cells={[
                  { key: 'Kind / Storage', value: `${rec.kind} / ${rec.storageKind}` },
                  { key: 'Sources', value: rec.sources.join(', ') || 'none' },
                  { key: 'Scope / Categories', value: [...(rec.entryScope ?? []), ...(rec.categories ?? [])].join(', ') || rec.scope },
                ]}
              />

              <pre class="code-pre">{rec.content}</pre>

              {detail.history.length > 0 && (
                <div>
                  <div class="sub-heading">版本归档历史 (memory_history)</div>
                  <div class="table-wrap">
                    <table class="ledger-table">
                      <thead>
                        <tr><th>Version</th><th>Reason</th><th>Updated</th><th>Content</th></tr>
                      </thead>
                      <tbody>
                        {detail.history.map(h => (
                          <tr key={`${h.version}-${h.archivedAt}`}>
                            <td class="mono">v{h.version}</td>
                            <td>{h.reason}</td>
                            <td class="mono">{h.archivedAt}</td>
                            <td>{h.content.slice(0, 120)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {(detail.lineage.supersedes.length > 0 || detail.lineage.superseded_by.length > 0 || detail.lineage.conflicts.length > 0) && (
                <div>
                  <div class="sub-heading">血缘与冲突记录 Lineage</div>
                  <div class="btn-row">
                    {detail.lineage.supersedes.map(e => (
                      <button key={e.id} type="button" class="link-chip" onClick={() => setSelectedId(e.to_id)}>
                        supersedes &rarr; {e.to_id}
                      </button>
                    ))}
                    {detail.lineage.superseded_by.map(e => (
                      <button key={e.id} type="button" class="link-chip" onClick={() => setSelectedId(e.from_id)}>
                        superseded_by &larr; {e.from_id}
                      </button>
                    ))}
                    {detail.lineage.conflicts.map(c => (
                      <span key={c.conflict_id} class="tag tag-err">
                        conflict:{c.conflict_id} ({c.status})
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </div>

            <div class="action-bar">
              <div class="btn-row">
                {(['adopted', 'helpful', 'ineffective', 'conflict'] as const).map(outcome => (
                  <button
                    key={outcome}
                    type="button"
                    class="btn btn-sm"
                    disabled={busy}
                    onClick={() => void (async () => {
                      setBusy(true);
                      try {
                        await bridge.feedbackKb(rec.id, outcome, scope, workspace);
                        setNotice({ tone: 'ok', text: `已记录反馈 outcome=${outcome}` });
                      } catch (err) {
                        setNotice({ tone: 'error', text: err instanceof Error ? err.message : String(err) });
                      } finally {
                        setBusy(false);
                      }
                    })()}
                  >
                    反馈: {outcome}
                  </button>
                ))}
              </div>
              <div class="btn-row">
                {rec.storageKind === 'memory' ? (
                  <>
                    <button type="button" class="btn btn-sm" onClick={openEditEpisodicDrawer}>编辑 Episodic</button>
                    <button
                      type="button"
                      class="btn btn-sm btn-danger"
                      disabled={busy}
                      onClick={() => void (async () => {
                        setBusy(true);
                        try {
                          await bridge.deleteEpisodic(rec.rawId, rec.scope, workspace);
                          setSelectedId(undefined);
                          setDetail(null);
                          setNotice({ tone: 'ok', text: `已归档删除记忆 ${rec.id}` });
                          await loadList();
                          onRefreshOverview();
                        } catch (err) {
                          setNotice({ tone: 'error', text: err instanceof Error ? err.message : String(err) });
                        } finally {
                          setBusy(false);
                        }
                      })()}
                    >
                      删除记忆
                    </button>
                  </>
                ) : (
                  <>
                    <button type="button" class="btn btn-sm" onClick={() => openWikiProposalDrawer('update')}>
                      起草更新草案
                    </button>
                    {rec.kind === 'reference' && (
                      <button type="button" class="btn btn-sm btn-primary" onClick={() => openWikiProposalDrawer('promote')}>
                        晋升为 Constraint
                      </button>
                    )}
                    {rec.status !== 'deprecated' && (
                      <button type="button" class="btn btn-sm btn-danger" onClick={() => openWikiProposalDrawer('retire')}>
                        起草退役草案 (Retire)
                      </button>
                    )}
                  </>
                )}
              </div>
            </div>
          </>
        )}

        {drawer === 'none' && !rec && (
          <EmptyState
            title="选择左侧知识条目"
            description="支持 Merged / Context Gate 检索、溯源链回溯、Episodic CRUD 与受治理 Wiki Diff 提案。"
          />
        )}
      </section>
    </div>
  );
}
