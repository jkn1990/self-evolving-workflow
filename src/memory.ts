import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { AgentMemoryPrompt } from './agent-memory-prompts.js';
import {
  InputError, LEGACY_AGENT_MEMORY_DIR, openDb, pageOffset, pagination,
  requireText, resolveEvolveStorage, searchLimit, transaction,
} from './common.js';
import { exactMemoryValues, extractedMemoryId, groundMemories, type GroundedMemory, type MemorySource } from './memory-evidence.js';
import { formatEvidencePrompt, formatExtractionPrompt, getExtractMemoriesAgentPrompt } from './upstream/l1-extraction.js';
import { chatWithFormatRetry, extractJsonArray, type LlmClient } from './upstream/llm.js';
import { rrfMerge } from './upstream/search-utils.js';
import { bm25RankToScore, buildFtsQuery, tokenizeForFts } from './upstream/tokenize.js';
import type { KnowledgeOutcome, KnowledgeReads } from './knowledge-reads.js';
import {
  computeDecayFactor,
  computeTierCooldownUntil,
  computeTierWeight,
  computeUsageContentHash,
  DEFAULT_TIER_CONFIG,
  type KnowledgeUsageRecord,
  type MemoryTier,
} from './knowledge-decay.js';

export type { MemorySource } from './memory-evidence.js';
export type { MemoryTier } from './knowledge-decay.js';
export type MemoryLifecycleStatus = 'active' | 'superseded' | 'archived';
export type MemoryRecordKind = 'atomic' | 'fuzzy';
export type MemorySynthesisMode = 'extractive' | 'llm';
export type MemoryFuzzyMemberState = 'folded' | 'promoted' | 'detached';

export interface MemoryFuzzyMemberRecord {
  fuzzyId: string;
  memberId: string;
  state: MemoryFuzzyMemberState;
  addedAt: string;
  promotedAt?: string;
  member?: MemoryRecord;
}

export interface MemoryClusterRecord {
  id: string;
  name: string;
  keywords: string[];
  status: 'active' | 'archived';
  createdAt: string;
  updatedAt: string;
}

export interface MemoryTopicSummary {
  topic: string;
  total: number;
  hot: number;
  warm: number;
  fuzzy: number;
  deep: number;
  keywords: string[];
  fuzzyIds: string[];
}

export interface MemoryTierPromotionEvent {
  id: string;
  fromTier: MemoryTier;
  toTier: MemoryTier;
  reason: 'read' | 'feedback';
  parentFuzzyIds: string[];
  archivedFuzzyIds: string[];
  releasedMemberIds: string[];
}

export interface ConversationMessage {
  id: string;
  role: 'user' | 'assistant' | 'system' | 'tool';
  timestamp: number | string;
  content: string;
  location?: { path: string; byteOffset: number };
}

export interface MemoryInput {
  id?: string;
  content: string;
  type?: string;
  scene?: string;
  session?: string;
  priority?: number;
  status?: MemoryLifecycleStatus;
  tier?: MemoryTier;
  recordKind?: MemoryRecordKind;
  topic?: string;
  tags?: string[];
  synthesisMode?: MemorySynthesisMode;
  cooldownUntil?: string;
  supersededBy?: string;
  sourceMessageIds?: string[];
  exactValues?: string[];
  embedding?: ArrayLike<number>;
}

export interface MemoryRecord {
  id: string;
  content: string;
  type: string;
  scene: string;
  session: string;
  priority: number;
  status: MemoryLifecycleStatus;
  tier: MemoryTier;
  recordKind: MemoryRecordKind;
  topic?: string;
  tags?: string[];
  synthesisMode?: MemorySynthesisMode;
  tierUpdatedAt?: string;
  cooldownUntil?: string;
  fuzzyMemberCount?: number;
  fuzzyTotalMemberCount?: number;
  parentFuzzyIds?: string[];
  expandedMembers?: Array<MemoryRecord & { score: number }>;
  supersededBy?: string;
  sourceMessageIds: string[];
  exactValues?: string[];
  sourceMessageScope?: 'messages' | 'turn';
  createdAt: string;
  updatedAt: string;
  version: number;
}

/** memory_history 中被覆盖或删除前的旧版本。 */
export interface MemoryHistoryRecord {
  id: string;
  version: number;
  content: string;
  type: string;
  scene: string;
  session: string;
  priority: number;
  sourceMessageIds: string[];
  updatedAt: string;
  archivedAt: string;
  reason: 'update' | 'delete';
}

export interface MemorySearchOptions {
  limit?: number;
  page?: number;
  type?: string;
  scene?: string;
  session?: string;
  status?: MemoryLifecycleStatus | 'all' | 'non_active';
  tier?: MemoryTier | 'top' | 'all';
  tiers?: readonly MemoryTier[];
  recordKind?: MemoryRecordKind | 'all';
  topic?: string;
  tag?: string;
  withinFuzzyId?: string;
  expandFuzzy?: boolean;
  expandLimit?: number;
  embedding?: ArrayLike<number>;
  nowMs?: number;
  applyDecay?: boolean;
  trackUsage?: boolean;
}

export type MemoryListOptions = Pick<
  MemorySearchOptions,
  'limit' | 'page' | 'type' | 'scene' | 'session' | 'status' | 'tier' | 'tiers' | 'recordKind' | 'topic' | 'tag' | 'withinFuzzyId'
>;

export interface MemoryStoreOptions {
  namespace?: string;
  embed?: (text: string) => Promise<ArrayLike<number>>;
  readOnly?: boolean;
}

export interface ExtractionProgress {
  phase: 'extract';
  batch: number;
  totalBatches: number;
  messages: number;
  promptChars: number;
  status: 'start' | 'done';
  extracted?: number;
  durationMs?: number;
}

interface ExtractionOptions {
  llm: LlmClient;
  session: string;
  mode?: 'chat' | 'code';
  agentMemoryPrompt?: AgentMemoryPrompt;
  systemPrompt?: string;
  onProgress?: (event: ExtractionProgress) => void;
}

type Row = Omit<
  MemoryRecord,
  | 'sourceMessageIds'
  | 'exactValues'
  | 'sourceMessageScope'
  | 'supersededBy'
  | 'topic'
  | 'tags'
  | 'synthesisMode'
  | 'tierUpdatedAt'
  | 'cooldownUntil'
  | 'fuzzyMemberCount'
  | 'fuzzyTotalMemberCount'
  | 'parentFuzzyIds'
  | 'expandedMembers'
> & {
  supersededBy: string | null;
  topic: string | null;
  tagsJson: string | null;
  synthesisMode: string | null;
  tierUpdatedAt: string | null;
  cooldownUntil: string | null;
  fuzzyMemberCount: number | null;
  fuzzyTotalMemberCount: number | null;
  parentFuzzyIdsJson: string | null;
  sourceMessageIds: string;
  exactValues: string;
  sourceMessageScope: MemoryRecord['sourceMessageScope'] | null;
  vector: string | null;
};
type Hit = MemoryRecord & { score: number };
type StoredMemoryInput = MemoryInput & { evidence?: GroundedMemory['evidence']; exactValues?: string[] };

const baseRecordFields = `m.id, m.content, m.type, m.scene, m.session, m.priority,
  m.source_ids AS sourceMessageIds, m.created_at AS createdAt, m.updated_at AS updatedAt, m.version,
  (SELECT json_group_array(value) FROM (SELECT value FROM memory_literals WHERE memory_key = m.key ORDER BY value)) AS exactValues,
  (SELECT scope FROM memory_sources WHERE memory_key = m.key) AS sourceMessageScope`;

function normalizeLifecycleStatus(value: unknown): MemoryLifecycleStatus {
  return value === 'superseded' || value === 'archived' ? value : 'active';
}

function normalizeMemoryTier(value: unknown, recordKind: MemoryRecordKind = 'atomic'): MemoryTier {
  if (value === 'hot' || value === 'warm' || value === 'fuzzy' || value === 'deep') return value;
  return recordKind === 'fuzzy' ? 'fuzzy' : 'hot';
}

function normalizeRecordKind(value: unknown): MemoryRecordKind {
  return value === 'fuzzy' ? 'fuzzy' : 'atomic';
}

function normalizeSynthesisMode(value: unknown): MemorySynthesisMode | undefined {
  return value === 'extractive' || value === 'llm' ? value : undefined;
}

function normalizeTags(values: readonly string[] | undefined): string[] {
  if (!values?.length) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const clean = String(raw).trim().toLowerCase();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function parseJsonStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string' && item.length > 0);
  } catch {
    return [];
  }
}

function record(row: Row): MemoryRecord {
  const {
    vector, sourceMessageIds, exactValues, sourceMessageScope, supersededBy, status,
    tier, recordKind, topic, tagsJson, synthesisMode, tierUpdatedAt, cooldownUntil,
    fuzzyMemberCount, fuzzyTotalMemberCount, parentFuzzyIdsJson, ...fields
  } = row;
  const values = JSON.parse(exactValues) as string[];
  const kind = normalizeRecordKind(recordKind);
  const resolvedTier = normalizeMemoryTier(tier, kind);
  const cleanTopic = typeof topic === 'string' ? topic.trim() : '';
  const tags = parseJsonStringArray(tagsJson);
  const mode = normalizeSynthesisMode(synthesisMode);
  const parentFuzzyIds = parseJsonStringArray(parentFuzzyIdsJson);
  return {
    ...fields,
    status: normalizeLifecycleStatus(status),
    tier: resolvedTier,
    recordKind: kind,
    ...(cleanTopic ? { topic: cleanTopic } : {}),
    ...(tags.length ? { tags } : {}),
    ...(mode ? { synthesisMode: mode } : {}),
    ...(tierUpdatedAt ? { tierUpdatedAt } : {}),
    ...(cooldownUntil ? { cooldownUntil } : {}),
    ...(kind === 'fuzzy' ? {
      fuzzyMemberCount: Number(fuzzyMemberCount ?? 0),
      fuzzyTotalMemberCount: Number(fuzzyTotalMemberCount ?? 0),
    } : {}),
    ...(parentFuzzyIds.length ? { parentFuzzyIds } : {}),
    ...(supersededBy ? { supersededBy } : {}),
    sourceMessageIds: JSON.parse(sourceMessageIds),
    ...(values.length ? { exactValues: values } : {}),
    ...(sourceMessageScope ? { sourceMessageScope } : {}),
  };
}

