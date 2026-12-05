import { useEffect, useState } from 'preact/hooks';
import type { PanelDoctorDto } from '../../src/panel/types.js';
import type { PanelBridge } from '../bridge.js';
import { EmptyState, MetaStrip, NoticeStrip } from '../components/Primitives.js';

export function PluginsView({
  bridge,
  workspace,
  refreshKey,
}: {
  bridge: PanelBridge;
  workspace?: string;
  refreshKey: number;
}) {
  const [doctor, setDoctor] = useState<PanelDoctorDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);

  const load = async () => {
    setLoading(true);
    try {
      setDoctor(await bridge.getDoctor(workspace));
    } catch (err) {
      setNotice({ tone: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, [workspace, refreshKey]);

  const toggleHostHook = async (host: 'codex' | 'claude' | 'agy', currentlyConfigured: boolean) => {
    if (!doctor) return;
    setBusy(true);
    setNotice(null);
    try {
      const enabledHosts = doctor.hooks
        .filter(h => h.scopes.some(s => s.scope === 'project' && (s.stop.count > 0 || s.session_start.count > 0)))
        .map(h => h.host);
      const next = currentlyConfigured
        ? enabledHosts.filter(h => h !== host)
        : [...new Set([...enabledHosts, host])];
      await bridge.configureHooks(next.length ? next.join(',') : 'off', 'project', workspace);
      setNotice({ tone: 'ok', text: `已更新项目 Hook 配置：${next.length ? next.join(', ') : 'off'}` });
      await load();
    } catch (err) {
      setNotice({ tone: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="studio-shell two-col" data-drill="detail">
      <section class="detail-col" aria-label="插件诊断与宿主配置">
        <div class="col-header">
          <div class="col-head-meta">
            <h2>插件与环境诊断 Diagnostics & Hooks</h2>
            <div class="folio-sub">只读密钥状态检查（不回显任何 API Key / Token）与项目级 Hook 管理</div>
          </div>
          <button type="button" class="btn btn-sm" onClick={() => void load()} disabled={loading}>
            重新体检
          </button>
        </div>

        <div class="folio-body">
          {notice && <NoticeStrip tone={notice.tone} message={notice.text} />}
          {loading && !doctor && <div class="skeleton-block" style="width:100%;height:72px;" />}

          {doctor && (
            <>
              <MetaStrip
                cells={[
                  { key: 'Storage Mode / Root', value: `${doctor.storage.mode} (${doctor.root})` },
                  {
                    key: 'LLM Config / API Key',
                    value: `${doctor.model.modelConfigured ? doctor.model.model : '未配置模型'} · Key: ${doctor.model.apiKeyConfigured ? 'Configured (Redacted)' : 'Unset'}`,
                  },
                  {
                    key: 'Backlog Queue',
                    value: `提醒 ${doctor.backlog.openReminders} · Hook失败 ${doctor.backlog.failedHookJobs} · 待收尾 ${doctor.backlog.pendingCloseouts}`,
                  },
                ]}
              />

              <div>
                <div class="sub-heading">宿主 Hooks 状态 (插件默认关闭，需显式按项目启用以免重复抽取)</div>
                <div class="table-wrap">
                  <table class="ledger-table">
                    <thead>
                      <tr>
                        <th>Host</th>
                        <th>Project Stop / Start</th>
                        <th>User Scope</th>
                        <th>Status</th>
                        <th>Action</th>
                      </tr>
                    </thead>
                    <tbody>
                      {doctor.hooks.map(h => {
                        const proj = h.scopes.find(s => s.scope === 'project');
                        const usr = h.scopes.find(s => s.scope === 'user');
                        const projEnabled = Boolean(proj && (proj.stop.count > 0 || proj.session_start.count > 0));
                        return (
                          <tr key={h.host}>
                            <td class="mono"><strong>{h.host}</strong></td>
                            <td class="mono">{proj ? `stop:${proj.stop.count} start:${proj.session_start.count}` : 'n/a'}</td>
                            <td class="mono">{usr ? `stop:${usr.stop.count} start:${usr.session_start.count}` : 'n/a'}</td>
                            <td>
                              <span class={`tag ${h.configuration_current ? 'tag-ok' : h.duplicate_hooks ? 'tag-warn' : 'tag-void'}`}>
                                {h.duplicate_hooks ? 'DUPLICATE' : h.configuration_current ? 'ACTIVE' : 'INACTIVE'}
                              </span>
                            </td>
                            <td>
                              <button
                                type="button"
                                class={`btn btn-sm${projEnabled ? ' btn-danger' : ''}`}
                                disabled={busy}
                                onClick={() => void toggleHostHook(h.host, projEnabled)}
                              >
                                {projEnabled ? '停用项目 Hook' : '启用项目 Hook'}
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>

              <div>
                <div class="sub-heading">已加载导出适配器 Exporters ({doctor.exporters.length})</div>
                <div class="table-wrap">
                  <table class="ledger-table">
                    <thead>
                      <tr><th>Adapter</th><th>Description</th></tr>
                    </thead>
                    <tbody>
                      {doctor.exporters.map(exp => (
                        <tr key={exp.name}>
                          <td class="mono">{exp.name}</td>
                          <td>{exp.description ?? '-'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </>
          )}

          {!loading && !doctor && (
            <EmptyState title="诊断信息加载失败" description="请检查当前工作区权限或重新体检。" actionLabel="重试" onAction={() => void load()} />
          )}
        </div>
      </section>
    </div>
  );
}
