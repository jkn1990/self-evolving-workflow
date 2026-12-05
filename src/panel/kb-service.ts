import { InputError, NotFoundError } from '../common.js';
import type { KnowledgeInput, KnowledgeKind, KnowledgeRecord, KnowledgeScope, KnowledgeStatus } from '../kb.js';
import { lintKnowledge, type KnowledgeLintReport } from '../knowledge-lint.js';
import {
  computeKnowledgeAnalytics,
  getKnowledgeLineage,
  listConflicts,
  listLineageEdges,
  resolveConflictById,
  syncLintConflicts,
  type ConflictRecord,
  type KnowledgeAnalyticsReport,
  type LineageRecord,
} from '../knowledge-telemetry.js';
import {
  buildKnowledgeExportBundle,
  discoverExporterAdapters,
  runKnowledgeExport,
} from '../knowledge-export.js';
import type { KnowledgeOutcome } from '../knowledge-reads.js';
import { unifiedSearch } from '../search.js';
import { readWikiPages, type Wiki } from '../wiki.js';
import {
  applyWikiChange,
  listWikiChanges,
  proposeWikiChange,
} from '../wiki-change.js';
import type { PanelContextManager } from './context.js';
import { resolveSafeProjectPath } from './context.js';
import type {
  PanelConflictResolutionInput,
  PanelKnowledgeDetailDto,
  PanelKnowledgeItemDto,
  PanelTelemetryDto,
  PanelWikiChangeDto,
} from './types.js';

export interface SearchKnowledgeInput {
  query: string;
  mode?: 'merged' | 'context';
  from?: string;
  scope?: KnowledgeScope;
  kind?: KnowledgeKind;
  task?: string;
  paths?: string[];
  categories?: string[];
  limit?: number;
  page?: number;
  hop?: number;
  trackUsage?: boolean;
}

export interface ListKnowledgeInput {
  scope?: KnowledgeScope;
  kind?: KnowledgeKind;
  status?: KnowledgeStatus | 'all';
  limit?: number;
  page?: number;
  includeHistory?: boolean;
}

export interface ProposeWikiChangeInput {
  scope?: 'project' | 'global';
  operation: 'create' | 'update' | 'promote' | 'retire';
  entry: string;
  title?: string;
  mode?: 'constraint' | 'reference';
  entryScope?: string[];
  categories?: string[];
  repositories?: string[];
  keywords?: string[];
  confidence?: string;
  supersedes?: string[];
  supersededBy?: string;
  promotedFrom?: string[];
  mergedFrom?: string[];
  body?: string;
  evidence: string[];
  review?: {
    relationship: 'overlap' | 'conflict' | 'independent';
    rationale: string;
    related?: string[];
  };
  candidate?: {
    closeout: string;
    id: string;
    sources?: string[];
    related?: string[];
  };
}

export function mapKnowledgeRecord(record: KnowledgeRecord): PanelKnowledgeItemDto {
  return {
    id: record.id,
    rawId: record.rawId,
    kind: record.kind,
    storageKind: record.storageKind,
    authority: record.authority,
    scope: record.scope,
    status: record.status,
    title: record.title,
    snippet: record.snippet,
    content: record.content,
    sources: record.sources ?? [],
    ...(record.categories ? { categories: record.categories } : {}),
    ...(record.repositories ? { repositories: record.repositories } : {}),
    ...(record.keywords ? { keywords: record.keywords } : {}),
    ...(record.entryScope ? { entryScope: record.entryScope } : {}),
    ...(record.confidence ? { confidence: record.confidence } : {}),
    ...(record.conflictsWith ? { conflictsWith: record.conflictsWith } : {}),
    ...(record.supersedes ? { supersedes: record.supersedes } : {}),
    ...(record.promotedFrom ? { promotedFrom: record.promotedFrom } : {}),
    ...(record.mergedFrom ? { mergedFrom: record.mergedFrom } : {}),
    ...(record.supersededBy ? { supersededBy: record.supersededBy } : {}),
    ...(record.type ? { type: record.type } : {}),
    ...(record.scene ? { scene: record.scene } : {}),
    ...(record.session ? { session: record.session } : {}),
    ...(record.priority !== undefined ? { priority: record.priority } : {}),
    ...(record.version !== undefined ? { version: record.version } : {}),
    ...(record.createdAt ? { createdAt: record.createdAt } : {}),
    ...(record.updatedAt ? { updatedAt: record.updatedAt } : {}),
    ...(record.score !== undefined ? { score: record.score } : {}),
  };
}

