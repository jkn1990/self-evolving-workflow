import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { InputError } from '../common.js';
import { ensureSnapshotStore, rawGit, snapshotWriteEnv } from './store.js';

interface Entry {
  path: string;
  mode: string;
  oid: string;
  bytes?: Buffer;
}

function signature(entries: Entry[]): string {
  return entries.map(item => `${item.mode} ${item.oid}\t${item.path}\0`).join('');
}

export function captureSkillInputs(root: string, skillRoots: readonly string[]) {
  root = realpathSync(root);
  const top = realpathSync(rawGit(root, ['rev-parse', '--show-toplevel']).toString().trim());
  const prefix = relative(top, root).split(sep).join('/');
  const roots = skillRoots.map(path => prefix ? prefix + '/' + path : path);
  const head = rawGit(top, ['rev-parse', 'HEAD^{commit}']).toString().trim();
  const headEntries: Entry[] = [];
  const records = rawGit(top, ['ls-tree', '-r', '-z', head, '--', ...roots]).toString('utf8').split('\0');
  for (const record of records) {
    if (!record) continue;
    const match = /^(\d+) (\w+) ([a-f0-9]+)\t(.+)$/.exec(record);
    if (!match || !['100644', '100755'].includes(match[1]) || match[2] !== 'blob') {
      throw new InputError('Unsupported Skill snapshot entry in HEAD: ' + record);
    }
    headEntries.push({ path: match[4], mode: match[1], oid: match[3] });
  }
  const baseline = new Map(headEntries.map(item => [item.path, item]));
  const entries: Entry[] = [];
  const canonical = join(root, '.evolve', 'skills');
  const isHostAlias = (path: string, rel: string) => {
    const parts = rel.split('/');
    if (!['.agents', '.codex', '.claude'].includes(parts[0]) || parts[1] !== 'skills' || parts.length > 3) return false;
    const target = parts.length === 2 ? canonical : join(canonical, parts[2]);
    // 仅排除指向本项目规范安装源的宿主目录别名，绝不展开外链。
    return !!lstatSync(target, { throwIfNoEntry: false }) && realpathSync(path) === realpathSync(target);
  };
  const visit = (path: string, rel: string) => {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return;
    if (stat.isSymbolicLink()) {
      if (!baseline.has(prefix ? prefix + '/' + rel : rel) && isHostAlias(path, rel)) return;
      throw new InputError('Unsupported Skill snapshot symbolic link: ' + rel);
    }
    if (stat.isDirectory()) {
      if (lstatSync(join(path, '.git'), { throwIfNoEntry: false })) throw new InputError('Unsupported Skill snapshot nested repository: ' + rel);
      for (const name of readdirSync(path).sort()) visit(join(path, name), rel + '/' + name);
      return;
    }
    if (!stat.isFile()) throw new InputError('Unsupported Skill snapshot entry: ' + rel);
    const repoPath = prefix ? prefix + '/' + rel : rel;
    entries.push({ path: repoPath, mode: '', oid: '' });
  };
  const scratch = mkdtempSync(join(tmpdir(), 'evolve-normalize-'));
  try {
    const objects = join(scratch, 'objects');
    const index = join(scratch, 'index');
    mkdirSync(objects);
    const projectObjects = rawGit(top, ['rev-parse', '--git-path', 'objects']).toString().trim();
    const alternate = JSON.stringify(isAbsolute(projectObjects) ? projectObjects : resolve(top, projectObjects));
    const projectIndex = rawGit(top, ['rev-parse', '--git-path', 'index']).toString().trim();
    const indexPath = isAbsolute(projectIndex) ? projectIndex : resolve(top, projectIndex);
    if (lstatSync(indexPath, { throwIfNoEntry: false })) copyFileSync(indexPath, index);
    // 克隆索引维持属性 fallback/text=auto；转换只改临时索引与临时对象。
    const inherited = process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
    const env = {
      ...process.env, GIT_OBJECT_DIRECTORY: objects, GIT_INDEX_FILE: index,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: inherited ? inherited + delimiter + alternate : alternate,
    };
    for (const path of skillRoots) {
      const parts = path.split('/');
      for (let i = 1; i < parts.length; i++) {
        const ancestor = join(root, ...parts.slice(0, i));
        if (lstatSync(ancestor, { throwIfNoEntry: false })?.isSymbolicLink()) {
          throw new InputError('Unsupported Skill snapshot symbolic link: ' + parts.slice(0, i).join('/'));
        }
      }
      visit(resolve(root, path), path);
    }
    if (entries.length) {
      rawGit(top, ['update-index', '--add', '-z', '--stdin'], env, entries.map(entry => entry.path + '\0').join(''));
      const normalized = rawGit(top, ['ls-files', '--stage', '-z', '--', ...roots], env).toString().split('\0');
      const byPath = new Map<string, { mode: string; oid: string }>();
      for (const record of normalized) {
        const match = /^(100644|100755) ([a-f0-9]+) 0\t(.+)$/.exec(record);
        if (match) byPath.set(match[3], { mode: match[1], oid: match[2] });
      }
      for (const entry of entries) {
        const normalized = byPath.get(entry.path);
        if (!normalized) throw new InputError('Skill normalization omitted entry: ' + entry.path);
        entry.oid = normalized.oid;
        entry.mode = normalized.mode;
        entry.bytes = rawGit(top, ['cat-file', 'blob', entry.oid], env);
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  // 缺失且带 skip-worktree 标记的文件是未展开输入，不是真实删除。
  const indexed = rawGit(top, ['--no-optional-locks', 'ls-files', '-v', '--stage', '-z', '--', ...roots]).toString().split('\0');
  for (const record of indexed) {
    if (!/^[Ss] /.test(record)) continue;
    const match = /^[Ss] (\d+) ([a-f0-9]+) (\d)\t(.+)$/.exec(record);
    if (!match || !['100644', '100755'].includes(match[1]) || match[3] !== '0') {
      throw new InputError('Unsupported sparse Skill snapshot entry: ' + record);
    }
    if (lstatSync(join(top, match[4]), { throwIfNoEntry: false })) continue;
    entries.push({ path: match[4], mode: match[1], oid: match[2], bytes: rawGit(top, ['cat-file', 'blob', match[2]]) });
  }
  const order = (a: Entry, b: Entry) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path));
  entries.sort(order);
  headEntries.sort(order);
  return { top, head, entries, unchanged: signature(entries) === signature(headEntries) };
}

export function publishSkillSnapshot(root: string, capture: ReturnType<typeof captureSkillInputs>): string {
  const store = ensureSnapshotStore(root);
  const scratch = mkdtempSync(join(tmpdir(), 'evolve-snapshot-'));
  const env = { ...snapshotWriteEnv(store), GIT_INDEX_FILE: join(scratch, 'index') };
  try {
    // 已规范化字节只做无过滤写入，避免临时 tree 索引改变属性 fallback。
    const entries = capture.entries.map(entry => {
      const oid = rawGit(capture.top, ['hash-object', '-w', '--no-filters', '--stdin'], env, entry.bytes).toString().trim();
      if (oid !== entry.oid) throw new InputError('Skill normalized content OID differs: ' + entry.path);
      return `${entry.mode} ${oid}\t${entry.path}\0`;
    });
    const gitDir = '--git-dir=' + store;
    rawGit(capture.top, [gitDir, 'read-tree', '--empty'], env);
    rawGit(capture.top, [gitDir, 'update-index', '-z', '--index-info'], env, entries.join(''));
    const tree = rawGit(capture.top, [gitDir, 'write-tree'], env).toString().trim();
    const commitEnv = {
      ...env,
      GIT_AUTHOR_NAME: 'evolve-snapshot', GIT_COMMITTER_NAME: 'evolve-snapshot',
      GIT_AUTHOR_EMAIL: 'snapshot@evolve.invalid', GIT_COMMITTER_EMAIL: 'snapshot@evolve.invalid',
      GIT_AUTHOR_DATE: '@1600000000 +0000', GIT_COMMITTER_DATE: '@1600000000 +0000',
    };
    const commit = rawGit(capture.top, ['-c', 'i18n.commitEncoding=UTF-8', gitDir, 'commit-tree', '--no-gpg-sign', tree], commitEnv,
      'evolve skill snapshot\n\nTree-Format: evolve-skill-tree/1\n').toString().trim();
    rawGit(capture.top, [gitDir, 'update-ref', 'refs/evolve/snapshots/' + commit, commit], env);
    return commit;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
