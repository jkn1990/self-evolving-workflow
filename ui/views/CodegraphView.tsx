import { useState } from 'preact/hooks';
import type { PanelCodeSymbolResult } from '../../src/panel/types.js';
import type { PanelBridge } from '../bridge.js';
import { EmptyState, MetaStrip, MobileBackBar, NoticeStrip } from '../components/Primitives.js';

export function CodegraphView({
  bridge,
  workspace,
  codeIndexed,
  drill,
  onDrillChange,
  onRefreshOverview,
}: {
  bridge: PanelBridge;
  workspace?: string;
  codeIndexed: boolean;
  drill: 'list' | 'detail';
  onDrillChange: (next: 'list' | 'detail') => void;
  onRefreshOverview: () => void;
}) {
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<PanelCodeSymbolResult[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [symbolDetail, setSymbolDetail] = useState<Record<string, unknown> | null>(null);
  const [callers, setCallers] = useState<Array<Record<string, unknown>>>([]);
  const [callees, setCallees] = useState<Array<Record<string, unknown>>>([]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);

  const search = async (evt?: Event) => {
    evt?.preventDefault();
    if (!query.trim()) return;
    setBusy(true);
    setNotice(null);
    try {
      const list = await bridge.searchCode(query.trim(), 40, workspace);
      setHits(list);
      if (list[0]) {
        await inspectSymbol(list[0].id);
      }
    } catch (err) {
      setNotice({ tone: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const inspectSymbol = async (id: string) => {
    setSelectedId(id);
    onDrillChange('detail');
    setNotice(null);
    try {
      const [sym, inList, outList] = await Promise.all([
        bridge.getCodeSymbol(id, workspace),
        bridge.getCodeNeighbors(id, 'callers', 1, workspace).catch(() => []),
        bridge.getCodeNeighbors(id, 'callees', 1, workspace).catch(() => []),
      ]);
      setSymbolDetail(sym);
      setCallers(inList);
      setCallees(outList);
    } catch (err) {
      setNotice({ tone: 'error', text: err instanceof Error ? err.message : String(err) });
    }
  };

  const rebuild = async (mode: 'sync' | 'build') => {
    setBusy(true);
    setNotice(null);
    try {
      await bridge.rebuildCodeGraph(mode, workspace);
      setNotice({ tone: 'ok', text: mode === 'build' ? '已全量重建 CodeGraph 索引' : '已增量同步 CodeGraph 索引' });
      onRefreshOverview();
    } catch (err) {
      setNotice({ tone: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="studio-shell" data-drill={drill}>
      <section class="queue-col" aria-label="代码图谱符号搜索">
        <div class="col-header">
          <div class="col-head-meta">
            <h2>代码图谱 CodeGraph</h2>
            <div class="folio-sub">状态: {codeIndexed ? 'Index Ready' : '未建库 / 待同步'}</div>
          </div>
          <div class="btn-row">
            <button type="button" class="btn btn-sm" disabled={busy} onClick={() => void rebuild('sync')}>Sync</button>
            <button type="button" class="btn btn-sm" disabled={busy} onClick={() => void rebuild('build')}>Rebuild</button>
          </div>
        </div>

        <form class="search-box-wrap" onSubmit={search}>
          <div class="search-row">
            <input
              type="search"
              class="text-input"
              placeholder="输入符号、函数名或路径..."
              value={query}
              onInput={e => setQuery((e.target as HTMLInputElement).value)}
              aria-label="代码符号检索词"
            />
            <button type="submit" class="btn btn-primary btn-sm" disabled={busy}>查找</button>
          </div>
        </form>

        <div class="queue-list">
          {hits.length === 0 && (
            <div class="folio-body">
              <EmptyState
                title={codeIndexed ? '输入关键词检索符号' : '尚未建立代码图谱索引'}
                description={codeIndexed
                  ? '输入函数名、类名或 `path:` 过滤查询代码符号及其上下游调用关系。'
                  : '点击 Sync 增量构建当前工作区的 CodeGraph AST 索引。'}
                actionLabel={!codeIndexed ? '立即构建索引 (code sync)' : undefined}
                onAction={!codeIndexed ? () => void rebuild('sync') : undefined}
              />
            </div>
          )}
          {hits.map(hit => (
            <button
              key={hit.id}
              type="button"
              class="q-item"
              aria-selected={selectedId === hit.id ? 'true' : 'false'}
              onClick={() => void inspectSymbol(hit.id)}
            >
              <div class="q-item-top">
                <span class="tag tag-info">{hit.kind}</span>
                <span class="mono folio-sub">L{hit.startLine}-{hit.endLine}</span>
              </div>
              <div class="q-item-title">{hit.qualifiedName}</div>
              <div class="q-item-meta">{hit.filePath}</div>
            </button>
          ))}
        </div>
      </section>

      <section class="detail-col" aria-label="代码符号与调用关系">
        <MobileBackBar label={selectedId ?? undefined} onBack={() => onDrillChange('list')} />
        {notice && <NoticeStrip tone={notice.tone} message={notice.text} />}
        {symbolDetail ? (
          <div class="folio-body">
            <div class="folio-head">
              <div>
                <h1>{String(symbolDetail.title ?? '')}</h1>
                <div class="folio-sub">{String(symbolDetail.path ?? '')}:{String(symbolDetail.startLine ?? 1)}-{String(symbolDetail.endLine ?? 1)}</div>
              </div>
              <span class="tag tag-info">{String(symbolDetail.kind ?? 'symbol')}</span>
            </div>

            <MetaStrip
              cells={[
                { key: 'Callers (上游调用者)', value: `${callers.length} 处` },
                { key: 'Callees (下游被调方)', value: `${callees.length} 处` },
                { key: 'Symbol ID', value: String(symbolDetail.id ?? '') },
              ]}
            />

            <pre class="code-pre">{String(symbolDetail.content ?? '')}</pre>

            <div class="split-proof">
              <div class="proof-pane neutral-left">
                <strong>Callers (调用者)</strong>
                <div class="btn-row">
                  {callers.map((c, idx) => {
                    const node = (c.node ?? c) as { id?: string; qualifiedName?: string; name?: string };
                    return node.id ? (
                      <button key={`${node.id}-${idx}`} type="button" class="link-chip" onClick={() => void inspectSymbol(node.id!)}>
                        {node.qualifiedName ?? node.name ?? node.id}
                      </button>
                    ) : null;
                  })}
                  {callers.length === 0 && <span class="folio-sub">无上游调用边</span>}
                </div>
              </div>
              <div class="proof-pane neutral-right">
                <strong>Callees (被调用)</strong>
                <div class="btn-row">
                  {callees.map((c, idx) => {
                    const node = (c.node ?? c) as { id?: string; qualifiedName?: string; name?: string };
                    return node.id ? (
                      <button key={`${node.id}-${idx}`} type="button" class="link-chip" onClick={() => void inspectSymbol(node.id!)}>
                        {node.qualifiedName ?? node.name ?? node.id}
                      </button>
                    ) : null;
                  })}
                  {callees.length === 0 && <span class="folio-sub">无下游调用边</span>}
                </div>
              </div>
            </div>
          </div>
        ) : (
          <EmptyState
            title="选择或检索代码符号"
            description="CodeGraph 自动区分工作区源码与 `.evolve/` 内部产物，支持 callers/callees 双向追踪。"
          />
        )}
      </section>
    </div>
  );
}
