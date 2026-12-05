import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import type { KnowledgeKind, KnowledgeScope, KnowledgeStatus } from '../src/kb.js';
import type {
  PanelArtifactDto,
  PanelCodeSymbolResult,
  PanelConflictResolutionInput,
  PanelDoctorDto,
  PanelHistoryEntriesDto,
  PanelKnowledgeDetailDto,
  PanelKnowledgeItemDto,
  PanelOverviewDto,
  PanelSessionsOverviewDto,
  PanelTabId,
  PanelTelemetryDto,
  PanelTriageDto,
  PanelWikiChangeDto,
} from '../src/panel/types.js';

export type TransportMode = 'http' | 'mcp-app';

export interface HostDeepLinkPayload {
  tab?: PanelTabId;
  workspace?: string;
  itemId?: string;
  sessionId?: string;
  sessionTier?: 'workflow' | 'managed' | 'host';
}

export interface BridgeHostCallbacks {
  onThemeChange?: (theme: 'light' | 'dark') => void;
  onToolPayload?: (payload: HostDeepLinkPayload) => void;
  onServerEvent?: (eventName: string, data: unknown) => void;
}

function metaContent(name: string): string | undefined {
  if (typeof document === 'undefined') return undefined;
  const el = document.querySelector(`meta[name="${name}"]`);
  const content = el?.getAttribute('content');
  return content && content.trim() ? content.trim() : undefined;
}

function buildQuery(params: Record<string, string | number | boolean | string[] | undefined>): string {
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === '') continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item) qs.append(key, item);
      }
    } else {
      qs.set(key, String(value));
    }
  }
  const encoded = qs.toString();
  return encoded ? `?${encoded}` : '';
}

function extractMcpToolPayload<T>(result: {
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}): T {
  if (result.isError) {
    const errText = result.content?.find(item => item.type === 'text')?.text ?? 'MCP tool call failed';
    throw new Error(errText);
  }
  if (result.structuredContent !== undefined) {
    return result.structuredContent as unknown as T;
  }
  const textBlock = result.content?.find(item => item.type === 'text')?.text;
  if (textBlock) {
    return JSON.parse(textBlock) as T;
  }
  return {} as T;
}

export class PanelBridge {
  readonly mode: TransportMode;
  private readonly httpToken?: string;
  private readonly apiBase: string;
  private mcpApp?: App;
  private eventSource?: EventSource;

  constructor(private readonly callbacks: BridgeHostCallbacks = {}) {
    this.httpToken = metaContent('evolve-token');
    this.apiBase = metaContent('evolve-api-base') ?? '/api/v1';
    this.mode = this.httpToken ? 'http' : 'mcp-app';
  }

  async connect(): Promise<void> {
    if (this.mode === 'http') {
      const sseUrl = `${this.apiBase}/events?token=${encodeURIComponent(this.httpToken ?? '')}`;
      if (typeof EventSource !== 'undefined') {
        const source = new EventSource(sseUrl);
        source.addEventListener('agent', evt => {
          try {
            this.callbacks.onServerEvent?.('agent', JSON.parse((evt as MessageEvent).data));
          } catch {
            // ignore malformed event payload
          }
        });
        source.addEventListener('mutation', evt => {
          try {
            this.callbacks.onServerEvent?.('mutation', JSON.parse((evt as MessageEvent).data));
          } catch {
            // ignore
          }
        });
        this.eventSource = source;
      }
      return;
    }

    const app = new App({ name: 'Evolve Studio', version: '1.0.0' }, {
      availableDisplayModes: ['inline', 'fullscreen'],
    });
    app.ontoolresult = params => {
      const payload = params.structuredContent as HostDeepLinkPayload | undefined;
      if (payload && typeof payload === 'object') {
        this.callbacks.onToolPayload?.(payload);
      }
    };
    app.onhostcontextchanged = ctx => {
      if (ctx.theme === 'dark' || ctx.theme === 'light') {
        applyDocumentTheme(ctx.theme);
        this.callbacks.onThemeChange?.(ctx.theme);
      }
      if (ctx.styles?.variables) {
        applyHostStyleVariables(ctx.styles.variables);
      }
      if (ctx.styles?.css?.fonts) {
        applyHostFonts(ctx.styles.css.fonts);
      }
    };
    await app.connect();
    const initialCtx = app.getHostContext();
    if (initialCtx?.theme === 'dark' || initialCtx?.theme === 'light') {
      applyDocumentTheme(initialCtx.theme);
      this.callbacks.onThemeChange?.(initialCtx.theme);
    }
    if (initialCtx?.styles?.variables) {
      applyHostStyleVariables(initialCtx.styles.variables);
    }
    if (initialCtx?.styles?.css?.fonts) {
      applyHostFonts(initialCtx.styles.css.fonts);
    }
    this.mcpApp = app;
  }