function ensureColumn(db: DatabaseSync, table: string, column: string, definition: string): void {
  const cols = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(col => col.name));
  if (cols.has(column)) return;
  try {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  } catch (error) {
    if (!(error instanceof Error) || !/duplicate column name/i.test(error.message)) throw error;
  }
}

const USAGE_TABLE_SQL = `CREATE TABLE IF NOT EXISTS memory_usage (
  memory_key INTEGER PRIMARY KEY REFERENCES memory_records(key) ON DELETE CASCADE,
  content_hash TEXT NOT NULL,
  content_changed_at TEXT NOT NULL,
  search_hits INTEGER NOT NULL DEFAULT 0,
  read_count INTEGER NOT NULL DEFAULT 0,
  helpful_count INTEGER NOT NULL DEFAULT 0,
  ineffective_count INTEGER NOT NULL DEFAULT 0,
  conflict_count INTEGER NOT NULL DEFAULT 0,
  last_hit_at TEXT,
  last_read_at TEXT,
  last_feedback_at TEXT
)`;

const HIERARCHY_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS memory_clusters (
  cluster_id TEXT NOT NULL,
  namespace TEXT NOT NULL,
  name TEXT NOT NULL,
  keywords_json TEXT NOT NULL DEFAULT '[]',
  centroid_vector TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (namespace, cluster_id)
);
CREATE TABLE IF NOT EXISTS memory_fuzzy_members (
  fuzzy_key INTEGER NOT NULL REFERENCES memory_records(key) ON DELETE CASCADE,
  member_key INTEGER NOT NULL REFERENCES memory_records(key) ON DELETE CASCADE,
  member_state TEXT NOT NULL DEFAULT 'folded',
  added_at TEXT NOT NULL,
  promoted_at TEXT,
  PRIMARY KEY (fuzzy_key, member_key)
);
CREATE INDEX IF NOT EXISTS idx_fuzzy_members_member ON memory_fuzzy_members (member_key, member_state);
CREATE INDEX IF NOT EXISTS idx_fuzzy_members_fuzzy ON memory_fuzzy_members (fuzzy_key, member_state);
`;

function ensureUsageSchema(db: DatabaseSync): void {
  db.exec(USAGE_TABLE_SQL);
  ensureColumn(db, 'memory_usage', 'helpful_count', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'memory_usage', 'ineffective_count', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'memory_usage', 'conflict_count', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'memory_usage', 'last_feedback_at', 'TEXT');
}

function ensureHierarchySchema(db: DatabaseSync): void {
  ensureColumn(db, 'memory_records', 'tier', "TEXT NOT NULL DEFAULT 'hot'");
  ensureColumn(db, 'memory_records', 'record_kind', "TEXT NOT NULL DEFAULT 'atomic'");
  ensureColumn(db, 'memory_records', 'topic', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'memory_records', 'tags_json', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, 'memory_records', 'synthesis_mode', 'TEXT');
  ensureColumn(db, 'memory_records', 'tier_updated_at', 'TEXT');
  ensureColumn(db, 'memory_records', 'cooldown_until', 'TEXT');
  db.exec(HIERARCHY_TABLES_SQL);
  db.exec('CREATE INDEX IF NOT EXISTS idx_memory_records_tier_topic ON memory_records (namespace, status, tier, topic)');
}

function buildFtsText(content: string, topic: string, tags: readonly string[]): string {
  if (!topic && !tags.length) return content;
  return [content, topic, ...tags].filter(Boolean).join(' ');
}

function normalized(values: ArrayLike<number>): number[] {
  const vector = Array.from(values);
  let scale = 0;
  for (const value of vector) {
    if (!Number.isFinite(value)) throw new InputError('embedding must contain finite numbers');
    scale = Math.max(scale, Math.abs(value));
  }
  if (scale === 0) {
    throw new InputError('embedding must be a non-zero vector of finite numbers');
  }
  const scaled = vector.map(value => value / scale);
  const norm = Math.sqrt(scaled.reduce((sum, value) => sum + value ** 2, 0));
  return scaled.map(value => value / norm);
}

export function defaultMemoryDbPath(root: string): string {
  return resolveEvolveStorage(root, ['memory.db'], join(resolve(root), LEGACY_AGENT_MEMORY_DIR, 'memory.db'));
}

export class MemoryStore {
  private readonly db?: DatabaseSync;
  private readonly filePath: string;
  private readonly namespace: string;
  private readonly embed?: MemoryStoreOptions['embed'];
  private readonly readOnly: boolean;
  private tableNames?: Set<string>;
  private readonly columnCache = new Map<string, Set<string>>();
  private closed = false;

  constructor(path: string, options: MemoryStoreOptions = {}) {
    this.namespace = requireText(options.namespace ?? 'default', 'namespace');
    this.embed = options.embed;
    this.readOnly = Boolean(options.readOnly);
    const file = path === ':memory:' ? path : resolve(path);
    this.filePath = file;
    if (this.readOnly && file !== ':memory:') {
      if (!existsSync(file)) return;
      this.db = openDb(file, true);
      return;
    }
    if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
    this.db = openDb(file);
    try {
      this.db.exec(`
        PRAGMA foreign_keys = ON;
        CREATE TABLE IF NOT EXISTS memory_records (
          key INTEGER PRIMARY KEY,
          namespace TEXT NOT NULL,
          id TEXT NOT NULL,
          content TEXT NOT NULL,
          type TEXT NOT NULL,
          scene TEXT NOT NULL,
          session TEXT NOT NULL,
          priority INTEGER NOT NULL,
          status TEXT NOT NULL DEFAULT 'active',
          superseded_by TEXT,
          source_ids TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          version INTEGER NOT NULL,
          vector TEXT,
          dimensions INTEGER,
          UNIQUE (namespace, id)
        );
        CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(tokens, tokenize='unicode61');
        CREATE TABLE IF NOT EXISTS memory_sources (
          memory_key INTEGER PRIMARY KEY REFERENCES memory_records(key) ON DELETE CASCADE,
          messages TEXT NOT NULL,
          scope TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS memory_literals (
          memory_key INTEGER NOT NULL REFERENCES memory_records(key) ON DELETE CASCADE,
          value TEXT NOT NULL,
          PRIMARY KEY (memory_key, value)
        );
        CREATE INDEX IF NOT EXISTS memory_literals_value ON memory_literals (value, memory_key);
        CREATE TABLE IF NOT EXISTS memory_extraction_offsets (
          namespace TEXT NOT NULL,
          source TEXT NOT NULL,
          session TEXT NOT NULL,
          offset INTEGER NOT NULL,
          PRIMARY KEY (namespace, source, session)
        );
        CREATE TABLE IF NOT EXISTS memory_history (
          key INTEGER PRIMARY KEY,
          namespace TEXT NOT NULL,
          id TEXT NOT NULL,
          version INTEGER NOT NULL,
          content TEXT NOT NULL,
          type TEXT NOT NULL,
          scene TEXT NOT NULL,
          session TEXT NOT NULL,
          priority INTEGER NOT NULL,
          source_ids TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          archived_at TEXT NOT NULL,
          reason TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS memory_history_record ON memory_history (namespace, id, key);
        ${USAGE_TABLE_SQL};
      `);
      ensureColumn(this.db, 'memory_records', 'status', "TEXT NOT NULL DEFAULT 'active'");
      ensureColumn(this.db, 'memory_records', 'superseded_by', 'TEXT');
      ensureUsageSchema(this.db);
      ensureHierarchySchema(this.db);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private writableDb(): DatabaseSync {
    if (this.readOnly || !this.db) throw new InputError('Memory store is opened read-only');
    return this.db;
  }

  private hasTables(...names: string[]): boolean {
    if (!this.db) return false;
    if (!this.readOnly) return true;
    if (!this.tableNames) {
      const rows = this.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
      this.tableNames = new Set(rows.map(row => row.name));
    }
    return names.every(name => this.tableNames!.has(name));
  }

  private tableColumns(table: 'memory_records' | 'memory_usage'): Set<string> {
    if (!this.db) return new Set();
    let cols = this.columnCache.get(table);
    if (!cols) {
      if (!this.hasTables(table)) {
        cols = new Set();
      } else {
        const rows = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
        cols = new Set(rows.map(row => row.name));
      }
      this.columnCache.set(table, cols);
    }
    return cols;
  }

  private get selectRecordFields(): string {
    const cols = this.tableColumns('memory_records');
    const hasMembers = this.hasTables('memory_fuzzy_members');
    const statusExpr = cols.has('status') ? 'm.status AS status' : "'active' AS status";
    const supersededExpr = cols.has('superseded_by') ? 'm.superseded_by AS supersededBy' : 'NULL AS supersededBy';
    const tierExpr = cols.has('tier') ? 'm.tier AS tier' : "'hot' AS tier";
    const recordKindExpr = cols.has('record_kind') ? 'm.record_kind AS recordKind' : "'atomic' AS recordKind";
    const topicExpr = cols.has('topic') ? 'm.topic AS topic' : "'' AS topic";
    const tagsExpr = cols.has('tags_json') ? 'm.tags_json AS tagsJson' : "'[]' AS tagsJson";
    const synthExpr = cols.has('synthesis_mode') ? 'm.synthesis_mode AS synthesisMode' : 'NULL AS synthesisMode';
    const tierUpdatedExpr = cols.has('tier_updated_at') ? 'm.tier_updated_at AS tierUpdatedAt' : 'NULL AS tierUpdatedAt';
    const cooldownExpr = cols.has('cooldown_until') ? 'm.cooldown_until AS cooldownUntil' : 'NULL AS cooldownUntil';
    const fuzzyCountExpr = hasMembers
      ? `(SELECT count(*) FROM memory_fuzzy_members fm JOIN memory_records mr ON mr.key = fm.member_key WHERE fm.fuzzy_key = m.key AND fm.member_state = 'folded' AND mr.status = 'active') AS fuzzyMemberCount`
      : '0 AS fuzzyMemberCount';
    const fuzzyTotalExpr = hasMembers
      ? `(SELECT count(*) FROM memory_fuzzy_members fm WHERE fm.fuzzy_key = m.key AND fm.member_state != 'detached') AS fuzzyTotalMemberCount`
      : '0 AS fuzzyTotalMemberCount';
    const parentFuzzyExpr = hasMembers
      ? `(SELECT json_group_array(fid) FROM (SELECT pf.id AS fid FROM memory_fuzzy_members fm JOIN memory_records pf ON pf.key = fm.fuzzy_key WHERE fm.member_key = m.key AND fm.member_state != 'detached' AND pf.status = 'active' ORDER BY pf.id)) AS parentFuzzyIdsJson`
      : "'[]' AS parentFuzzyIdsJson";
    return `${baseRecordFields}, ${statusExpr}, ${supersededExpr}, ${tierExpr}, ${recordKindExpr}, ${topicExpr}, ${tagsExpr}, ${synthExpr}, ${tierUpdatedExpr}, ${cooldownExpr}, ${fuzzyCountExpr}, ${fuzzyTotalExpr}, ${parentFuzzyExpr}`;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db?.close();
  }

  async put(input: MemoryInput): Promise<MemoryRecord> {
    return (await this.putMany([input]))[0];
  }

  async create(input: MemoryInput): Promise<MemoryRecord> {
    const id = requireText(input.id ?? randomUUID(), 'id');
    const db = this.writableDb();
    return (await this.writeMany([{ ...input, id }], () => {
      if (db.prepare('SELECT 1 FROM memory_records WHERE namespace = ? AND id = ?').get(this.namespace, id)) {
        throw new InputError(`Knowledge record already exists: ${id}`);
      }
      return true;
    }))![0];
  }

  async update(id: string, patch: Partial<Omit<MemoryInput, 'id'>>): Promise<MemoryRecord | undefined> {
    id = requireText(id, 'id');
    const db = this.writableDb();
    const select = db.prepare(`SELECT ${this.selectRecordFields}, m.vector, m.key AS memoryKey, s.messages AS sourceMessages
      FROM memory_records m LEFT JOIN memory_sources s ON m.key = s.memory_key WHERE m.namespace = ? AND m.id = ?`);
    const stored = select.get(this.namespace, id) as (Row & { memoryKey: number; sourceMessages: string | null }) | undefined;
    if (!stored) return undefined;
    const snapshot = JSON.stringify(stored);
    const { memoryKey, sourceMessages, ...row } = stored;
    const current = record(row);
    const preserveSources = patch.sourceMessageIds === undefined;
    const evidence: GroundedMemory['evidence'] | undefined = preserveSources && sourceMessages !== null && current.sourceMessageScope
      ? { messages: JSON.parse(sourceMessages) as ConversationMessage[], scope: current.sourceMessageScope }
      : undefined;
    const definedPatch = Object.fromEntries(
      Object.entries(patch).filter(([, value]) => value !== undefined),
    ) as Partial<Omit<MemoryInput, 'id'>>;
    const contentChanged = definedPatch.content !== undefined && definedPatch.content !== current.content;
    const embedding = definedPatch.embedding ?? (!contentChanged && typeof stored.vector === 'string'
      ? JSON.parse(stored.vector) as number[] : undefined);
    const exactValues = contentChanged || !preserveSources
      ? exactMemoryValues(definedPatch.content ?? current.content)
      : current.exactValues ?? exactMemoryValues(current.content);
    const updated = await this.writeMany([{
      ...current, ...definedPatch, id, embedding, exactValues, ...(evidence ? { evidence } : {}),
    }], () => {
      // 异步 embedding 期间，其他连接可能更新、删除或重建这条记录。
      const latest = select.get(this.namespace, id);
      if (!latest) return false;
      if (JSON.stringify(latest) !== snapshot) throw new InputError(`Memory record changed during update; retry: ${id}`);
      return true;
    });
    return updated?.[0];
  }

  async putMany(inputs: MemoryInput[]): Promise<MemoryRecord[]> {
    return (await this.writeMany(inputs))!;
  }

  private async writeMany(inputs: StoredMemoryInput[], advance?: () => boolean): Promise<MemoryRecord[] | undefined> {
    const db = this.writableDb();
    const prepared = await Promise.all(inputs.map(async input => {
      const content = requireText(input.content, 'content');
      const priority = input.priority ?? 50;
      if (!Number.isInteger(priority) || priority < -1 || priority > 100) {
        throw new InputError('priority must be an integer between -1 and 100');
      }
      const status = normalizeLifecycleStatus(input.status);
      const recordKind = normalizeRecordKind(input.recordKind);
      const tier = normalizeMemoryTier(input.tier, recordKind);
      const topic = (input.topic ?? '').trim();
      const tags = normalizeTags(input.tags);
      const tagsJson = JSON.stringify(tags);
      const synthesisMode = normalizeSynthesisMode(input.synthesisMode) ?? null;
      const cooldownUntil = input.cooldownUntil?.trim() ? input.cooldownUntil.trim() : null;
      const supersededBy = input.supersededBy ? requireText(input.supersededBy, 'supersededBy') : null;
      const embedding = input.embedding ?? await this.embed?.(content);
      return {
        id: requireText(input.id ?? randomUUID(), 'id'), content, priority, status, supersededBy,
        recordKind, tier, topic, tags, tagsJson, synthesisMode, cooldownUntil,
        type: requireText(input.type ?? (recordKind === 'fuzzy' ? 'fuzzy_summary' : 'episodic'), 'type'),
        scene: input.scene ?? '', session: input.session ?? '',
        sourceIds: JSON.stringify(input.sourceMessageIds ?? []),
        evidence: input.evidence,
        exactValues: new Set(input.exactValues ?? (input.evidence?.messages ?? [{ content }]).flatMap(message => exactMemoryValues(message.content))),
        vector: embedding === undefined ? null : normalized(embedding),
      };
    }));
    const now = new Date().toISOString();
    return transaction(db, () => advance && !advance() ? undefined : prepared.map(input => {
      // 覆盖前保留旧版本正文，仅在内容性字段变化时归档（重新嵌入不产生历史）。
      this.archive(db, input.id, now, 'update',
        `AND (content, type, scene, session, priority, source_ids, status, superseded_by) IS NOT (?, ?, ?, ?, ?, ?, ?, ?)`,
        [input.content, input.type, input.scene, input.session, input.priority, input.sourceIds, input.status, input.supersededBy]);
      const row = db.prepare(`
        INSERT INTO memory_records (
          namespace, id, content, type, scene, session, priority, status, superseded_by,
          tier, record_kind, topic, tags_json, synthesis_mode, tier_updated_at, cooldown_until,
          source_ids, created_at, updated_at, version, vector, dimensions
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
        ON CONFLICT (namespace, id) DO UPDATE SET
          content=excluded.content, type=excluded.type, scene=excluded.scene, session=excluded.session,
          priority=excluded.priority, status=excluded.status, superseded_by=excluded.superseded_by,
          tier=excluded.tier, record_kind=excluded.record_kind, topic=excluded.topic,
          tags_json=excluded.tags_json, synthesis_mode=excluded.synthesis_mode,
          tier_updated_at=CASE WHEN memory_records.tier != excluded.tier THEN excluded.tier_updated_at ELSE COALESCE(memory_records.tier_updated_at, excluded.tier_updated_at) END,
          cooldown_until=excluded.cooldown_until,
          source_ids=excluded.source_ids, updated_at=excluded.updated_at,
          version=memory_records.version+1, vector=excluded.vector, dimensions=excluded.dimensions
        WHERE (memory_records.content, memory_records.type, memory_records.scene, memory_records.session,
          memory_records.priority, memory_records.status, memory_records.superseded_by,
          memory_records.tier, memory_records.record_kind, memory_records.topic, memory_records.tags_json,
          memory_records.synthesis_mode, memory_records.cooldown_until, memory_records.source_ids, memory_records.vector)
          IS NOT (excluded.content, excluded.type, excluded.scene, excluded.session,
          excluded.priority, excluded.status, excluded.superseded_by,
          excluded.tier, excluded.record_kind, excluded.topic, excluded.tags_json,
          excluded.synthesis_mode, excluded.cooldown_until, excluded.source_ids, excluded.vector)
        RETURNING key
      `).get(this.namespace, input.id, input.content, input.type, input.scene, input.session,
        input.priority, input.status, input.supersededBy,
        input.tier, input.recordKind, input.topic, input.tagsJson, input.synthesisMode, now, input.cooldownUntil,
        input.sourceIds, now, now,
        input.vector && JSON.stringify(input.vector), input.vector?.length ?? null);
      const key = row?.key ?? db.prepare('SELECT key FROM memory_records WHERE namespace = ? AND id = ?')
        .get(this.namespace, input.id)?.key;
      if (typeof key === 'number' && input.evidence) {
        const snapshots = input.evidence.messages.map(({ id, role, timestamp, content, location }) => ({
          id, role, timestamp, content, ...(location && { location }),
        }));
        db.prepare(`INSERT INTO memory_sources (memory_key, messages, scope) VALUES (?, ?, ?)
          ON CONFLICT (memory_key) DO UPDATE SET messages = excluded.messages, scope = excluded.scope`)
          .run(key, JSON.stringify(snapshots), input.evidence.scope);
      } else if (row) {
        db.prepare('DELETE FROM memory_sources WHERE memory_key = ?').run(Number(row.key));
      }
      if (typeof key === 'number') {
        db.prepare('DELETE FROM memory_literals WHERE memory_key = ?').run(key);
        const insert = db.prepare('INSERT INTO memory_literals (memory_key, value) VALUES (?, ?)');
        for (const value of input.exactValues) insert.run(key, value);
        db.prepare('DELETE FROM memory_fts WHERE rowid = ?').run(key);
        db.prepare('INSERT INTO memory_fts(rowid, tokens) VALUES (?, ?)').run(
          key,
          tokenizeForFts(buildFtsText(input.content, input.topic, input.tags)),
        );
        db.prepare(`INSERT INTO memory_usage (memory_key, content_hash, content_changed_at) VALUES (?, ?, ?)
          ON CONFLICT (memory_key) DO UPDATE SET
            content_hash = excluded.content_hash,
            content_changed_at = CASE
              WHEN memory_usage.content_hash != excluded.content_hash THEN excluded.content_changed_at
              ELSE memory_usage.content_changed_at
            END`).run(key, computeUsageContentHash(input.content), now);
      }
      return this.get(input.id, { trackUsage: false })!;
    }));
  }

  private warnUsageFailure(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    if (/readonly|EROFS|EACCES/i.test(message)) return;
    console.warn(`[evolve:memory] Usage tracking write failed: ${message}`);
  }

  private withUsageWriter(run: (db: DatabaseSync) => void): void {
    if (this.filePath === ':memory:') {
      if (this.readOnly || !this.db) return;
      try { run(this.db); } catch (error) { this.warnUsageFailure(error); }
      return;
    }
    if (!this.readOnly && this.db) {
      try { run(this.db); } catch (error) { this.warnUsageFailure(error); }
      return;
    }
    if (!existsSync(this.filePath)) return;
    let writer: DatabaseSync | undefined;
    try {
      writer = openDb(this.filePath);
      ensureUsageSchema(writer);
      ensureHierarchySchema(writer);
      transaction(writer, () => run(writer!));
    } catch (error) {
      // 只读目录或锁冲突时降级保留检索可用性，其余异常打印告警。
      this.warnUsageFailure(error);
    } finally {
      writer?.close();
    }
  }

  private ensureUsageRow(db: DatabaseSync, id: string, now: string): number | undefined {
    const row = db.prepare('SELECT key, content, updated_at FROM memory_records WHERE namespace = ? AND id = ?')
      .get(this.namespace, id) as { key: number; content: string; updated_at: string } | undefined;
    if (!row) return undefined;
    db.prepare(`INSERT OR IGNORE INTO memory_usage (memory_key, content_hash, content_changed_at) VALUES (?, ?, ?)`)
      .run(row.key, computeUsageContentHash(row.content), row.updated_at || now);
    return row.key;
  }

  private reconcileFuzzyShellsInDb(
    db: DatabaseSync,
    fuzzyKeys: readonly number[],
    now: string,
    minClusterSize = 2,
  ): { archivedFuzzyIds: string[]; releasedMemberIds: string[] } {
    const archivedFuzzyIds: string[] = [];
    const releasedMemberIds: string[] = [];
    const seenKeys = [...new Set(fuzzyKeys)];
    for (const fuzzyKey of seenKeys) {
      const fuzzyRow = db.prepare(
        `SELECT key, id, status, record_kind FROM memory_records WHERE key = ? AND namespace = ?`,
      ).get(fuzzyKey, this.namespace) as { key: number; id: string; status: string; record_kind: string } | undefined;
      if (!fuzzyRow || fuzzyRow.record_kind !== 'fuzzy' || fuzzyRow.status !== 'active') continue;
      const remaining = db.prepare(`
        SELECT fm.member_key AS memberKey, m.id AS memberId
        FROM memory_fuzzy_members fm
        JOIN memory_records m ON m.key = fm.member_key
        WHERE fm.fuzzy_key = ? AND fm.member_state = 'folded' AND m.status = 'active'
      `).all(fuzzyKey) as Array<{ memberKey: number; memberId: string }>;
      if (remaining.length >= minClusterSize) continue;
      // 剩余折叠成员不足最小成簇数：归档该模糊壳，并安全检查多归属成员是否仍被其他活跃模糊记忆承载。
      db.prepare(`UPDATE memory_records SET status = 'archived', updated_at = ? WHERE key = ?`).run(now, fuzzyKey);
      archivedFuzzyIds.push(fuzzyRow.id);
      for (const item of remaining) {
        db.prepare(`UPDATE memory_fuzzy_members SET member_state = 'detached' WHERE fuzzy_key = ? AND member_key = ?`)
          .run(fuzzyKey, item.memberKey);
        const stillFoldedElsewhere = db.prepare(`
          SELECT 1
          FROM memory_fuzzy_members fm
          JOIN memory_records pf ON pf.key = fm.fuzzy_key
          WHERE fm.member_key = ? AND fm.member_state = 'folded' AND pf.status = 'active'
          LIMIT 1
        `).get(item.memberKey);
        if (!stillFoldedElsewhere) {
          db.prepare(`UPDATE memory_records SET tier = 'warm', tier_updated_at = ? WHERE key = ? AND tier = 'deep'`)
            .run(now, item.memberKey);
          releasedMemberIds.push(item.memberId);
        }
      }
    }
    return { archivedFuzzyIds, releasedMemberIds };
  }

  private applyPromotionInDb(
    db: DatabaseSync,
    id: string,
    reason: 'read' | 'feedback',
    now: string,
    minClusterSize = 2,
  ): MemoryTierPromotionEvent | undefined {
    const row = db.prepare(`
      SELECT m.key, m.id, m.tier, m.record_kind AS recordKind, m.status,
        COALESCE(u.read_count, 0) AS readCount,
        COALESCE(u.helpful_count, 0) AS helpfulCount
      FROM memory_records m
      LEFT JOIN memory_usage u ON u.memory_key = m.key
      WHERE m.namespace = ? AND m.id = ?
    `).get(this.namespace, id) as {
      key: number; id: string; tier: string; recordKind: string; status: string;
      readCount: number; helpfulCount: number;
    } | undefined;
    if (!row || row.recordKind !== 'atomic' || row.status !== 'active') return undefined;
    const fromTier = normalizeMemoryTier(row.tier, 'atomic');
    const nowMs = Date.parse(now);
    const effectiveNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
    const cooldownUntil = computeTierCooldownUntil(effectiveNowMs);

    if (fromTier === 'deep') {
      const parentRows = db.prepare(`
        SELECT fm.fuzzy_key AS fuzzyKey, pf.id AS fuzzyId
        FROM memory_fuzzy_members fm
        JOIN memory_records pf ON pf.key = fm.fuzzy_key
        WHERE fm.member_key = ? AND fm.member_state = 'folded'
      `).all(row.key) as Array<{ fuzzyKey: number; fuzzyId: string }>;
      db.prepare(`UPDATE memory_records SET tier = 'warm', tier_updated_at = ?, cooldown_until = ? WHERE key = ?`)
        .run(now, cooldownUntil, row.key);
      db.prepare(`UPDATE memory_fuzzy_members SET member_state = 'promoted', promoted_at = ? WHERE member_key = ? AND member_state = 'folded'`)
        .run(now, row.key);
      const { archivedFuzzyIds, releasedMemberIds } = this.reconcileFuzzyShellsInDb(
        db,
        parentRows.map(item => item.fuzzyKey),
        now,
        minClusterSize,
      );
      return {
        id: row.id,
        fromTier: 'deep',
        toTier: 'warm',
        reason,
        parentFuzzyIds: parentRows.map(item => item.fuzzyId),
        archivedFuzzyIds,
        releasedMemberIds,
      };
    }

    if (fromTier === 'warm' && (reason === 'feedback' || row.readCount >= DEFAULT_TIER_CONFIG.hotReadThreshold || row.helpfulCount > 0)) {
      db.prepare(`UPDATE memory_records SET tier = 'hot', tier_updated_at = ?, cooldown_until = ? WHERE key = ?`)
        .run(now, cooldownUntil, row.key);
      return {
        id: row.id,
        fromTier: 'warm',
        toTier: 'hot',
        reason,
        parentFuzzyIds: [],
        archivedFuzzyIds: [],
        releasedMemberIds: [],
      };
    }

    if (fromTier === 'hot') {
      // 活跃热记忆在被显式读取或收到正向反馈时续期冷却保护，避免刚使用就被降温，且不缩短已有更晚保护期。
      db.prepare(`UPDATE memory_records SET cooldown_until = MAX(COALESCE(cooldown_until, ''), ?) WHERE key = ?`)
        .run(cooldownUntil, row.key);
    }

    return undefined;
  }

  recordHits(ids: readonly string[], now = new Date().toISOString()): void {
    const unique = [...new Set(ids.filter(Boolean))];
    if (!unique.length) return;
    this.withUsageWriter(db => {
      const update = db.prepare('UPDATE memory_usage SET search_hits = search_hits + 1, last_hit_at = ? WHERE memory_key = ?');
      for (const id of unique) {
        const key = this.ensureUsageRow(db, id, now);
        if (key !== undefined) update.run(now, key);
      }
    });
  }

  recordRead(id: string, now = new Date().toISOString()): MemoryTierPromotionEvent | undefined {
    if (!id) return undefined;
    let promotion: MemoryTierPromotionEvent | undefined;
    this.withUsageWriter(db => {
      const key = this.ensureUsageRow(db, id, now);
      if (key !== undefined) {
        db.prepare('UPDATE memory_usage SET read_count = read_count + 1, last_read_at = ? WHERE memory_key = ?').run(now, key);
        promotion = this.applyPromotionInDb(db, id, 'read', now);
      }
    });
    return promotion;
  }

  recordFeedback(id: string, outcome: KnowledgeOutcome, now = new Date().toISOString()): MemoryTierPromotionEvent | undefined {
    if (!id) return undefined;
    let promotion: MemoryTierPromotionEvent | undefined;
    this.withUsageWriter(db => {
      const key = this.ensureUsageRow(db, id, now);
      if (key === undefined) return;
      if (outcome === 'not_applicable') {
        db.prepare('UPDATE memory_usage SET last_feedback_at = ? WHERE memory_key = ?').run(now, key);
        return;
      }
      const column = outcome === 'adopted' || outcome === 'helpful'
        ? 'helpful_count'
        : outcome === 'conflict'
          ? 'conflict_count'
          : 'ineffective_count';
      db.prepare(`UPDATE memory_usage SET ${column} = ${column} + 1, last_feedback_at = ? WHERE memory_key = ?`).run(now, key);
      if (outcome === 'adopted' || outcome === 'helpful') {
        promotion = this.applyPromotionInDb(db, id, 'feedback', now);
      }
    });
    return promotion;
  }

  getUsage(id: string): KnowledgeUsageRecord | undefined {
    return this.getUsageMap([id]).get(id);
  }

  getUsageMap(ids?: readonly string[]): Map<string, KnowledgeUsageRecord> {
    const map = new Map<string, KnowledgeUsageRecord>();
    if (!this.hasTables('memory_records')) return map;
    const hasUsage = this.hasTables('memory_usage');
    const usageCols = hasUsage ? this.tableColumns('memory_usage') : new Set<string>();
    const hasFeedbackCols = usageCols.has('helpful_count') && usageCols.has('ineffective_count') && usageCols.has('conflict_count');
    const feedbackSelect = hasFeedbackCols
      ? ', u.helpful_count AS helpfulCount, u.ineffective_count AS ineffectiveCount, u.conflict_count AS conflictCount, u.last_feedback_at AS lastFeedbackAt'
      : '';
    const filter = ids?.length
      ? ` AND m.id IN (${ids.map(() => '?').join(',')})`
      : '';
    const params: SQLInputValue[] = ids?.length ? [this.namespace, ...ids] : [this.namespace];
    const rows = hasUsage
      ? this.db!.prepare(`
          SELECT m.id, m.content, m.updated_at AS updatedAt,
            u.content_hash AS contentHash, u.content_changed_at AS contentChangedAt,
            u.search_hits AS searchHits, u.read_count AS readCount,
            u.last_hit_at AS lastHitAt, u.last_read_at AS lastReadAt${feedbackSelect}
          FROM memory_records m
          LEFT JOIN memory_usage u ON u.memory_key = m.key
          WHERE m.namespace = ?${filter}
        `).all(...params) as Array<{
          id: string; content: string; updatedAt: string;
          contentHash: string | null; contentChangedAt: string | null;
          searchHits: number | null; readCount: number | null;
          lastHitAt: string | null; lastReadAt: string | null;
          helpfulCount?: number | null; ineffectiveCount?: number | null; conflictCount?: number | null;
          lastFeedbackAt?: string | null;
        }>
      : this.db!.prepare(`SELECT m.id, m.content, m.updated_at AS updatedAt FROM memory_records m WHERE m.namespace = ?${filter}`)
          .all(...params) as Array<{ id: string; content: string; updatedAt: string }>;
    for (const row of rows) {
      const r = row as {
        id: string; content: string; updatedAt: string;
        contentHash?: string | null; contentChangedAt?: string | null;
        searchHits?: number | null; readCount?: number | null;
        lastHitAt?: string | null; lastReadAt?: string | null;
        helpfulCount?: number | null; ineffectiveCount?: number | null; conflictCount?: number | null;
        lastFeedbackAt?: string | null;
      };
      map.set(r.id, {
        contentHash: r.contentHash ?? computeUsageContentHash(r.content),
        contentChangedAt: r.contentChangedAt ?? r.updatedAt,
        searchHits: r.searchHits ?? 0,
        readCount: r.readCount ?? 0,
        ...(r.helpfulCount ? { helpfulCount: r.helpfulCount } : {}),
        ...(r.ineffectiveCount ? { ineffectiveCount: r.ineffectiveCount } : {}),
        ...(r.conflictCount ? { conflictCount: r.conflictCount } : {}),
        ...(r.lastHitAt ? { lastHitAt: r.lastHitAt } : {}),
        ...(r.lastReadAt ? { lastReadAt: r.lastReadAt } : {}),
        ...(r.lastFeedbackAt ? { lastFeedbackAt: r.lastFeedbackAt } : {}),
      });
    }
    return map;
  }

  private resolveRecordKey(idOrPrefix: string): { key: number; id: string; recordKind: MemoryRecordKind } | undefined {
    if (!this.hasTables('memory_records')) return undefined;
    const cols = this.tableColumns('memory_records');
    const kindExpr = cols.has('record_kind') ? 'record_kind AS recordKind' : "'atomic' AS recordKind";
    let row = this.db!.prepare(`SELECT key, id, ${kindExpr} FROM memory_records WHERE namespace = ? AND id = ?`)
      .get(this.namespace, idOrPrefix) as { key: number; id: string; recordKind: string } | undefined;
    if (!row && /^(?:[a-f0-9]{8,}|[0-9a-f-]{8,}|fuzzy-[a-f0-9]{6,})$/i.test(idOrPrefix)) {
      const matches = this.db!.prepare(
        `SELECT key, id, ${kindExpr} FROM memory_records WHERE namespace = ? AND lower(id) LIKE ? ORDER BY id LIMIT 2`,
      ).all(this.namespace, `${idOrPrefix.toLowerCase()}%`) as Array<{ key: number; id: string; recordKind: string }>;
      if (matches.length > 1) throw new InputError(`Ambiguous memory ID prefix: ${idOrPrefix}`);
      row = matches[0];
    }
    if (!row) return undefined;
    return { key: Number(row.key), id: String(row.id), recordKind: normalizeRecordKind(row.recordKind) };
  }

  get(
    id: string,
    options: {
      knowledgeReads?: KnowledgeReads;
      fromSearchId?: string;
      trackUsage?: boolean;
      nowMs?: number;
      onPromote?: (event: MemoryTierPromotionEvent) => void;
    } = {},
  ): MemoryRecord | undefined {
    if (!this.hasTables('memory_records', 'memory_literals', 'memory_sources')) return undefined;
    const fields = this.selectRecordFields;
    let row = this.db!.prepare(`SELECT ${fields} FROM memory_records m WHERE namespace = ? AND id = ?`)
      .get(this.namespace, id) as Row | undefined;
    if (!row && /^(?:[a-f0-9]{8,}|[0-9a-f-]{8,}|fuzzy-[a-f0-9]{6,})$/i.test(id)) {
      const matches = this.db!.prepare(
        `SELECT ${fields} FROM memory_records m WHERE namespace = ? AND lower(id) LIKE ? ORDER BY id LIMIT 2`,
      ).all(this.namespace, `${id.toLowerCase()}%`) as Row[];
      if (matches.length > 1) throw new InputError(`Ambiguous memory ID prefix: ${id}`);
      row = matches[0];
    }
    let result = row && record(row);
    if (result && options.knowledgeReads) {
      options.knowledgeReads.recordRead({
        kind: 'memory', id: result.id, fromSearchId: options.fromSearchId,
        content: result.content, version: result.version,
      });
    }
    const shouldTrack = options.trackUsage ?? !this.readOnly;
    if (result && shouldTrack) {
      const nowIso = options.nowMs !== undefined ? new Date(options.nowMs).toISOString() : new Date().toISOString();
      const promotion = this.recordRead(result.id, nowIso);
      if (promotion) {
        options.onPromote?.(promotion);
        result = {
          ...result,
          tier: promotion.toTier,
          tierUpdatedAt: nowIso,
          cooldownUntil: computeTierCooldownUntil(options.nowMs ?? Date.parse(nowIso)),
        };
      }
    }
    return result;
  }

  getFuzzyMembers(
    fuzzyId: string,
    options: { state?: MemoryFuzzyMemberState | 'all'; includeRecords?: boolean } = {},
  ): MemoryFuzzyMemberRecord[] {
    if (!this.hasTables('memory_records', 'memory_fuzzy_members')) return [];
    const target = this.resolveRecordKey(fuzzyId);
    if (!target) return [];
    const stateFilter = options.state ?? 'all';
    const stateSql = stateFilter === 'all' ? "AND fm.member_state != 'detached'" : 'AND fm.member_state = ?';
    const args: SQLInputValue[] = stateFilter === 'all' ? [target.key] : [target.key, stateFilter];
    const includeRecords = options.includeRecords !== false;
    const rows = this.db!.prepare(`
      SELECT ${includeRecords ? `${this.selectRecordFields}, ` : ''}
        m.id AS memberId, fm.member_state AS memberState, fm.added_at AS addedAt, fm.promoted_at AS promotedAt
      FROM memory_fuzzy_members fm
      JOIN memory_records m ON m.key = fm.member_key
      WHERE fm.fuzzy_key = ? ${stateSql}
      ORDER BY CASE fm.member_state WHEN 'folded' THEN 0 WHEN 'promoted' THEN 1 ELSE 2 END, m.priority DESC, m.updated_at DESC, m.id ASC
    `).all(...args) as Array<Row & { memberId: string; memberState: string; addedAt: string; promotedAt: string | null }>;
    return rows.map(row => {
      const { memberId, memberState, addedAt, promotedAt, ...rest } = row;
      const state: MemoryFuzzyMemberState = memberState === 'promoted' || memberState === 'detached' ? memberState : 'folded';
      return {
        fuzzyId: target.id,
        memberId,
        state,
        addedAt,
        ...(promotedAt ? { promotedAt } : {}),
        ...(includeRecords ? { member: record(rest as Row) } : {}),
      };
    });
  }

  getParentFuzzyIds(memberId: string, state: MemoryFuzzyMemberState | 'all' = 'all'): string[] {
    if (!this.hasTables('memory_records', 'memory_fuzzy_members')) return [];
    const target = this.resolveRecordKey(memberId);
    if (!target) return [];
    const stateSql = state === 'all' ? "AND fm.member_state != 'detached'" : 'AND fm.member_state = ?';
    const args: SQLInputValue[] = state === 'all' ? [target.key] : [target.key, state];
    const rows = this.db!.prepare(`
      SELECT pf.id AS fuzzyId
      FROM memory_fuzzy_members fm
      JOIN memory_records pf ON pf.key = fm.fuzzy_key
      WHERE fm.member_key = ? ${stateSql} AND pf.status = 'active'
      ORDER BY pf.id ASC
    `).all(...args) as Array<{ fuzzyId: string }>;
    return rows.map(row => row.fuzzyId);
  }

  /**
   * 建立模糊记忆与底层成员的多对多关联，按需将成员下沉到 deep 层。
   */
  linkFuzzyMembers(
    fuzzyId: string,
    memberIds: readonly string[],
    options: { foldMembers?: boolean; now?: string } = {},
  ): number {
    const db = this.writableDb();
    const fuzzy = this.resolveRecordKey(fuzzyId);
    if (!fuzzy) throw new InputError(`Fuzzy memory not found: ${fuzzyId}`);
    const now = options.now ?? new Date().toISOString();
    const foldMembers = options.foldMembers !== false;
    return transaction(db, () => {
      let linked = 0;
      const upsertEdge = db.prepare(`
        INSERT INTO memory_fuzzy_members (fuzzy_key, member_key, member_state, added_at, promoted_at)
        VALUES (?, ?, 'folded', ?, NULL)
        ON CONFLICT (fuzzy_key, member_key) DO UPDATE SET
          member_state = 'folded',
          added_at = excluded.added_at,
          promoted_at = NULL
      `);
      const foldMember = db.prepare(`
        UPDATE memory_records SET tier = 'deep', tier_updated_at = ?
        WHERE key = ? AND record_kind = 'atomic' AND status = 'active'
      `);
      for (const memberId of [...new Set(memberIds)]) {
        const member = this.resolveRecordKey(memberId);
        if (!member || member.key === fuzzy.key || member.recordKind !== 'atomic') continue;
        upsertEdge.run(fuzzy.key, member.key, now);
        if (foldMembers) foldMember.run(now, member.key);
        linked++;
      }
      return linked;
    });
  }

  setTier(
    id: string,
    tier: MemoryTier,
    options: { cooldownDays?: number; now?: string } = {},
  ): MemoryRecord | undefined {
    const db = this.writableDb();
    const target = this.resolveRecordKey(id);
    if (!target) return undefined;
    const now = options.now ?? new Date().toISOString();
    const cooldownUntil = options.cooldownDays !== undefined
      ? computeTierCooldownUntil(Date.parse(now) || Date.now(), options.cooldownDays)
      : null;
    transaction(db, () => {
      if (options.cooldownDays !== undefined) {
        db.prepare(`UPDATE memory_records SET tier = ?, tier_updated_at = ?, cooldown_until = ? WHERE key = ?`)
          .run(tier, now, cooldownUntil, target.key);
      } else {
        db.prepare(`UPDATE memory_records SET tier = ?, tier_updated_at = ? WHERE key = ?`)
          .run(tier, now, target.key);
      }
    });
    return this.get(target.id, { trackUsage: false });
  }

  updateClassification(id: string, input: { topic?: string; tags?: readonly string[] }): MemoryRecord | undefined {
    const db = this.writableDb();
    const target = this.resolveRecordKey(id);
    if (!target) return undefined;
    const current = db.prepare('SELECT content, topic, tags_json FROM memory_records WHERE key = ?')
      .get(target.key) as { content: string; topic: string; tags_json: string } | undefined;
    if (!current) return undefined;
    const nextTopic = input.topic !== undefined ? input.topic.trim() : current.topic;
    const nextTags = input.tags !== undefined ? normalizeTags(input.tags) : parseJsonStringArray(current.tags_json);
    const nextTagsJson = JSON.stringify(nextTags);
    if (nextTopic === current.topic && nextTagsJson === current.tags_json) {
      return this.get(target.id, { trackUsage: false });
    }
    transaction(db, () => {
      db.prepare('UPDATE memory_records SET topic = ?, tags_json = ? WHERE key = ?')
        .run(nextTopic, nextTagsJson, target.key);
      db.prepare('DELETE FROM memory_fts WHERE rowid = ?').run(target.key);
      db.prepare('INSERT INTO memory_fts(rowid, tokens) VALUES (?, ?)').run(
        target.key,
        tokenizeForFts(buildFtsText(current.content, nextTopic, nextTags)),
      );
    });
    return this.get(target.id, { trackUsage: false });
  }

  upsertCluster(input: {
    id: string;
    name: string;
    keywords: readonly string[];
    centroidVector?: readonly number[];
    status?: 'active' | 'archived';
    now?: string;
  }): void {
    const db = this.writableDb();
    const now = input.now ?? new Date().toISOString();
    const keywords = normalizeTags(input.keywords);
    db.prepare(`
      INSERT INTO memory_clusters (cluster_id, namespace, name, keywords_json, centroid_vector, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (namespace, cluster_id) DO UPDATE SET
        name = excluded.name,
        keywords_json = excluded.keywords_json,
        centroid_vector = COALESCE(excluded.centroid_vector, memory_clusters.centroid_vector),
        status = excluded.status,
        updated_at = excluded.updated_at
    `).run(
      input.id,
      this.namespace,
      input.name.trim() || input.id,
      JSON.stringify(keywords),
      input.centroidVector?.length ? JSON.stringify(normalized(input.centroidVector)) : null,
      input.status ?? 'active',
      now,
      now,
    );
  }

  listClusters(status: 'active' | 'archived' | 'all' = 'active'): MemoryClusterRecord[] {
    if (!this.hasTables('memory_clusters')) return [];
    const where = status === 'all' ? 'namespace = ?' : 'namespace = ? AND status = ?';
    const args: SQLInputValue[] = status === 'all' ? [this.namespace] : [this.namespace, status];
    const rows = this.db!.prepare(`
      SELECT cluster_id AS id, name, keywords_json AS keywordsJson, status, created_at AS createdAt, updated_at AS updatedAt
      FROM memory_clusters WHERE ${where} ORDER BY updated_at DESC, cluster_id ASC
    `).all(...args) as Array<{
      id: string; name: string; keywordsJson: string; status: string; createdAt: string; updatedAt: string;
    }>;
    return rows.map(row => ({
      id: row.id,
      name: row.name,
      keywords: parseJsonStringArray(row.keywordsJson),
      status: row.status === 'archived' ? 'archived' : 'active',
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    }));
  }

  listTopics(): MemoryTopicSummary[] {
    if (!this.hasTables('memory_records')) return [];
    const cols = this.tableColumns('memory_records');
    if (!cols.has('topic')) return [];
    const rows = this.db!.prepare(`
      SELECT id, tier, record_kind AS recordKind, topic, tags_json AS tagsJson
      FROM memory_records
      WHERE namespace = ? AND status = 'active' AND topic != ''
      ORDER BY topic ASC, id ASC
    `).all(this.namespace) as Array<{
      id: string; tier: string; recordKind: string; topic: string; tagsJson: string;
    }>;
    const clustersByName = new Map(this.listClusters('active').map(c => [c.name.toLowerCase(), c.keywords]));
    const buckets = new Map<string, {
      topic: string; total: number; hot: number; warm: number; fuzzy: number; deep: number;
      tagCounts: Map<string, number>; fuzzyIds: string[];
    }>();
    for (const row of rows) {
      const key = row.topic.trim().toLowerCase();
      if (!key) continue;
      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = {
          topic: row.topic.trim(),
          total: 0, hot: 0, warm: 0, fuzzy: 0, deep: 0,
          tagCounts: new Map(), fuzzyIds: [],
        };
        buckets.set(key, bucket);
      }
      bucket.total++;
      const tier = normalizeMemoryTier(row.tier, normalizeRecordKind(row.recordKind));
      bucket[tier]++;
      if (row.recordKind === 'fuzzy') bucket.fuzzyIds.push(row.id);
      for (const tag of parseJsonStringArray(row.tagsJson)) {
        bucket.tagCounts.set(tag, (bucket.tagCounts.get(tag) ?? 0) + 1);
      }
    }
    return [...buckets.values()]
      .map(bucket => {
        const clusterKeywords = clustersByName.get(bucket.topic.toLowerCase()) ?? [];
        const topTags = [...bucket.tagCounts.entries()]
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .map(([tag]) => tag);
        return {
          topic: bucket.topic,
          total: bucket.total,
          hot: bucket.hot,
          warm: bucket.warm,
          fuzzy: bucket.fuzzy,
          deep: bucket.deep,
          keywords: [...new Set([...clusterKeywords, ...topTags])].slice(0, 8),
          fuzzyIds: bucket.fuzzyIds,
        };
      })
      .sort((a, b) => b.total - a.total || a.topic.localeCompare(b.topic));
  }

  getVectorsByIds(ids: readonly string[]): Map<string, number[]> {
    const map = new Map<string, number[]>();
    if (!ids.length || !this.hasTables('memory_records')) return map;
    const placeholders = ids.map(() => '?').join(',');
    const rows = this.db!.prepare(
      `SELECT id, vector FROM memory_records WHERE namespace = ? AND vector IS NOT NULL AND id IN (${placeholders})`,
    ).all(this.namespace, ...ids) as Array<{ id: string; vector: string }>;
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.vector);
        if (Array.isArray(parsed) && parsed.length) map.set(row.id, parsed as number[]);
      } catch {
        // 忽略损坏的向量字段
      }
    }
    return map;
  }

  sources(id: string): MemorySource[] {
    if (!this.hasTables('memory_records', 'memory_sources')) return [];
    const row = this.db!.prepare(`SELECT m.session, s.messages FROM memory_records m
      JOIN memory_sources s ON m.key = s.memory_key WHERE m.namespace = ? AND m.id = ?`).get(this.namespace, id);
    if (!row) return [];
    return (JSON.parse(String(row.messages)) as ConversationMessage[]).map(message => ({ ...message, session: String(row.session) }));
  }

  delete(id: string): boolean {
    const db = this.writableDb();
    return transaction(db, () => {
      const now = new Date().toISOString();
      const target = this.resolveRecordKey(id);
      const affectedFuzzyKeys = target && this.hasTables('memory_fuzzy_members')
        ? (db.prepare(`SELECT fuzzy_key AS fuzzyKey FROM memory_fuzzy_members WHERE member_key = ? AND member_state = 'folded'`)
            .all(target.key) as Array<{ fuzzyKey: number }>).map(item => item.fuzzyKey)
        : [];
      this.archive(db, id, now, 'delete');
      const row = db.prepare('DELETE FROM memory_records WHERE namespace = ? AND id = ? RETURNING key')
        .get(this.namespace, id);
      if (!row) return false;
      db.prepare('DELETE FROM memory_fts WHERE rowid = ?').run(Number(row.key));
      if (affectedFuzzyKeys.length) {
        this.reconcileFuzzyShellsInDb(db, affectedFuzzyKeys, now);
      }
      return true;
    });
  }

  /** 把当前版本复制到 memory_history（自增键，重建后的同号版本也不会互相覆盖）。 */
  private archive(db: DatabaseSync, id: string, archivedAt: string, reason: 'update' | 'delete', condition = '', args: SQLInputValue[] = []) {
    db.prepare(`INSERT INTO memory_history (
        namespace, id, version, content, type, scene, session, priority, source_ids, updated_at, archived_at, reason
      ) SELECT namespace, id, version, content, type, scene, session, priority, source_ids, updated_at, ?, ?
      FROM memory_records WHERE namespace = ? AND id = ? ${condition}`)
      .run(archivedAt, reason, this.namespace, id, ...args);
  }

  /** 按归档时间倒序返回旧版本（含已删除记录）。 */
  history(id: string): MemoryHistoryRecord[] {
    if (!this.hasTables('memory_history')) return [];
    const rows = this.db!.prepare(`SELECT id, version, content, type, scene, session, priority, source_ids, updated_at, archived_at, reason
      FROM memory_history WHERE namespace = ? AND id = ? ORDER BY key DESC`).all(this.namespace, id);
    return rows.map(row => ({
      id: String(row.id), version: Number(row.version), content: String(row.content), type: String(row.type),
      scene: String(row.scene), session: String(row.session), priority: Number(row.priority),
      sourceMessageIds: JSON.parse(String(row.source_ids)) as string[], updatedAt: String(row.updated_at),
      archivedAt: String(row.archived_at), reason: row.reason === 'delete' ? 'delete' : 'update',
    }));
  }

  private filterWhere(
    options: Pick<
      MemorySearchOptions,
      'type' | 'scene' | 'session' | 'status' | 'tier' | 'tiers' | 'recordKind' | 'topic' | 'tag' | 'withinFuzzyId'
    >,
  ): {
    where: string;
    args: SQLInputValue[];
  } {
    const clauses = ['m.namespace = ?'];
    const args: SQLInputValue[] = [this.namespace];
    const cols = this.tableColumns('memory_records');
    for (const field of ['type', 'scene', 'session'] as const) {
      if (options[field] !== undefined) {
        clauses.push(`m.${field} = ?`);
        args.push(options[field]);
      }
    }
    if (cols.has('status')) {
      const status = options.status ?? 'active';
      if (status === 'non_active') {
        clauses.push("m.status != 'active'");
      } else if (status !== 'all') {
        clauses.push('m.status = ?');
        args.push(status);
      }
    }
    if (options.withinFuzzyId !== undefined) {
      if (!this.hasTables('memory_fuzzy_members')) {
        clauses.push('1 = 0');
      } else {
        const fuzzy = this.resolveRecordKey(options.withinFuzzyId);
        if (!fuzzy) {
          clauses.push('1 = 0');
        } else {
          clauses.push(
            `EXISTS (SELECT 1 FROM memory_fuzzy_members fm WHERE fm.fuzzy_key = ? AND fm.member_key = m.key AND fm.member_state != 'detached')`,
          );
          args.push(fuzzy.key);
        }
      }
    }
    if (cols.has('tier')) {
      if (options.tiers?.length) {
        clauses.push(`m.tier IN (${options.tiers.map(() => '?').join(',')})`);
        args.push(...options.tiers);
      } else if (options.tier !== undefined) {
        if (options.tier === 'top') {
          clauses.push("m.tier != 'deep'");
        } else if (options.tier !== 'all') {
          clauses.push('m.tier = ?');
          args.push(options.tier);
        }
      } else if (options.withinFuzzyId === undefined) {
        // 默认顶层检索自动隐藏已折叠到模糊记忆下的 deep 层成员，避免噪音。
        clauses.push("m.tier != 'deep'");
      }
    }
    if (cols.has('record_kind') && options.recordKind && options.recordKind !== 'all') {
      clauses.push('m.record_kind = ?');
      args.push(options.recordKind);
    }
    if (cols.has('topic') && options.topic !== undefined) {
      clauses.push('lower(m.topic) = lower(?)');
      args.push(options.topic.trim());
    }
    if (cols.has('tags_json') && options.tag !== undefined) {
      clauses.push(`EXISTS (SELECT 1 FROM json_each(m.tags_json) WHERE lower(value) = lower(?))`);
      args.push(options.tag.trim());
    }
    return { where: clauses.join(' AND '), args };
  }

  /**
   * 列出当前命名空间下满足过滤条件的工作记忆，按优先级和更新时间倒序排列。
   */
  list(options: MemoryListOptions = {}) {
    const limit = searchLimit(options.limit);
    const page = options.page ?? 1;
    const offset = pageOffset(page, limit);
    const take = options.page === undefined ? limit : limit + 1;
    if (!this.hasTables('memory_records', 'memory_literals', 'memory_sources')) {
      return {
        results: [] as MemoryRecord[],
        ...(options.page !== undefined && { pagination: pagination(page, limit, false) }),
      };
    }
    const { where, args } = this.filterWhere(options);
    const rows = this.db!.prepare(`SELECT ${this.selectRecordFields} FROM memory_records m WHERE ${where}
      ORDER BY m.priority DESC, m.updated_at DESC, m.id ASC LIMIT ? OFFSET ?`)
      .all(...args, take, offset) as Row[];
    return {
      results: rows.slice(0, limit).map(record),
      ...(options.page !== undefined && { pagination: pagination(page, limit, rows.length > limit) }),
    };
  }

  async search(query: string, options: MemorySearchOptions = {}) {
    const text = requireText(query, 'query');
    const limit = searchLimit(options.limit);
    const page = options.page ?? 1;
    const offset = pageOffset(page, limit);
    const take = options.page === undefined ? limit : limit + 1;
    const shouldTrack = options.trackUsage ?? !this.readOnly;
    const shouldDecay = options.applyDecay !== false;
    const nowMs = options.nowMs ?? Date.now();
    const isWithinFuzzy = options.withinFuzzyId !== undefined;
    const finalize = async (strategy: 'exact' | 'fts' | 'embedding' | 'hybrid', hits: Hit[]) => {
      let pageHits = hits.slice(0, limit);
      if (options.expandFuzzy && !isWithinFuzzy && pageHits.some(item => item.recordKind === 'fuzzy')) {
        const expandLimit = options.expandLimit ?? 3;
        pageHits = await Promise.all(pageHits.map(async item => {
          if (item.recordKind !== 'fuzzy') return item;
          const sub = await this.search(text, {
            withinFuzzyId: item.id,
            limit: expandLimit,
            trackUsage: false,
            applyDecay: options.applyDecay,
            nowMs,
          });
          return sub.results.length ? { ...item, expandedMembers: sub.results } : item;
        }));
      }
      if (shouldTrack && pageHits.length > 0) {
        this.recordHits(pageHits.map(item => item.id));
      }
      return {
        strategy, results: pageHits,
        ...(options.page !== undefined && { pagination: pagination(page, limit, hits.length > limit) }),
      };
    };
    const isExact = exactMemoryValues(text).includes(text);
    if (!this.hasTables('memory_records', 'memory_literals', 'memory_sources', 'memory_fts')) {
      return finalize(isExact ? 'exact' : 'fts', []);
    }
    const db = this.db!;
    const fields = this.selectRecordFields;
    const { where, args } = this.filterWhere(options);
    const factorFor = (usageMap: Map<string, KnowledgeUsageRecord>) => (item: Hit) => {
      if (!shouldDecay) return 1;
      const usage = usageMap.get(item.id);
      const decay = computeDecayFactor({
        kind: item.recordKind === 'fuzzy' ? 'fuzzy' : 'episodic',
        contentChangedAt: usage?.contentChangedAt ?? item.updatedAt,
        readCount: usage?.readCount ?? 0,
        helpfulCount: usage?.helpfulCount ?? 0,
        ineffectiveCount: usage?.ineffectiveCount ?? 0,
        conflictCount: usage?.conflictCount ?? 0,
        nowMs,
      });
      return isWithinFuzzy ? decay : decay * computeTierWeight(item.tier);
    };
    if (isExact) {
      const indexed = `FROM memory_literals l JOIN memory_records m ON m.key = l.memory_key WHERE l.value = ? AND ${where}`;
      const candidateLimit = shouldDecay ? (options.page === undefined ? Math.max(limit * 3, 50) : -1) : take;
      const candidateOffset = shouldDecay ? 0 : offset;
      const rows = db.prepare(`SELECT ${fields} ${indexed} ORDER BY m.priority DESC, m.updated_at DESC, m.id ASC LIMIT ? OFFSET ?`)
        .all(text, ...args, candidateLimit, candidateOffset) as Row[];
      const rawResults = rows.map(row => ({ ...record(row), score: 1 }));
      // 旧条目仍可按其实际存储内容精确检索。
      if (candidateLimit < 0 || rawResults.length < candidateLimit) {
        const indexedCount = candidateOffset && !rows.length
          ? Number(db.prepare(`SELECT count(*) AS count ${indexed}`).get(text, ...args)?.count) : candidateOffset;
        let skip = Math.max(0, candidateOffset - indexedCount);
        const legacy = db.prepare(`SELECT ${fields} FROM memory_records m
          WHERE ${where} AND instr(m.content, ?) > 0 AND NOT EXISTS
          (SELECT 1 FROM memory_sources WHERE memory_key = m.key) AND NOT EXISTS
          (SELECT 1 FROM memory_literals WHERE memory_key = m.key AND value = ?) ORDER BY m.priority DESC, m.updated_at DESC, m.id ASC`).iterate(...args, text, text) as Iterable<Row>;
        for (const row of legacy) {
          if (!exactMemoryValues(row.content).includes(text)) continue;
          if (skip) { skip--; continue; }
          rawResults.push({ ...record(row), score: 1 });
          if (candidateLimit >= 0 && rawResults.length === candidateLimit) break;
        }
      }
      if (!shouldDecay || !rawResults.length) {
        return finalize('exact', rawResults);
      }
      const usageMap = this.getUsageMap(rawResults.map(item => item.id));
      const factorOf = factorFor(usageMap);
      const ranked = rawResults
        .map(item => ({ ...item, score: factorOf(item) }))
        .sort((a, b) =>
          b.score - a.score || b.priority - a.priority || b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
      return finalize('exact', ranked.slice(offset, offset + take));
    }
    const embedding = options.embedding ?? await this.embed?.(text);
    const vector = embedding === undefined ? undefined : normalized(embedding);
    const expression = buildFtsQuery(text);
    const rerankInJs = Boolean(vector) || shouldDecay;
    // 分页或启用时间衰减重排时先读取足够候选，再按衰减后得分统一排序切片。
    const candidates = rerankInJs ? (options.page === undefined ? limit * 3 : -1) : take;
    const rawKeyword: Hit[] = expression ? (db.prepare(`
      SELECT ${fields}, bm25(memory_fts) AS rank FROM memory_fts
      JOIN memory_records m ON m.key = memory_fts.rowid
      WHERE memory_fts MATCH ? AND ${where} ORDER BY rank, m.id LIMIT ? OFFSET ?
    `).all(expression, ...args, candidates, rerankInJs ? 0 : offset) as (Row & { rank: number })[]).map(({ rank, ...row }) => ({
      ...record(row), score: bm25RankToScore(rank),
    })) : [];
    const rawSemantic: Hit[] = [];
    if (vector) {
      const statement = db.prepare(`
        SELECT ${fields}, m.vector FROM memory_records m WHERE ${where} AND m.dimensions = ? ORDER BY m.id
      `);
      for (const row of statement.iterate(...args, vector.length) as Iterable<Row>) {
        const other: number[] = JSON.parse(row.vector!);
        const score = vector.reduce((sum, value, i) => sum + value * other[i], 0);
        if (score > 0) rawSemantic.push({ ...record(row), score });
      }
      rawSemantic.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
      if (candidates >= 0) rawSemantic.length = Math.min(candidates, rawSemantic.length);
    }
    const usageIds = [...new Set([...rawKeyword, ...rawSemantic].map(item => item.id))];
    const usageMap = shouldDecay && usageIds.length ? this.getUsageMap(usageIds) : new Map<string, KnowledgeUsageRecord>();
    const factorOf = factorFor(usageMap);
    const applyDecay = (hits: Hit[]) => shouldDecay
      ? hits.map(item => ({ ...item, score: item.score * factorOf(item) }))
          .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
      : hits;
    const keyword = applyDecay(rawKeyword);
    const semantic = applyDecay(rawSemantic);
    if (keyword.length && semantic.length) {
      const merged = rrfMerge([keyword, semantic], item => item.id)
        .map(({ rrfScore, ...item }) => ({ ...item, score: rrfScore * factorOf(item) }))
        .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
      return finalize('hybrid', merged.slice(offset, offset + take));
    }
    if (semantic.length) return finalize('embedding', semantic.slice(offset, offset + take));
    return finalize('fts', rerankInJs ? keyword.slice(offset, offset + take) : keyword);
  }

  async extract(messages: ConversationMessage[], options: ExtractionOptions): Promise<MemoryRecord[]> {
    return (await this.writeMany(groundMemories(await extractMemoryInputs(messages, options), messages)))!;
  }

  extractionOffset(source: string, session: string): number {
    if (!this.hasTables('memory_extraction_offsets')) return 0;
    const row = this.db!.prepare(`SELECT offset FROM memory_extraction_offsets
      WHERE namespace = ? AND source = ? AND session = ?`).get(this.namespace, source, session);
    return Number(row?.offset ?? 0);
  }

  async extractIncremental(messages: ConversationMessage[], options: ExtractionOptions & {
    source: string;
    from: number;
    to: number;
  }): Promise<MemoryRecord[] | undefined> {
    const db = this.writableDb();
    const { source, session, from, to } = options;
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to <= from) {
      throw new InputError('Invalid memory extraction offsets');
    }
    if (this.extractionOffset(source, session) !== from) return;
    const inputs = groundMemories(await extractMemoryInputs(messages, options), messages);
    return this.writeMany(inputs, () => {
      if (this.extractionOffset(source, session) !== from) return false;
      db.prepare(`INSERT INTO memory_extraction_offsets (namespace, source, session, offset) VALUES (?, ?, ?, ?)
        ON CONFLICT (namespace, source, session) DO UPDATE SET offset = excluded.offset`)
        .run(this.namespace, source, session, to);
      return true;
    });
  }
}

function clipExtractionContent(content: string, maxChars: number): string {
  if (content.length <= maxChars) return content;
  const head = Math.floor(maxChars * 0.65);
  const tail = Math.max(200, maxChars - head - 32);
  return `${content.slice(0, head)}\n...[truncated ${content.length - head - tail} chars]...\n${content.slice(-tail)}`;
}

function batchExtractionMessages(messages: readonly ConversationMessage[], maxChars: number): ConversationMessage[][] {
  const perMessageMax = Math.max(1000, maxChars - 1500);
  const clipped = messages.map(message =>
    message.content.length > perMessageMax
      ? { ...message, content: clipExtractionContent(message.content, perMessageMax) }
      : message);
  const total = clipped.reduce((sum, item) => sum + item.content.length + 80, 0);
  if (total <= maxChars) return [clipped];
  const batches: ConversationMessage[][] = [];
  let current: ConversationMessage[] = [];
  let chars = 0;
  for (const message of clipped) {
    const cost = message.content.length + 80;
    if (current.length > 0 && chars + cost > maxChars) {
      batches.push(current);
      current = [];
      chars = 0;
    }
    current.push(message);
    chars += cost;
  }
  if (current.length) batches.push(current);
  return batches;
}

export async function extractMemoryInputs(messages: ConversationMessage[], options: ExtractionOptions): Promise<MemoryInput[]> {
  const session = requireText(options.session, 'session');
  if (!messages.length) return [];
  const ids = validateConversationMessages(messages);
  const agentMemoryPrompt = options.agentMemoryPrompt ?? getExtractMemoriesAgentPrompt(options.mode);
  const useL1Prompt = !options.systemPrompt && agentMemoryPrompt.kind === 'memory-extract';
  const formatHint = agentMemoryPrompt.kind === 'closeout-harvest'
    ? 'Return ONLY a JSON array shaped like [{"memories":[{"type":"work_method","content":"...","source_message_ids":["exact supplied ID"]}]}] or []. Allowed types: work_method, constraint, workflow_issue, deterministic_check.'
    : agentMemoryPrompt.kind === 'session-signal'
      ? 'Return ONLY a JSON array shaped like [{"memories":[{"type":"correction","content":"...","source_message_ids":["exact supplied ID"]}]}] or [].'
      : 'Return ONLY a JSON array shaped like [{"scene_name":"...","message_ids":["..."],"memories":[{"content":"...","type":"work_fact","source_message_ids":["..."]}]}].';
  const maxPromptChars = Number(process.env.AGENT_MEMORY_MAX_PROMPT_CHARS) || 18_000;
  const batches = batchExtractionMessages(messages, maxPromptChars);
  const collected: MemoryInput[] = [];
  const seenIds = new Set<string>();
  for (let index = 0; index < batches.length; index++) {
    const batch = batches[index]!;
    const prompt = useL1Prompt ? formatExtractionPrompt({ newMessages: batch }) : formatEvidencePrompt(batch);
    const batchNumber = index + 1;
    const startedAt = Date.now();
    options.onProgress?.({
      phase: 'extract',
      batch: batchNumber,
      totalBatches: batches.length,
      messages: batch.length,
      promptChars: prompt.length,
      status: 'start',
    });
    const items = await chatWithFormatRetry(
      options.llm,
      { system: options.systemPrompt ?? agentMemoryPrompt.system, prompt, label: agentMemoryPrompt.label },
      raw => parseExtraction(raw, session, ids),
      formatHint,
    );
    options.onProgress?.({
      phase: 'extract',
      batch: batchNumber,
      totalBatches: batches.length,
      messages: batch.length,
      promptChars: prompt.length,
      status: 'done',
      extracted: items.length,
      durationMs: Date.now() - startedAt,
    });
    for (const item of items) {
      if (item.id && seenIds.has(item.id)) continue;
      if (item.id) seenIds.add(item.id);
      collected.push(item);
    }
  }
  return collected;
}

export function validateConversationMessages(messages: readonly ConversationMessage[]): Set<string> {
  const ids = new Set<string>();
  for (const message of messages) {
    const id = requireText(message?.id, 'message id');
    if (ids.has(id)) throw new InputError(`Duplicate message id: ${id}`);
    if (!['user', 'assistant', 'system', 'tool'].includes(message.role) ||
        (typeof message.timestamp !== 'number' && typeof message.timestamp !== 'string') ||
        !Number.isFinite(new Date(message.timestamp).getTime())) {
      throw new InputError(`Invalid role or timestamp for message: ${id}`);
    }
    requireText(message.content, 'message content');
    if (id !== message.id) throw new InputError('message id cannot have surrounding whitespace');
    ids.add(id);
  }
  return ids;
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Invalid ${label} in memory extraction response`);
  }
  return value as Record<string, unknown>;
}

function parseExtraction(raw: string, session: string, messageIds: Set<string>): MemoryInput[] {
  const items = extractJsonArray(raw, ['scenes', 'memories', 'items', 'results', 'data']);
  if (!items) throw new Error('Memory extraction response must contain a JSON array');
  // 小模型在 closeout/signal 场景可能省略外层 scene 包装而直接返回扁平记忆数组，这里统一归一。
  const scenes = items.length > 0 && items.every(item => {
    const record = object(item, 'scene');
    return record.memories === undefined && typeof record.content === 'string';
  }) ? [{ memories: items }] : items;
  const knownIds = (ids: unknown) => Array.isArray(ids)
    ? [...new Set(ids.map(String).filter(id => messageIds.has(id)))].sort()
    : [];
  return scenes.flatMap(value => {
    const scene = object(value, 'scene');
    if (!Array.isArray(scene.memories)) throw new Error('Memory extraction scene requires a memories array');
    return scene.memories.map(value => {
      const memory = object(value, 'memory');
      const content = requireText(memory.content, 'memory content');
      const type = requireText(memory.type ?? 'episodic', 'memory type');
      const cited = knownIds(memory.source_message_ids);
      const sourceMessageIds = cited.length ? cited : knownIds(scene.message_ids);
      const id = extractedMemoryId(session, type, content, sourceMessageIds);
      const topic = typeof memory.topic === 'string' && memory.topic.trim() ? memory.topic.trim() : undefined;
      const tags = Array.isArray(memory.tags)
        ? normalizeTags(memory.tags.filter((item): item is string => typeof item === 'string'))
        : undefined;
      return {
        id, content, type, session, sourceMessageIds,
        scene: typeof scene.scene_name === 'string' ? scene.scene_name : '',
        priority: typeof memory.priority === 'number' ? memory.priority : undefined,
        ...(topic ? { topic } : {}),
        ...(tags?.length ? { tags } : {}),
      };
    });
  });
}
