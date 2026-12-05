import { useEffect, useState } from 'preact/hooks';
import type { KnowledgeScope } from '../../src/kb.js';
import type { PanelTelemetryDto } from '../../src/panel/types.js';
import type { PanelBridge } from '../bridge.js';
import { EmptyState, MetaStrip, NoticeStrip } from '../components/Primitives.js';

export function TelemetryView({
  bridge,
  workspace,
  scope,
  onNavigateKb,
  refreshKey,
}: {
  bridge: PanelBridge;
  workspace?: string;
  scope: KnowledgeScope;
  onNavigateKb: (id: string) => void;
  refreshKey: number;
}) {
  const [data, setData] = useState<PanelTelemetryDto | null>(null);
  const [exporters, setExporters] = useState<Array<{ name: string; description?: string }>>([]);
  const [exportTarget, setExportTarget] = useState('json');
  const [exportPreview, setExportPreview] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);

  const load = async (syncLint = false) => {
    setLoading(true);
    try {
      const [telemetry, expList] = await Promise.all([
        bridge.getTelemetry({ scope, syncLint }, workspace),
        bridge.listExporters(workspace),
      ]);
      setData(telemetry);
      setExporters(expList);
    } catch (err) {
      setNotice({ tone: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load(false);
  }, [scope, workspace, refreshKey]);

  const runExport = async (dryRun: boolean) => {
    setBusy(true);
    setNotice(null);
    try {
      const res = await bridge.exportKb({
        target: exportTarget,
        scope,
        dryRun,
      }, workspace);
      setExportPreview(JSON.stringify(res, null, 2));
      setNotice({
        tone: 'ok',
        text: dryRun ? `已完成 ${exportTarget} 导出预演 (Dry-Run)` : `已执行 ${exportTarget} 导出`,
      });
    } catch (err) {
      setNotice({ tone: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const lint = data?.lint;
  const analytics = data?.analytics;

  return (
    <div class="studio-shell two-col" data-drill="detail">
      <section class="detail-col" aria-label="遥测、健康度检查与知识导出">
        <div class="col-header">
          <div class="col-head-meta">
            <h2>遥测与健康度 Telemetry / Lint / Export</h2>
            <div class="folio-sub">作用域: {scope} · 查询热点、腐化锚点、冲突图谱与导出 IR</div>
          </div>
          <div class="btn-row">
            <button type="button" class="btn btn-sm" disabled={loading} onClick={() => void load(true)}>
              运行 Lint 并同步冲突
            </button>
          </div>
        </div>

        <div class="folio-body">
          {notice && <NoticeStrip tone={notice.tone} message={notice.text} />}
          {loading && !data && <div class="skeleton-block" style="width:100%;height:72px;" />}

          {lint && analytics && (
            <>
              <MetaStrip
                cells={[
                  { key: '总查询 / 零命中率', value: `${analytics.queries.total} / ${analytics.queries.total > 0 ? ((analytics.queries.zero_hit_total / analytics.queries.total) * 100).toFixed(1) : '0.0'}%` },
                  { key: 'Wiki 新鲜度 / 记忆新鲜度', value: `${(lint.freshness.wiki_avg * 100).toFixed(0)}% / ${(lint.freshness.episodic_avg * 100).toFixed(0)}%` },
                  { key: 'Lint 告警 (P0 / P1 / P2)', value: `${lint.summary.p0} / ${lint.summary.p1} / ${lint.summary.p2}` },
                ]}
              />

              <div class="split-proof">
                <div class="proof-pane neutral-left">
                  <div class="q-item-top">
                    <strong>查询热点 Top Queries</strong>
                    <span class="mono folio-sub">{analytics.queries.top_queries.length} 条</span>
                  </div>
                  <div class="table-wrap">
                    <table class="ledger-table">
                      <thead>
                        <tr><th>Query</th><th>Hits</th><th>Zero-Hit</th></tr>
                      </thead>
                      <tbody>
                        {analytics.queries.top_queries.slice(0, 8).map(q => (
                          <tr key={q.query}>
                            <td class="mono">{q.query}</td>
                            <td class="mono">{q.count}</td>
                            <td class="mono">{q.zero_hits}</td>
                          </tr>
                        ))}
                        {analytics.queries.top_queries.length === 0 && (
                          <tr><td colspan={3} class="folio-sub">暂无检索遥测事件</td></tr>
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>

                <div class="proof-pane neutral-right">
                  <div class="q-item-top">
                    <strong>Lint 健康诊断 ({lint.findings.length})</strong>
                    <span class="mono folio-sub">Active Wiki {lint.summary.wiki_active}</span>
                  </div>
                  <div class="table-wrap">
                    <table class="ledger-table">
                      <thead>
                        <tr><th>Severity</th><th>Category</th><th>Target</th></tr>
                      </thead>
                      <tbody>
                        {lint.findings.slice(0, 10).map(f => (
                          <tr key={f.id}>
                            <td>
                              <span class={`tag ${f.severity === 'P0' ? 'tag-err' : f.severity === 'P1' ? 'tag-warn' : 'tag-info'}`}>
                                {f.severity}
                              </span>
                            </td>
                            <td class="mono">{f.category}</td>
                            <td>
                              <div class="btn-row">
                                {f.targets.map(t => (
                                  <button key={t} type="button" class="link-chip" onClick={() => onNavigateKb(t)}>
                                    {t}
                                  </button>
                                ))}
                              </div>
                            </td>
                          </tr>
                        ))}
                        {lint.findings.length === 0 && (
                          <tr><td colspan={3} class="folio-sub">无 Lint 异常</td></tr>
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>

              <div class="inline-drawer">
                <div class="q-item-top">
                  <div class="sub-heading" style="margin:0;">知识打包与增量同步 Export (IR `evolve-kb-export/1.0`)</div>
                  <div class="btn-row">
                    <select
                      class="select-input"
                      style="width:min(160px, 100%);"
                      aria-label="选择导出适配器"
                      value={exportTarget}
                      onChange={e => setExportTarget((e.target as HTMLSelectElement).value)}
                    >
                      {exporters.map(exp => (
                        <option key={exp.name} value={exp.name}>{exp.name}</option>
                      ))}
                    </select>
                    <button type="button" class="btn btn-sm" disabled={busy} onClick={() => void runExport(true)}>
                      Dry-Run 预演
                    </button>
                    <button type="button" class="btn btn-sm btn-primary" disabled={busy} onClick={() => void runExport(false)}>
                      执行导出
                    </button>
                  </div>
                </div>
                {exportPreview && <pre class="code-pre" style="max-height:280px;overflow:auto;">{exportPreview}</pre>}
              </div>
            </>
          )}

          {!loading && !data && (
            <EmptyState
              title="无法加载遥测数据"
              description="请确认当前工作区路径有效或重试刷新。"
              actionLabel="重试"
              onAction={() => void load(false)}
            />
          )}
        </div>
      </section>
    </div>
  );
}