  disconnect(): void {
    this.eventSource?.close();
    this.eventSource = undefined;
  }

  hasHostMessaging(): boolean {
    if (!this.mcpApp) return false;
    const caps = this.mcpApp.getHostCapabilities();
    return Boolean(caps?.message || caps?.updateModelContext);
  }

  async sendChatContext(text: string): Promise<boolean> {
    if (!this.mcpApp) return false;
    const caps = this.mcpApp.getHostCapabilities();
    if (caps?.updateModelContext) {
      await this.mcpApp.updateModelContext({ content: [{ type: 'text', text }] });
      return true;
    }
    if (caps?.message) {
      await this.mcpApp.sendMessage({ role: 'user', content: [{ type: 'text', text }] });
      return true;
    }
    return false;
  }

  private async httpGet<T>(path: string, params?: Record<string, string | number | boolean | string[] | undefined>): Promise<T> {
    const res = await fetch(`${this.apiBase}${path}${params ? buildQuery(params) : ''}`, {
      method: 'GET',
      headers: {
        'X-Evolve-Token': this.httpToken ?? '',
      },
    });
    const data = await res.json() as T & { error?: string };
    if (!res.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    return data;
  }

  private async httpPost<T>(path: string, body: Record<string, unknown> = {}): Promise<T> {
    const res = await fetch(`${this.apiBase}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Evolve-Token': this.httpToken ?? '',
      },
      body: JSON.stringify(body),
    });
    const data = await res.json() as T & { error?: string };
    if (!res.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    return data;
  }

  private async mcpCall<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    if (!this.mcpApp) {
      throw new Error('MCP App connection is not initialized');
    }
    const raw = await this.mcpApp.callServerTool({ name, arguments: args });
    return extractMcpToolPayload<T>(raw as {
      content?: Array<{ type: string; text?: string }>;
      structuredContent?: Record<string, unknown>;
      isError?: boolean;
    });
  }

  getOverview(scope: KnowledgeScope = 'local', workspace?: string): Promise<PanelOverviewDto> {
    return this.mode === 'http'
      ? this.httpGet('/overview', { scope, workspace })
      : this.mcpCall('evolve_app_overview', { scope, workspace });
  }

  selectWorkspace(root: string): Promise<{ current: string }> {
    return this.mode === 'http'
      ? this.httpPost('/workspaces/select', { root })
      : this.mcpCall('evolve_app_workspace_select', { root });
  }

  getTriage(workspace?: string): Promise<PanelTriageDto> {
    return this.mode === 'http'
      ? this.httpGet('/triage', { workspace })
      : this.mcpCall('evolve_app_triage', { workspace });
  }

  ackReminder(id?: string, workspace?: string) {
    return this.mode === 'http'
      ? this.httpPost<{ acknowledged: number; remaining: number }>('/reminders/ack', { id, workspace })
      : this.mcpCall<{ acknowledged: number; remaining: number }>('evolve_app_reminder_ack', { id, workspace });
  }

  retryHookJobs(id?: string, workspace?: string) {
    return this.mode === 'http'
      ? this.httpPost<{ retried: number }>('/hook-jobs/retry', { id, workspace })
      : this.mcpCall<{ retried: number }>('evolve_app_hook_retry', { id, workspace });
  }

  publishCandidate(input: { closeoutId: string; candidateId: string; title: string; entry?: string; scope?: 'project' | 'global' }, workspace?: string) {
    return this.mode === 'http'
      ? this.httpPost<{ id: string; replayed: boolean }>('/candidates/publish', { ...input, workspace })
      : this.mcpCall<{ id: string; replayed: boolean }>('evolve_app_candidate_publish', { ...input, workspace });
  }

  routeCandidate(input: {
    closeoutId: string;
    candidateId: string;
    route: 'wiki' | 'skill-addition' | 'skill-design' | 'deterministic-check';
    status: 'routed' | 'applied' | 'rolled_back';
    skillId?: string;
    scope?: 'project' | 'global';
  }, workspace?: string) {
    return this.mode === 'http'
      ? this.httpPost('/candidates/route', { ...input, workspace })
      : this.mcpCall('evolve_app_candidate_route', { ...input, workspace });
  }

  listKb(params: { scope?: KnowledgeScope; kind?: KnowledgeKind; status?: KnowledgeStatus | 'all'; limit?: number; page?: number }, workspace?: string) {
    return this.mode === 'http'
      ? this.httpGet<{ results: PanelKnowledgeItemDto[]; pagination: { page: number; nextPage: number | null; previousPage: number | null } }>('/kb/list', { ...params, workspace })
      : this.mcpCall<{ results: PanelKnowledgeItemDto[]; pagination: { page: number; nextPage: number | null; previousPage: number | null } }>('evolve_app_kb_list', { ...params, workspace });
  }

  searchKb(params: { query: string; mode?: 'merged' | 'context'; from?: string; scope?: KnowledgeScope; kind?: KnowledgeKind; limit?: number }, workspace?: string) {
    return this.mode === 'http'
      ? this.httpGet<Record<string, unknown>>('/kb/search', { q: params.query, mode: params.mode, from: params.from, scope: params.scope, kind: params.kind, limit: params.limit, workspace })
      : this.mcpCall<Record<string, unknown>>('evolve_app_kb_search', { ...params, workspace });
  }

  getKbItem(id: string, params: { scope?: KnowledgeScope; kind?: KnowledgeKind; resolved?: boolean } = {}, workspace?: string): Promise<PanelKnowledgeDetailDto> {
    return this.mode === 'http'
      ? this.httpGet('/kb/item', { id, ...params, workspace })
      : this.mcpCall('evolve_app_kb_get', { id, ...params, workspace });
  }

  addEpisodic(input: { content: string; type?: string; scene?: string; session?: string; priority?: number; sources?: string[]; scope?: 'project' | 'global' }, workspace?: string) {
    return this.mode === 'http'
      ? this.httpPost('/kb/episodic', { ...input, workspace })
      : this.mcpCall('evolve_app_episodic_add', { ...input, workspace });
  }

  updateEpisodic(input: { id: string; content?: string; type?: string; scene?: string; status?: string; supersededBy?: string; sources?: string[]; layerScope?: 'project' | 'global' }, workspace?: string) {
    return this.mode === 'http'
      ? this.httpPost('/kb/episodic/update', { ...input, workspace })
      : this.mcpCall('evolve_app_episodic_update', { ...input, workspace });
  }

  deleteEpisodic(id: string, layerScope?: 'project' | 'global', workspace?: string) {
    return this.mode === 'http'
      ? this.httpPost('/kb/episodic/delete', { id, layerScope, workspace })
      : this.mcpCall('evolve_app_episodic_delete', { id, layerScope, workspace });
  }

  feedbackKb(id: string, outcome: 'adopted' | 'helpful' | 'ineffective' | 'not_applicable' | 'conflict', scope: KnowledgeScope = 'local', workspace?: string) {
    return this.mode === 'http'
      ? this.httpPost('/kb/feedback', { id, outcome, scope, workspace })
      : this.mcpCall('evolve_app_kb_feedback', { id, outcome, scope, workspace });
  }

  listWikiChanges(params: { scope?: 'project' | 'global'; entry?: string } = {}, workspace?: string): Promise<PanelWikiChangeDto[]> {
    return this.mode === 'http'
      ? this.httpGet('/wiki/changes', { ...params, workspace })
      : this.mcpCall('evolve_app_wiki_changes', { ...params, workspace });
  }

  proposeWikiChange(input: {
    scope?: 'project' | 'global';
    operation: 'create' | 'update' | 'promote' | 'retire';
    entry: string;
    title?: string;
    mode?: 'constraint' | 'reference';
    entryScope?: string[];
    categories?: string[];
    body?: string;
    evidence: string[];
  }, workspace?: string): Promise<PanelWikiChangeDto> {
    return this.mode === 'http'
      ? this.httpPost('/wiki/propose', { ...input, workspace })
      : this.mcpCall('evolve_app_wiki_propose', { ...input, workspace });
  }

  applyWikiChange(id: string, options: { scope?: 'project' | 'global'; expectedBaselineSha256?: string | null } = {}, workspace?: string): Promise<PanelWikiChangeDto & { replayed: boolean }> {
    return this.mode === 'http'
      ? this.httpPost('/wiki/apply', { id, ...options, workspace })
      : this.mcpCall('evolve_app_wiki_apply', { id, ...options, workspace });
  }

  getTelemetry(params: { scope?: KnowledgeScope; since?: string; syncLint?: boolean } = {}, workspace?: string): Promise<PanelTelemetryDto> {
    return this.mode === 'http'
      ? this.httpGet('/telemetry', { ...params, workspace })
      : this.mcpCall('evolve_app_telemetry', { ...params, workspace });
  }

  resolveConflict(input: PanelConflictResolutionInput, workspace?: string) {
    return this.mode === 'http'
      ? this.httpPost('/conflicts/resolve', { ...input, workspace })
      : this.mcpCall('evolve_app_conflict_resolve', { ...input, workspace });
  }

  listExporters(workspace?: string): Promise<Array<{ name: string; description?: string }>> {
    return this.mode === 'http'
      ? this.httpGet('/exporters', { workspace })
      : this.mcpCall('evolve_app_exporters', { workspace });
  }

  exportKb(input: { target: string; scope?: KnowledgeScope; dryRun?: boolean; out?: string; includeDeprecated?: boolean }, workspace?: string) {
    return this.mode === 'http'
      ? this.httpPost<Record<string, unknown>>('/export', { ...input, workspace })
      : this.mcpCall<Record<string, unknown>>('evolve_app_export', { ...input, workspace });
  }

  getSessions(params: { selectedWorkflowId?: string; allProjects?: boolean; limit?: number } = {}, workspace?: string): Promise<PanelSessionsOverviewDto> {
    return this.mode === 'http'
      ? this.httpGet('/sessions', { ...params, workspace })
      : this.mcpCall('evolve_app_sessions', { ...params, workspace });
  }

  getWorkflowSession(id: string, workspace?: string) {
    return this.mode === 'http'
      ? this.httpGet<NonNullable<PanelSessionsOverviewDto['workflow']['selected']>>('/sessions/workflow', { id, workspace })
      : this.mcpCall<NonNullable<PanelSessionsOverviewDto['workflow']['selected']>>('evolve_app_workflow_get', { id, workspace });
  }

  readArtifact(sessionId: string, artifactId: string, workspace?: string): Promise<PanelArtifactDto> {
    return this.mode === 'http'
      ? this.httpGet('/sessions/artifact', { sessionId, artifactId, workspace })
      : this.mcpCall('evolve_app_artifact_read', { sessionId, artifactId, workspace });
  }

  decideWorkflow(input: { sessionId: string; decisionId: string; verdict: 'proceed' | 'fix' | 'escalate'; summary: string; revision?: number; targetStepId?: string; confidence?: number }, workspace?: string) {
    return this.mode === 'http'
      ? this.httpPost('/sessions/workflow/decide', { ...input, workspace })
      : this.mcpCall('evolve_app_workflow_decide', { ...input, workspace });
  }

  transitionWorkflow(input: { sessionId: string; runId: string; status: 'running' | 'blocked' | 'failed' | 'cancelled'; reason: string; revision?: number; runRevision?: number }, workspace?: string) {
    return this.mode === 'http'
      ? this.httpPost('/sessions/workflow/transition', { ...input, workspace })
      : this.mcpCall('evolve_app_workflow_transition', { ...input, workspace });
  }

  completeWorkflow(input: { sessionId: string; revision?: number }, workspace?: string) {
    return this.mode === 'http'
      ? this.httpPost('/sessions/workflow/complete', { ...input, workspace })
      : this.mcpCall('evolve_app_workflow_complete', { ...input, workspace });
  }

  createManagedAgent(input: { provider: string; mode?: 'analysis' | 'write'; model?: string; worktree?: boolean }, workspace?: string) {
    return this.mode === 'http'
      ? this.httpPost('/sessions/managed', { ...input, workspace })
      : this.mcpCall('evolve_app_agent_create', { ...input, workspace });
  }

  sendManagedTurn(input: { sessionId: string; prompt: string }, workspace?: string) {
    return this.mode === 'http'
      ? this.httpPost('/sessions/managed/turn', { ...input, workspace })
      : this.mcpCall('evolve_app_agent_turn', { ...input, workspace });
  }

  interruptManagedAgent(sessionId: string, workspace?: string) {
    return this.mode === 'http'
      ? this.httpPost('/sessions/managed/interrupt', { sessionId, workspace })
      : this.mcpCall('evolve_app_agent_interrupt', { sessionId, workspace });
  }

  closeManagedAgent(input: { sessionId: string; removeWorktree?: boolean }, workspace?: string) {
    return this.mode === 'http'
      ? this.httpPost('/sessions/managed/close', { ...input, workspace })
      : this.mcpCall('evolve_app_agent_close', { ...input, workspace });
  }

  showHostSession(params: { session: string; host?: 'codex' | 'claude' | 'agy'; anchor?: string; allProjects?: boolean; limit?: number }, workspace?: string): Promise<PanelHistoryEntriesDto> {
    return this.mode === 'http'
      ? this.httpGet('/sessions/host/show', { ...params, workspace })
      : this.mcpCall('evolve_app_host_show', { ...params, workspace });
  }

  searchHostSessions(params: { query?: string; host?: 'codex' | 'claude' | 'agy'; allProjects?: boolean; limit?: number }, workspace?: string) {
    return this.mode === 'http'
      ? this.httpGet('/sessions/host/search', { q: params.query, host: params.host, allProjects: params.allProjects, limit: params.limit, workspace })
      : this.mcpCall('evolve_app_host_search', { ...params, workspace });
  }

  syncHost(host: string = 'all', session?: string, workspace?: string) {
    return this.mode === 'http'
      ? this.httpPost('/sessions/host/sync', { host, session, workspace })
      : this.mcpCall('evolve_app_host_sync', { host, session, workspace });
  }

  harvestHostSession(sessionId: string, host?: 'codex' | 'claude' | 'agy', workspace?: string) {
    return this.mode === 'http'
      ? this.httpPost('/sessions/host/harvest', { sessionId, host, workspace })
      : this.mcpCall('evolve_app_host_harvest', { sessionId, host, workspace });
  }

  searchCode(query: string, limit = 30, workspace?: string): Promise<PanelCodeSymbolResult[]> {
    return this.mode === 'http'
      ? this.httpGet('/code/search', { q: query, limit, workspace })
      : this.mcpCall('evolve_app_code_search', { query, limit, workspace });
  }

  getCodeSymbol(id: string, workspace?: string) {
    return this.mode === 'http'
      ? this.httpGet<Record<string, unknown>>('/code/symbol', { id, workspace })
      : this.mcpCall<Record<string, unknown>>('evolve_app_code_symbol', { id, workspace });
  }

  getCodeNeighbors(id: string, direction: 'callers' | 'callees', depth = 1, workspace?: string) {
    return this.mode === 'http'
      ? this.httpGet<Array<Record<string, unknown>>>('/code/neighbors', { id, direction, depth, workspace })
      : this.mcpCall<Array<Record<string, unknown>>>('evolve_app_code_neighbors', { id, direction, depth, workspace });
  }

  rebuildCodeGraph(mode: 'sync' | 'build' = 'sync', workspace?: string) {
    return this.mode === 'http'
      ? this.httpPost('/code/rebuild', { mode, workspace })
      : this.mcpCall('evolve_app_code_rebuild', { mode, workspace });
  }

  getDoctor(workspace?: string): Promise<PanelDoctorDto> {
    return this.mode === 'http'
      ? this.httpGet('/doctor', { workspace })
      : this.mcpCall('evolve_app_doctor', { workspace });
  }

  configureHooks(host: string, scope: 'project' | 'user' = 'project', workspace?: string) {
    return this.mode === 'http'
      ? this.httpPost('/hooks/configure', { host, scope, workspace })
      : this.mcpCall('evolve_app_hooks_configure', { host, scope, workspace });
  }
}
