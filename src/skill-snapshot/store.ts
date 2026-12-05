import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { InputError } from '../common.js';

export function rawGit(root: string, args: string[], env: NodeJS.ProcessEnv = process.env, input?: Buffer | string): Buffer {
  return execFileSync('git', args, {
    cwd: root, env: { ...env, GIT_OPTIONAL_LOCKS: '0' }, input,
    windowsHide: true, maxBuffer: 64 * 1024 * 1024, stdio: ['pipe', 'pipe', 'inherit'],
  });
}

export function snapshotStore(root: string): string {
  const common = rawGit(root, ['rev-parse', '--git-common-dir']).toString().trim();
  return join(realpathSync(isAbsolute(common) ? common : resolve(root, common)), 'evolve-snapshots');
}

// 读侧仅增加对象可见性，不改变项目写入位置或父进程环境。
export function objectStoreEnv(root: string): NodeJS.ProcessEnv {
  const store = snapshotStore(root);
  if (!existsSync(join(store, 'HEAD'))) return { ...process.env };
  const objectPath = join(store, 'objects');
  const quoted = JSON.stringify(objectPath);
  const inherited = process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
  return {
    ...process.env,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: inherited ? inherited + delimiter + quoted : quoted,
  };
}

// 写侧不借用项目库或调用者的 alternate，保证发布图完全本地自持。
export function snapshotWriteEnv(store: string): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) delete env[key];
  env.GIT_OBJECT_DIRECTORY = join(store, 'objects');
  return env;
}

export function ensureSnapshotStore(root: string): string {
  const store = snapshotStore(root);
  const format = rawGit(root, ['rev-parse', '--show-object-format']).toString().trim();
  if (!existsSync(store)) {
    const temporary = mkdtempSync(join(dirname(store), 'evolve-snapshots-'));
    try {
      rawGit(root, ['init', '--bare', '--template=', '--object-format=' + format, temporary], snapshotWriteEnv(temporary));
      try {
        renameSync(temporary, store);
      } catch (error) {
        if (!existsSync(join(store, 'HEAD'))) throw error;
        // 另一创建者已原子发布完整库，复用其结果。
      }
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  }
  const actual = rawGit(root, ['--git-dir=' + store, 'rev-parse', '--show-object-format'], snapshotWriteEnv(store)).toString().trim();
  if (actual !== format) throw new InputError('Skill snapshot object format differs from project');
  return store;
}