export function mapWikiChange(raw: ReturnType<typeof listWikiChanges>[number]): PanelWikiChangeDto {
  return {
    id: raw.id,
    entry: raw.entry,
    operation: raw.operation,
    state: raw.state === 'applied' ? 'applied' : 'pending',
    before: raw.before,
    after: raw.after,
    beforeSha256: raw.baseline_sha256,
    afterSha256: raw.result_sha256,
    sources: raw.sources,
    ...(raw.review ? { review: raw.review } : {}),
    ...(raw.candidate ? { candidate: raw.candidate } : {}),
    ...(raw.applied_at ? { appliedAt: raw.applied_at } : {}),
  };
}

function wikiForLayer(ctx: ReturnType<PanelContextManager['openKnowledge']>, scope: 'project' | 'global' = 'project'): Wiki {
  if (scope === 'global') {
    return ctx.globalWiki ?? ctx.projectWiki;
  }
  return ctx.projectWiki;
}

export class PanelKbService {
  constructor(private readonly manager: PanelContextManager) {}

  async listRecords(input: ListKnowledgeInput = {}, workspace?: string) {
    const ctx = this.manager.openKnowledge({ root: workspace, writable: false, scope: input.scope ?? 'local' });
    try {
      const result = await ctx.kb.list({
        scope: input.scope ?? 'local',
        kind: input.kind,
        status: input.status ?? 'active',
        limit: input.limit ?? 50,
        page: input.page ?? 1,
        includeHistory: input.includeHistory,
      });
      return {
        results: result.results.map(mapKnowledgeRecord),
        pagination: result.pagination,
      };
    } finally {
      ctx.close();
    }
  }

  async searchKnowledge(input: SearchKnowledgeInput, workspace?: string) {
    const { CodeGraph } = await import('../code.js');
    const ctx = this.manager.openKnowledge({ root: workspace, writable: Boolean(input.trackUsage), scope: input.scope ?? 'local' });
    try {
      const wantCode = input.from !== 'kb' && (input.scope ?? 'local') !== 'global';
      const code = wantCode && CodeGraph.hasReadyIndex(ctx.root) ? new CodeGraph(ctx.root) : undefined;
      return await unifiedSearch(
        { kb: ctx.kb, code },
        input.query,
        {
          mode: input.mode ?? 'merged',
          from: input.from ?? (code ? 'all' : 'kb'),
          scope: input.scope ?? 'local',
          kind: input.kind,
          task: input.task,
          paths: input.paths,
          categories: input.categories,
          limit: input.limit ?? 20,
          page: input.page ?? 1,
          hop: input.hop,
          trackUsage: input.trackUsage ?? false,
        },
      );
    } finally {
      ctx.close();
    }
  }

  getDetail(id: string, options: { scope?: KnowledgeScope; kind?: KnowledgeKind; resolved?: boolean } = {}, workspace?: string): PanelKnowledgeDetailDto {
    const ctx = this.manager.openKnowledge({ root: workspace, writable: false, scope: options.scope ?? 'local' });
    try {
      const record = ctx.kb.get(id, {
        scope: options.scope ?? 'local',
        kind: options.kind,
        status: 'all',
        resolved: options.resolved,
        trackUsage: false,
      });
      if (!record) {
        throw new NotFoundError(`Knowledge record not found: ${id}`);
      }
      const isGlobal = record.scope === 'global' && Boolean(ctx.globalMemory);
      const memoryStore = isGlobal ? ctx.globalMemory! : ctx.projectMemory;
      const targetRoot = isGlobal ? ctx.globalRoot : ctx.root;

      const sources = record.storageKind === 'memory' ? memoryStore.sources(record.rawId) : [];
      const history = record.storageKind === 'memory' ? memoryStore.history(record.rawId) : [];
      const backlinks: string[] = [];
      if (record.storageKind === 'wiki') {
        const wikiRoot = isGlobal ? ctx.globalRoot : ctx.root;
        try {
          for (const page of readWikiPages(wikiRoot)) {
            if (page.id === record.rawId) continue;
            if (page.links?.some(link => link === record.rawId || link === `wiki/${record.rawId}.md`)) {
              backlinks.push(page.id);
            }
          }
        } catch {
          // 忽略无 wiki 目录场景的反向链接读取
        }
      }
      const lineage = getKnowledgeLineage(targetRoot, record.rawId);
      return {
        record: mapKnowledgeRecord(record),
        sources,
        history,
        backlinks,
        lineage,
      };
    } finally {
      ctx.close();
    }
  }

  async addEpisodic(input: Omit<KnowledgeInput, 'scope'> & { layerScope?: 'project' | 'global' }, workspace?: string) {
    const scope = input.layerScope ?? 'project';
    const ctx = this.manager.openKnowledge({ root: workspace, writable: true, scope });
    try {
      const { layerScope: _ignored, ...payload } = input;
      const saved = await ctx.kb.add({ ...payload, kind: 'episodic' }, { kind: 'episodic', scope });
      return saved;
    } finally {
      ctx.close();
    }
  }

  async updateEpisodic(
    id: string,
    input: KnowledgeInput & { layerScope?: 'project' | 'global' },
    workspace?: string,
  ) {
    const ctx = this.manager.openKnowledge({ root: workspace, writable: true, scope: input.layerScope ?? 'local' });
    try {
      return await ctx.kb.update(id, input, {
        kind: 'episodic',
        scope: input.layerScope,
      });
    } finally {
      ctx.close();
    }
  }

  async deleteEpisodic(id: string, layerScope?: 'project' | 'global', workspace?: string) {
    const ctx = this.manager.openKnowledge({ root: workspace, writable: true, scope: layerScope ?? 'local' });
    try {
      return await ctx.kb.delete(id, { kind: 'episodic', scope: layerScope });
    } finally {
      ctx.close();
    }
  }

  recordFeedback(id: string, outcome: KnowledgeOutcome, scope: KnowledgeScope = 'local', workspace?: string) {
    const ctx = this.manager.openKnowledge({ root: workspace, writable: true, scope });
    try {
      const record = ctx.kb.get(id, { scope, status: 'all', trackUsage: false });
      if (!record) throw new NotFoundError(`Knowledge record not found: ${id}`);
      ctx.kb.recordFeedback(record.id, outcome, scope);
      return { recorded: true, id: record.id, outcome };
    } finally {
      ctx.close();
    }
  }

  listChanges(options: { scope?: 'project' | 'global'; entry?: string; id?: string } = {}, workspace?: string): PanelWikiChangeDto[] {
    const scope = options.scope ?? 'project';
    const ctx = this.manager.openKnowledge({ root: workspace, writable: false, scope });
    try {
      const wiki = wikiForLayer(ctx, scope);
      return listWikiChanges(wiki, {
        ...(options.id ? { id: options.id } : {}),
        ...(options.entry ? { entry: options.entry } : {}),
      }).map(mapWikiChange);
    } finally {
      ctx.close();
    }
  }

  proposeChange(input: ProposeWikiChangeInput, workspace?: string): PanelWikiChangeDto {
    const scope = input.scope ?? 'project';
    const ctx = this.manager.openKnowledge({ root: workspace, writable: true, scope });
    try {
      const wiki = wikiForLayer(ctx, scope);
      const draft: Record<string, unknown> = {
        operation: input.operation,
        entry: input.entry,
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.mode !== undefined ? { mode: input.mode } : {}),
        ...(input.entryScope !== undefined ? { scope: input.entryScope } : {}),
        ...(input.categories !== undefined ? { categories: input.categories } : {}),
        ...(input.repositories !== undefined ? { repositories: input.repositories } : {}),
        ...(input.keywords !== undefined ? { keywords: input.keywords } : {}),
        ...(input.confidence !== undefined ? { confidence: input.confidence } : {}),
        ...(input.supersedes !== undefined ? { supersedes: input.supersedes } : {}),
        ...(input.supersededBy !== undefined ? { superseded_by: input.supersededBy } : {}),
        ...(input.promotedFrom !== undefined ? { promoted_from: input.promotedFrom } : {}),
        ...(input.mergedFrom !== undefined ? { merged_from: input.mergedFrom } : {}),
        ...(input.body !== undefined ? { body: input.body } : {}),
        ...(input.review ? { review: input.review } : {}),
      };
      const result = proposeWikiChange(
        wiki,
        draft,
        input.evidence ?? [],
        input.candidate
          ? {
              closeout: input.candidate.closeout,
              id: input.candidate.id,
              sources: input.candidate.sources ?? [],
              related: input.candidate.related ?? [],
            }
          : undefined,
      );
      return mapWikiChange(result);
    } finally {
      ctx.close();
    }
  }

  applyChange(
    changeId: string,
    options: { scope?: 'project' | 'global'; expectedBaselineSha256?: string | null } = {},
    workspace?: string,
  ): PanelWikiChangeDto & { replayed: boolean } {
    const scope = options.scope ?? 'project';
    const ctx = this.manager.openKnowledge({ root: workspace, writable: true, scope });
    try {
      const wiki = wikiForLayer(ctx, scope);
      if (options.expectedBaselineSha256 !== undefined) {
        const current = listWikiChanges(wiki, { id: changeId })[0];
        if (!current) throw new NotFoundError(`Wiki change not found: ${changeId}`);
        if (current.baseline_sha256 !== options.expectedBaselineSha256) {
          throw new InputError(`Baseline digest mismatch for Wiki change ${changeId}`);
        }
      }
      const applied = applyWikiChange(wiki, changeId);
      return { ...mapWikiChange(applied), replayed: applied.replayed };
    } finally {
      ctx.close();
    }
  }

  telemetry(options: { scope?: KnowledgeScope; since?: string; syncLint?: boolean } = {}, workspace?: string): PanelTelemetryDto {
    const scope = options.scope ?? 'local';
    const ctx = this.manager.openKnowledge({ root: workspace, writable: Boolean(options.syncLint), scope });
    try {
      const layers = ctx.kb.getLayers();
      const analytics: KnowledgeAnalyticsReport = computeKnowledgeAnalytics({
        root: ctx.root,
        globalRoot: ctx.globalRoot,
        scope,
        layers,
        since: options.since,
      });
      const lint: KnowledgeLintReport = lintKnowledge({
        root: ctx.root,
        scope,
        layers,
      });
      if (options.syncLint) {
        syncLintConflicts(ctx.root, lint);
      }
      const conflicts = listConflicts(ctx.root, { status: 'all', limit: 200 });
      const lineage = listLineageEdges(ctx.root);
      return { analytics, lint, conflicts, lineage };
    } finally {
      ctx.close();
    }
  }

  resolveConflict(input: PanelConflictResolutionInput, workspace?: string): ConflictRecord {
    const root = this.manager.resolveWorkspace(workspace);
    const updated = resolveConflictById(root, input.conflictId, {
      status: input.status,
      rationale: input.rationale,
      changeId: input.changeId,
    });
    if (!updated) {
      throw new NotFoundError(`Conflict not found: ${input.conflictId}`);
    }
    return updated;
  }

  async listExporters(workspace?: string) {
    const root = this.manager.resolveWorkspace(workspace);
    const adapters = await discoverExporterAdapters(root, this.manager.globalRoot);
    return [...adapters.values()].map(adapter => ({
      name: adapter.name,
      description: adapter.description,
    }));
  }

  async exportKnowledge(
    options: {
      target?: string;
      scope?: KnowledgeScope;
      kind?: KnowledgeKind;
      categories?: string[];
      since?: string;
      includeDeprecated?: boolean;
      dryRun?: boolean;
      targetProfile?: string;
      out?: string;
    },
    workspace?: string,
  ) {
    const scope = options.scope ?? 'local';
    const ctx = this.manager.openKnowledge({ root: workspace, writable: false, scope });
    try {
      const bundle = buildKnowledgeExportBundle({
        root: ctx.root,
        globalRoot: ctx.globalRoot,
        scope,
        layers: ctx.kb.getLayers(),
        kind: options.kind,
        categories: options.categories,
        since: options.since,
        includeDeprecated: options.includeDeprecated,
      });
      if (options.dryRun || !options.target || options.target === 'json') {
        return {
          dry_run: Boolean(options.dryRun),
          bundle,
        };
      }
      const safeOut = options.out ? resolveSafeProjectPath(ctx.root, options.out) : undefined;
      const report = await runKnowledgeExport(bundle, {
        root: ctx.root,
        globalRoot: ctx.globalRoot,
        target: options.target,
        targetProfile: options.targetProfile ?? options.target,
        out: safeOut,
        dryRun: Boolean(options.dryRun),
        force: false,
        includeDeprecated: Boolean(options.includeDeprecated),
      });
      return {
        dry_run: Boolean(options.dryRun),
        report,
      };
    } finally {
      ctx.close();
    }
  }
}
