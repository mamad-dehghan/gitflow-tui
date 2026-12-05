import { spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export type FlowType = 'feature' | 'bugfix' | 'release' | 'hotfix' | 'support';
export const FLOW_TYPES: FlowType[] = ['feature', 'bugfix', 'release', 'hotfix', 'support'];

export type LineHandler = (line: string, stream: 'out' | 'err') => void;

export type RunOptions = {
  cwd?: string;
  onLine?: LineHandler;
  debug?: boolean;
  env?: NodeJS.ProcessEnv;
  input?: string;
  inherit?: boolean;
};

export type RunResult = { code: number; stdout: string; stderr: string };

export class GitError extends Error {
  result: RunResult;
  command: string;
  constructor(message: string, result: RunResult, command = '') {
    super(message);
    this.name = 'GitError';
    this.result = result;
    this.command = command;
  }
}

export type FlowConfig = {
  master: string;
  develop: string;
  prefix: Record<FlowType, string>;
  tagPrefix: string;
  remote: string;
};

export type Repo = {
  root: string;
  currentBranch: string;
  remotes: string[];
  flow: FlowConfig | null;
  flowVersion: string;
  variant: 'avh' | 'next';
  initialized: boolean;
};

export type BranchInfo = {
  name: string;
  type: FlowType | 'root';
  local: boolean;
  remote: boolean;
  current: boolean;
  upstream: string;
  ahead: number;
  behind: number;
};

export type TagInfo = {
  name: string;
  date: number;
  subject: string;
  local: boolean;
  remote: boolean;
};

const DEFAULT_PREFIX: Record<FlowType, string> = {
  feature: 'feature/',
  bugfix: 'bugfix/',
  release: 'release/',
  hotfix: 'hotfix/',
  support: 'support/',
};

export function runCommand(command: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
  const cwd = opts.cwd ?? process.cwd();
  const env = { ...process.env, ...opts.env };

  if (opts.debug) {
    opts.onLine?.(`$ ${command} ${args.map(shellish).join(' ')}`, 'out');
  }

  if (opts.inherit) {
    return new Promise((resolve) => {
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(command, args, { cwd, env, windowsHide: true, stdio: 'inherit' });
      } catch (e) {
        resolve({ code: 127, stdout: '', stderr: String(e) });
        return;
      }
      child.on('error', (e) => resolve({ code: 127, stdout: '', stderr: String(e) }));
      child.on('close', (code) => resolve({ code: code ?? 1, stdout: '', stderr: '' }));
      child.stdin?.end();
    });
  }

  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    const out = splitter((line, stream) => opts.onLine?.(line, stream), 'out');
    const err = splitter((line, stream) => opts.onLine?.(line, stream), 'err');

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) {
      const result = { code: 127, stdout: '', stderr: String(e) };
      resolve(result);
      return;
    }

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
      out.push(chunk);
    });
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
      err.push(chunk);
    });
    child.on('error', (e) => {
      const result = { code: 127, stdout, stderr: `${stderr}${String(e)}` };
      out.end();
      err.end();
      resolve(result);
    });
    child.on('close', (code) => {
      out.end();
      err.end();
      resolve({ code: code ?? 1, stdout, stderr });
    });

    if (opts.input !== undefined) {
      child.stdin?.end(opts.input);
    } else {
      child.stdin?.end();
    }
  });
}

export async function runGit(args: string[], opts: RunOptions = {}): Promise<RunResult> {
  return runCommand('git', args, {
    ...opts,
    env: {
      GIT_TERMINAL_PROMPT: '0',
      GIT_PAGER: 'cat',
      GIT_MERGE_AUTOEDIT: 'no',
      LC_ALL: 'C',
      ...opts.env,
    },
  });
}

export async function runFlow(args: string[], opts: RunOptions = {}): Promise<RunResult> {
  return runGit(['flow', ...args], opts);
}

export async function openRepo(cwd: string): Promise<Repo> {
  const top = await runGit(['rev-parse', '--show-toplevel'], { cwd });
  if (top.code !== 0) {
    throw new GitError('Not a Git repository.', top, 'git rev-parse --show-toplevel');
  }
  const root = top.stdout.trim();
  const branchResult = await runGit(['symbolic-ref', '--short', 'HEAD'], { cwd: root });
  const currentBranch = branchResult.code === 0 ? branchResult.stdout.trim() : 'HEAD';

  const remotesResult = await runGit(['remote'], { cwd: root });
  const remotes = remotesResult.stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);

  const configResult = await runGit(['config', '--local', '--get-regexp', '^gitflow\\.'], { cwd: root });
  const flow = parseFlowConfig(configResult.stdout, remotes[0] ?? 'origin');

  const versionResult = await runFlow(['version'], { cwd: root });
  const flowVersion = (versionResult.stdout + versionResult.stderr).trim();
  const variant = /next/i.test(flowVersion) ? 'next' : 'avh';
  const initialized = Boolean(flow);

  return { root, currentBranch, remotes, flow, flowVersion, variant, initialized };
}

function parseFlowConfig(output: string, defaultRemote: string): FlowConfig | null {
  const values = new Map<string, string>();
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const space = line.indexOf(' ');
    if (space < 0) continue;
    values.set(line.slice(0, space), line.slice(space + 1).trim());
  }
  if (values.size === 0) return null;

  const prefix = { ...DEFAULT_PREFIX };
  for (const type of FLOW_TYPES) {
    const value = values.get(`gitflow.prefix.${type}`);
    if (value !== undefined) prefix[type] = value;
  }
  return {
    master: values.get('gitflow.branch.master') ?? 'master',
    develop: values.get('gitflow.branch.develop') ?? 'develop',
    prefix,
    tagPrefix: values.get('gitflow.prefix.versiontag') ?? '',
    remote: values.get('gitflow.remote') ?? defaultRemote,
  };
}

export async function listBranches(repo: Repo): Promise<BranchInfo[]> {
  const localResult = await runGit(
    ['branch', '--format=%(refname:short)%00%(HEAD)%00%(upstream:short)%00%(upstream:track)'],
    { cwd: repo.root },
  );
  const remoteResult = await runGit(['for-each-ref', '--format=%(refname:short)', 'refs/remotes'], {
    cwd: repo.root,
  });

  const remoteNames = new Set<string>();
  for (const raw of remoteResult.stdout.split(/\r?\n/)) {
    const ref = raw.trim();
    if (!ref || ref.endsWith('/HEAD')) continue;
    const name = stripRemote(ref, repo.remotes);
    if (name) remoteNames.add(name);
  }

  const branches: BranchInfo[] = [];
  const seen = new Set<string>();

  for (const raw of localResult.stdout.split(/\r?\n/)) {
    if (!raw) continue;
    const [name, head, upstream, track] = raw.split('\0');
    if (!name) continue;
    const type = branchType(repo, name);
    if (type === null) continue;
    const counts = parseTrack(track ?? '');
    branches.push({
      name,
      type,
      local: true,
      remote: remoteNames.has(name),
      current: head === '*',
      upstream: upstream ?? '',
      ahead: counts.ahead,
      behind: counts.behind,
    });
    seen.add(name);
  }

  for (const name of remoteNames) {
    if (seen.has(name)) continue;
    const type = branchType(repo, name);
    if (type === null || type === 'root') continue;
    branches.push({
      name,
      type,
      local: false,
      remote: true,
      current: false,
      upstream: '',
      ahead: 0,
      behind: 0,
    });
  }

  const order = new Map<string, number>([['root', 0], ['feature', 1], ['bugfix', 2], ['release', 3], ['hotfix', 4], ['support', 5]]);
  branches.sort((a, b) => (order.get(a.type) ?? 9) - (order.get(b.type) ?? 9) || a.name.localeCompare(b.name));
  return branches;
}

function branchType(repo: Repo, name: string): FlowType | 'root' | null {
  if (!name.includes('/')) return 'root';
  if (!repo.flow) return null;
  for (const type of FLOW_TYPES) {
    const prefix = repo.flow.prefix[type];
    if (prefix && name.startsWith(prefix)) return type;
  }
  return null;
}

function branchName(repo: Repo, type: FlowType, name: string): string {
  const prefix = repo.flow?.prefix[type];
  return prefix && name.startsWith(prefix) ? name.slice(prefix.length) : name;
}

function fullBranchName(repo: Repo, type: FlowType, name: string): string {
  const prefix = repo.flow?.prefix[type];
  if (!prefix || name.startsWith(prefix)) return name;
  return `${prefix}${name}`;
}

function defaultRemote(repo: Repo): string {
  const configured = repo.flow?.remote;
  if (configured && repo.remotes.includes(configured)) return configured;
  if (repo.remotes.includes('origin')) return 'origin';
  return repo.remotes[0] ?? '';
}

function stripRemote(ref: string, remotes: string[]): string | null {
  const sorted = [...remotes].sort((a, b) => b.length - a.length);
  for (const remote of sorted) {
    if (ref.startsWith(`${remote}/`)) return ref.slice(remote.length + 1);
  }
  return null;
}

function parseTrack(track: string): { ahead: number; behind: number } {
  const ahead = /ahead (\d+)/.exec(track);
  const behind = /behind (\d+)/.exec(track);
  return { ahead: ahead ? Number(ahead[1]) : 0, behind: behind ? Number(behind[1]) : 0 };
}

export async function listTags(
  repo: Repo,
  opts: { remote?: boolean; onLine?: LineHandler; debug?: boolean } = {},
): Promise<TagInfo[]> {
  const localResult = await runGit(
    ['for-each-ref', 'refs/tags', '--sort=-creatordate', '--format=%(refname:short)%00%(creatordate:unix)%00%(subject)'],
    { cwd: repo.root, onLine: opts.onLine, debug: opts.debug },
  );
  const tags: TagInfo[] = [];
  for (const raw of localResult.stdout.split(/\r?\n/)) {
    if (!raw) continue;
    const [name, date, subject] = raw.split('\0');
    if (!name) continue;
    tags.push({ name, date: Number(date || 0) * 1000, subject: subject ?? '', local: true, remote: false });
  }

  if (!opts.remote || repo.remotes.length === 0) return tags;

  const remote = defaultRemote(repo);
  const names = new Set<string>();
  const result = await runGit(['ls-remote', '--tags', '--refs', remote], {
    cwd: repo.root,
    onLine: opts.onLine,
    debug: opts.debug,
  });
  if (result.code === 0) {
    for (const line of result.stdout.split(/\r?\n/)) {
      const idx = line.indexOf('refs/tags/');
      if (idx >= 0) names.add(line.slice(idx + 'refs/tags/'.length).trim());
    }
  }
  for (const tag of tags) tag.remote = names.has(tag.name);
  return tags;
}

export async function listBranchCommits(repo: Repo, name: string, base: string, limit = 8): Promise<string[]> {
  const result = await runGit(['log', '--oneline', '-n', String(limit), `${base}..${name}`], { cwd: repo.root });
  if (result.code !== 0) return [];
  return result.stdout.split(/\r?\n/).filter(Boolean);
}

export async function repoStatus(repo: Repo): Promise<{
  repo: Repo;
  branches: BranchInfo[];
  tags: TagInfo[];
  packageVersion: string;
}> {
  return {
    repo,
    branches: await listBranches(repo),
    tags: await listTags(repo),
    packageVersion: readPackageVersion(repo.root),
  };
}

export function readPackageVersion(root: string): string {
  const file = path.join(root, 'package.json');
  if (!existsSync(file)) return '';
  try {
    const pkg = JSON.parse(readFileSync(file, 'utf8')) as { version?: unknown };
    return typeof pkg.version === 'string' ? pkg.version : '';
  } catch {
    return '';
  }
}

export async function validateBranchName(repo: Repo, name: string): Promise<string> {
  const clean = name.trim().replace(/\s+/g, '_');
  if (!clean) throw new Error('Branch name cannot be empty.');
  const result = await runGit(['check-ref-format', '--branch', clean], { cwd: repo.root });
  if (result.code !== 0) {
    throw new GitError(result.stderr.trim() || result.stdout.trim() || `Invalid branch name: ${clean}`, result);
  }
  return clean;
}

export async function isDirty(repo: Repo, onLine?: LineHandler): Promise<boolean> {
  const result = await runGit(['status', '--porcelain', '--untracked-files=no'], { cwd: repo.root, onLine });
  if (result.code !== 0) throw new GitError('Could not read Git status.', result);
  return Boolean(result.stdout.trim());
}

export async function ensureClean(repo: Repo, onLine?: LineHandler): Promise<void> {
  if (await isDirty(repo, onLine)) {
    throw new Error('Working tree is not clean. Commit or stash your changes first.');
  }
}

export async function stashPush(repo: Repo, opts: FlowOptions = {}): Promise<void> {
  const result = await runGit(['stash', 'push'], { cwd: repo.root, onLine: opts.onLine, debug: opts.debug });
  if (result.code !== 0) throw flowError('Could not stash changes.', result, ['stash', 'push']);
}

export async function stashPop(repo: Repo, opts: FlowOptions = {}): Promise<void> {
  const result = await runGit(['stash', 'pop'], { cwd: repo.root, onLine: opts.onLine, debug: opts.debug });
  if (result.code !== 0) throw flowError('Could not pop stash.', result, ['stash', 'pop']);
}

export type ConflictState = { kind: 'merge' | 'rebase'; files: string[] };

export async function conflictState(repo: Repo): Promise<ConflictState | null> {
  const gitPath = async (name: string): Promise<string> => {
    const result = await runGit(['rev-parse', '--git-path', name], { cwd: repo.root });
    return path.resolve(repo.root, result.stdout.trim());
  };
  const kind = existsSync(await gitPath('MERGE_HEAD'))
    ? 'merge'
    : existsSync(await gitPath('rebase-merge')) || existsSync(await gitPath('rebase-apply'))
      ? 'rebase'
      : null;
  if (!kind) return null;
  const files = await runGit(['diff', '--name-only', '--diff-filter=U'], { cwd: repo.root });
  return { kind, files: files.stdout.split(/\r?\n/).filter(Boolean) };
}

export async function continueConflict(repo: Repo, kind: ConflictState['kind'], opts: FlowOptions = {}): Promise<void> {
  const unmerged = await runGit(['diff', '--name-only', '--diff-filter=U'], { cwd: repo.root });
  if (unmerged.code !== 0) throw flowError('Could not read conflict state.', unmerged, ['diff', '--name-only', '--diff-filter=U']);
  const files = unmerged.stdout.split(/\r?\n/).filter(Boolean);
  const unresolved: string[] = [];
  for (const file of files) {
    const full = path.join(repo.root, file);
    if (!existsSync(full)) continue;
    const text = readFileSync(full, 'utf8');
    // shortcut: standard conflict markers only; exotic merge drivers may need manual staging.
    if (/^<{7}( |$)/m.test(text) && /^>{7}( |$)/m.test(text)) unresolved.push(file);
  }
  if (unresolved.length) {
    throw new Error(`Unresolved conflicts: ${unresolved.join(', ')}. Resolve them in your editor first.`);
  }
  if (files.length) {
    const add = await runGit(['add', '--', ...files], { cwd: repo.root, onLine: opts.onLine, debug: opts.debug });
    if (add.code !== 0) throw flowError('Could not stage resolved files.', add, ['add', '--', ...files]);
  }
  const args = kind === 'merge' ? ['commit', '--no-edit'] : ['rebase', '--continue'];
  const result = await runGit(args, { cwd: repo.root, onLine: opts.onLine, debug: opts.debug, env: { GIT_EDITOR: 'true' } });
  if (result.code !== 0) throw flowError(`Could not continue the ${kind}.`, result, args);
}

export async function abortConflict(repo: Repo, kind: ConflictState['kind'], opts: FlowOptions = {}): Promise<void> {
  const args = kind === 'merge' ? ['merge', '--abort'] : ['rebase', '--abort'];
  const result = await runGit(args, { cwd: repo.root, onLine: opts.onLine, debug: opts.debug });
  if (result.code !== 0) throw flowError(`Could not abort the ${kind}.`, result, args);
}

export type FlowOptions = {
  base?: string;
  title?: string;
  message?: string;
  tagName?: string;
  force?: boolean;
  remoteDelete?: boolean;
  keep?: boolean;
  keepRemote?: boolean;
  keepLocal?: boolean;
  noFf?: boolean;
  squash?: boolean;
  fetch?: boolean;
  push?: boolean;
  pushProduction?: boolean;
  pushDevelop?: boolean;
  pushTag?: boolean;
  noTag?: boolean;
  noBackMerge?: boolean;
  ffMaster?: boolean;
  noDevelopMerge?: boolean;
  interactive?: boolean;
  preserveMerges?: boolean;
  rebase?: boolean;
  noBump?: boolean;
  debug?: boolean;
  inherit?: boolean;
  onLine?: LineHandler;
};

export async function initFlow(repo: Repo, opts: FlowOptions & { defaults?: boolean } = {}): Promise<void> {
  const args = ['init', opts.defaults ? '-d' : '-f'];
  const result = await runFlow(args, {
    cwd: repo.root,
    onLine: opts.onLine,
    debug: opts.debug,
    inherit: opts.inherit,
  });
  if (result.code !== 0) throw flowError('Git Flow initialization failed.', result, args);
}

export async function setFlowConfig(repo: Repo, key: string, value: string, opts: FlowOptions = {}): Promise<void> {
  const result = await runGit(['config', '--local', key, value], { cwd: repo.root, onLine: opts.onLine, debug: opts.debug });
  if (result.code !== 0) throw flowError(`Could not set ${key}.`, result, ['config', '--local', key, value]);
}

export async function startFlow(repo: Repo, type: FlowType, rawName: string, opts: FlowOptions = {}): Promise<void> {
  const name = branchName(repo, type, await validateBranchName(repo, rawName));
  const args = [type, 'start', name];
  if (opts.base) args.push(opts.base);
  if (type === 'support' && !opts.base) throw new Error('Support branches require a base tag or branch.');
  const result = await runFlow(args, { cwd: repo.root, onLine: opts.onLine, debug: opts.debug });
  if (result.code !== 0) throw flowError(`Could not start ${type} ${name}.`, result, args);

  if (type === 'release' || type === 'hotfix') {
    if (!opts.noBump) await bumpVersion(repo, name, opts);
  }
}

export async function finishFlow(repo: Repo, type: FlowType, rawName: string, opts: FlowOptions = {}): Promise<void> {
  if (type === 'support') throw new Error('Support branches are not finished; delete them when done.');
  const name = branchName(repo, type, rawName);
  await ensureClean(repo, opts.onLine);

  if (type === 'release' || type === 'hotfix') {
    await updateChangelog(repo, name, opts);
  }

  const flags: string[] = [];
  if (opts.fetch) flags.push('-F');
  if (opts.keep) flags.push('-k');
  if (opts.keepRemote) flags.push('--keepremote');
  if (opts.keepLocal) flags.push('--keeplocal');
  if (opts.force) flags.push('-D');
  if (opts.squash) flags.push('-S');

  if (type === 'feature' || type === 'bugfix') {
    if (opts.rebase) flags.push('-r');
    if (opts.preserveMerges) flags.push('-p');
    if (opts.noFf) flags.push('--no-ff');
    if (type === 'feature' && opts.push) flags.push('--push');
  }
  if (type === 'release') {
    if (opts.push) flags.push('-p');
    if (opts.pushProduction) flags.push('--pushproduction');
    if (opts.pushDevelop) flags.push('--pushdevelop');
    if (opts.pushTag) flags.push('--pushtag');
    if (opts.noTag) flags.push('-n');
    if (opts.noBackMerge) flags.push('-b');
    if (opts.ffMaster) flags.push('--ff-master');
    if (opts.noDevelopMerge) flags.push('--nodevelopmerge');
  }
  if (type === 'hotfix') {
    if (opts.push) flags.push('-p');
    if (opts.noTag) flags.push('-n');
    if (opts.noBackMerge) flags.push('-b');
  }

  if (type === 'release' || type === 'hotfix') {
    const message = opts.message?.trim() || opts.title || `Finish ${type}: ${name}`;
    flags.push('-m', message);
    flags.push('-T', opts.tagName || name);
  }

  const args = [type, 'finish', ...flags, name];
  const result = await runFlow(args, { cwd: repo.root, onLine: opts.onLine, debug: opts.debug });
  if (result.code !== 0) throw flowError(`Could not finish ${type} ${name}.`, result, args);
}

export async function deleteFlow(repo: Repo, type: FlowType, name: string, opts: FlowOptions = {}): Promise<void> {
  const short = branchName(repo, type, name);
  if (type === 'support') {
    await ensureClean(repo, opts.onLine);
    const develop = repo.flow?.develop ?? 'develop';
    const full = fullBranchName(repo, type, name);
    const checkout = await runGit(['checkout', develop], { cwd: repo.root, onLine: opts.onLine, debug: opts.debug });
    if (checkout.code !== 0) throw flowError(`Could not check out ${develop}.`, checkout, ['checkout', develop]);
    const del = await runGit(['branch', opts.force ? '-D' : '-d', full], {
      cwd: repo.root,
      onLine: opts.onLine,
      debug: opts.debug,
    });
    if (del.code !== 0) throw flowError(`Could not delete ${full}.`, del, ['branch', '-d', full]);
    if (opts.remoteDelete) await deleteRemoteBranch(repo, full, opts);
    return;
  }

  const args = [type, 'delete'];
  if (opts.force) args.push('-f');
  if (opts.remoteDelete) args.push('-r');
  args.push(short);
  const result = await runFlow(args, { cwd: repo.root, onLine: opts.onLine, debug: opts.debug });
  if (result.code !== 0) throw flowError(`Could not delete ${type} ${short}.`, result, args);
}

async function deleteRemoteBranch(repo: Repo, name: string, opts: FlowOptions): Promise<void> {
  const remote = defaultRemote(repo);
  if (!remote) return;
  const result = await runGit(['push', remote, '--delete', name], {
    cwd: repo.root,
    onLine: opts.onLine,
    debug: opts.debug,
  });
  if (result.code !== 0) throw flowError(`Could not delete ${name} on ${remote}.`, result, ['push', remote, '--delete', name]);
}

export async function deleteRemoteFlow(repo: Repo, name: string, opts: FlowOptions = {}): Promise<void> {
  await deleteRemoteBranch(repo, name, opts);
}

export async function checkoutFlow(repo: Repo, type: FlowType, name: string, opts: FlowOptions = {}): Promise<void> {
  await ensureClean(repo, opts.onLine);
  const short = branchName(repo, type, name);
  const full = fullBranchName(repo, type, name);
  const args = type === 'support' ? ['checkout', full] : ['flow', type, 'checkout', short];
  const result = type === 'support'
    ? await runGit(args, { cwd: repo.root, onLine: opts.onLine, debug: opts.debug })
    : await runFlow(args.slice(1), { cwd: repo.root, onLine: opts.onLine, debug: opts.debug });
  if (result.code !== 0) throw flowError(`Could not check out ${name}.`, result, args);
}

export async function publishFlow(repo: Repo, type: FlowType, name: string, opts: FlowOptions = {}): Promise<void> {
  const remote = defaultRemote(repo);
  const short = branchName(repo, type, name);
  const full = fullBranchName(repo, type, name);
  const args = type === 'support' ? ['push', '-u', remote || 'origin', full] : ['flow', type, 'publish', short];
  const result = type === 'support'
    ? await runGit(args, { cwd: repo.root, onLine: opts.onLine, debug: opts.debug })
    : await runFlow(args.slice(1), { cwd: repo.root, onLine: opts.onLine, debug: opts.debug });
  if (result.code !== 0) throw flowError(`Could not publish ${name}.`, result, args);
}

export async function pushBranch(repo: Repo, name: string, opts: FlowOptions = {}): Promise<void> {
  const remote = defaultRemote(repo);
  if (!remote) throw new Error('No Git remote is configured.');
  const result = await runGit(['push', remote, name], { cwd: repo.root, onLine: opts.onLine, debug: opts.debug });
  if (result.code !== 0) throw flowError(`Could not push ${name}.`, result, ['push', remote, name]);
}

export async function trackFlow(repo: Repo, type: FlowType, name: string, opts: FlowOptions = {}): Promise<void> {
  const args = [type, 'track', branchName(repo, type, name)];
  const result = await runFlow(args, { cwd: repo.root, onLine: opts.onLine, debug: opts.debug });
  if (result.code !== 0) throw flowError(`Could not track ${name}.`, result, args);
}

export async function rebaseFlow(repo: Repo, type: FlowType, name: string, opts: FlowOptions = {}): Promise<void> {
  await ensureClean(repo, opts.onLine);
  const args = type === 'support' ? ['support', 'rebase'] : [type, 'rebase'];
  if (opts.interactive) args.push('-i');
  if (opts.preserveMerges) args.push('-p');
  args.push(branchName(repo, type, name));
  if (type !== 'support' && opts.base) args.push(opts.base);
  const result = await runFlow(args, {
    cwd: repo.root,
    onLine: opts.onLine,
    debug: opts.debug,
    inherit: opts.inherit,
  });
  if (result.code !== 0) throw flowError(`Could not rebase ${name}.`, result, args);
}

export async function checkoutBranch(repo: Repo, name: string, opts: FlowOptions = {}): Promise<void> {
  await ensureClean(repo, opts.onLine);
  const result = await runGit(['checkout', name], { cwd: repo.root, onLine: opts.onLine, debug: opts.debug });
  if (result.code !== 0) throw flowError(`Could not check out ${name}.`, result, ['checkout', name]);
}

export async function fetchAll(repo: Repo, opts: FlowOptions = {}): Promise<void> {
  const result = await runGit(['fetch', '--all', '--prune'], { cwd: repo.root, onLine: opts.onLine, debug: opts.debug });
  if (result.code !== 0) throw flowError('Fetch failed.', result, ['fetch', '--all', '--prune']);
}

export async function syncAll(repo: Repo, opts: FlowOptions = {}): Promise<void> {
  const remote = defaultRemote(repo);
  if (!remote) throw new Error('No Git remote is configured.');
  await fetchAll(repo, opts);

  const roots = (await listBranches(repo)).filter((b) => b.type === 'root' && b.local).map((b) => b.name);
  for (const branch of roots) {
    const exists = await runGit(['rev-parse', '--verify', '--quiet', `refs/remotes/${remote}/${branch}`], {
      cwd: repo.root,
    });
    if (exists.code !== 0) continue;

    if (repo.currentBranch === branch) {
      const merge = await runGit(['merge', '--ff-only', `${remote}/${branch}`], {
        cwd: repo.root,
        onLine: opts.onLine,
        debug: opts.debug,
      });
      if (merge.code !== 0) throw flowError(`Could not fast-forward ${branch}.`, merge, ['merge', '--ff-only', `${remote}/${branch}`]);
    } else {
      const ancestor = await runGit(['merge-base', '--is-ancestor', branch, `${remote}/${branch}`], { cwd: repo.root });
      if (ancestor.code === 0) {
        const move = await runGit(['branch', '-f', branch, `${remote}/${branch}`], {
          cwd: repo.root,
          onLine: opts.onLine,
          debug: opts.debug,
        });
        if (move.code !== 0) throw flowError(`Could not update ${branch}.`, move, ['branch', '-f', branch, `${remote}/${branch}`]);
      }
    }

    const push = await runGit(['push', remote, `${branch}:${branch}`], {
      cwd: repo.root,
      onLine: opts.onLine,
      debug: opts.debug,
    });
    if (push.code !== 0) throw flowError(`Could not push ${branch}.`, push, ['push', remote, `${branch}:${branch}`]);
  }
}

export async function updateBranch(repo: Repo, name: string, opts: FlowOptions = {}): Promise<void> {
  await ensureClean(repo, opts.onLine);
  const remote = defaultRemote(repo);
  if (!remote) throw new Error('No Git remote is configured.');
  await fetchAll(repo, opts);
  const target = `${remote}/${name}`;
  const exists = await runGit(['rev-parse', '--verify', '--quiet', `refs/remotes/${target}`], { cwd: repo.root });
  if (exists.code !== 0) throw new Error(`No remote branch ${target}.`);
  if (repo.currentBranch === name) {
    const merge = await runGit(['merge', '--ff-only', target], { cwd: repo.root, onLine: opts.onLine, debug: opts.debug });
    if (merge.code !== 0) throw flowError(`Could not fast-forward ${name}.`, merge, ['merge', '--ff-only', target]);
    return;
  }
  const ancestor = await runGit(['merge-base', '--is-ancestor', name, target], { cwd: repo.root });
  if (ancestor.code !== 0) throw new Error(`Cannot fast-forward ${name}: it has diverged from ${target}.`);
  const move = await runGit(['branch', '-f', name, target], { cwd: repo.root, onLine: opts.onLine, debug: opts.debug });
  if (move.code !== 0) throw flowError(`Could not update ${name}.`, move, ['branch', '-f', name, target]);
}

export async function createTag(repo: Repo, name: string, message: string, opts: FlowOptions = {}): Promise<void> {
  const check = await runGit(['check-ref-format', `refs/tags/${name}`], { cwd: repo.root });
  if (check.code !== 0) throw new GitError(`Invalid tag name: ${name}`, check);
  const result = await runGit(['tag', '-a', name, '-m', message || name], {
    cwd: repo.root,
    onLine: opts.onLine,
    debug: opts.debug,
  });
  if (result.code !== 0) throw flowError(`Could not create tag ${name}.`, result, ['tag', '-a', name]);
}

export async function pushTag(repo: Repo, name: string, opts: FlowOptions = {}): Promise<void> {
  const remote = defaultRemote(repo);
  if (!remote) throw new Error('No Git remote is configured.');
  const result = await runGit(['push', remote, `refs/tags/${name}`], {
    cwd: repo.root,
    onLine: opts.onLine,
    debug: opts.debug,
  });
  if (result.code !== 0) throw flowError(`Could not push tag ${name}.`, result, ['push', remote, `refs/tags/${name}`]);
}

export async function pushAllTags(repo: Repo, opts: FlowOptions = {}): Promise<void> {
  const remote = defaultRemote(repo);
  if (!remote) throw new Error('No Git remote is configured.');
  const result = await runGit(['push', remote, '--tags'], { cwd: repo.root, onLine: opts.onLine, debug: opts.debug });
  if (result.code !== 0) throw flowError('Could not push tags.', result, ['push', remote, '--tags']);
}

export async function deleteTag(repo: Repo, name: string, remote: boolean, opts: FlowOptions = {}): Promise<void> {
  const local = await runGit(['tag', '-d', name], { cwd: repo.root, onLine: opts.onLine, debug: opts.debug });
  if (local.code !== 0) throw flowError(`Could not delete tag ${name}.`, local, ['tag', '-d', name]);
  if (remote) await deleteRemoteTag(repo, name, opts);
}

export async function deleteRemoteTag(repo: Repo, name: string, opts: FlowOptions = {}): Promise<void> {
  const r = defaultRemote(repo);
  if (!r) throw new Error('No Git remote is configured.');
  const result = await runGit(['push', r, `:refs/tags/${name}`], {
    cwd: repo.root,
    onLine: opts.onLine,
    debug: opts.debug,
  });
  if (result.code !== 0) throw flowError(`Could not delete remote tag ${name}.`, result, ['push', r, `:refs/tags/${name}`]);
}

async function bumpVersion(repo: Repo, name: string, opts: FlowOptions): Promise<void> {
  if (!/^\d+(\.\d+)*$/.test(name)) return;
  const file = path.join(repo.root, 'package.json');
  if (!existsSync(file)) return;
  const text = readFileSync(file, 'utf8');
  let pkg: Record<string, unknown>;
  try {
    pkg = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return;
  }
  if (pkg.version === name) return;

  const indent = /^[\t ]+"/m.exec(text)?.[0].replace(/".*$/, '') ?? '  ';
  pkg.version = name;
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const output = JSON.stringify(pkg, null, indent) + (text.endsWith('\n') ? eol : '');
  writeFileSync(file, output.replace(/\n/g, eol));
  opts.onLine?.(`Bumped package.json to ${name}`, 'out');

  const add = await runGit(['add', 'package.json'], { cwd: repo.root, onLine: opts.onLine, debug: opts.debug });
  if (add.code !== 0) throw flowError('Could not stage package.json.', add, ['add', 'package.json']);
  const commit = await runGit(['commit', '-m', `Version bump to ${name}`], {
    cwd: repo.root,
    onLine: opts.onLine,
    debug: opts.debug,
  });
  if (commit.code !== 0) throw flowError('Could not commit package.json.', commit, ['commit']);
}

async function updateChangelog(repo: Repo, name: string, opts: FlowOptions): Promise<void> {
  const file = path.join(repo.root, 'CHANGELOG.md');
  if (!existsSync(file)) return;
  const text = readFileSync(file, 'utf8');
  const date = new Date();
  const yyyy = String(date.getFullYear());
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  let changed = false;
  const eol = text.includes('\r\n') ? '\r' : '';
  const lines = text.split('\n').flatMap((line) => {
    if (!/\[unreleased\]/i.test(line)) return [line];
    changed = true;
    const renamed = line
      .replace(/\[unreleased\]/i, `[${name}]`)
      .replace(/\byyyy\b/gi, yyyy)
      .replace(/\bmm\b/gi, mm)
      .replace(/\bdd\b/gi, dd);
    // shortcut: heading-style changelogs only; link-reference definitions get no fresh [Unreleased] link.
    if (!/^\s*#/.test(line)) return [renamed];
    return [`${line.slice(0, line.indexOf('['))}[Unreleased]${eol}`, eol, renamed];
  });
  if (!changed) return;
  writeFileSync(file, lines.join('\n'));
  opts.onLine?.('Updated CHANGELOG.md', 'out');
  const add = await runGit(['add', 'CHANGELOG.md'], { cwd: repo.root, onLine: opts.onLine, debug: opts.debug });
  if (add.code !== 0) throw flowError('Could not stage CHANGELOG.md.', add, ['add', 'CHANGELOG.md']);
  const commit = await runGit(['commit', '-m', 'Update Changelog'], {
    cwd: repo.root,
    onLine: opts.onLine,
    debug: opts.debug,
  });
  if (commit.code !== 0) throw flowError('Could not commit CHANGELOG.md.', commit, ['commit']);
}

export function scanRepos(root: string): string[] {
  const found: string[] = [];
  if (isRepo(root)) found.push(root);
  const skip = new Set(['node_modules', '.git', '.zed', 'dist', 'build', 'target', 'vendor']);
  for (const depth of [1, 2]) {
    for (const dir of walk(root, depth, skip)) {
      if (isRepo(dir)) found.push(dir);
    }
  }
  return [...new Set(found)];
}

function* walk(root: string, depth: number, skip: Set<string>): Generator<string> {
  if (depth <= 0) return;
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || skip.has(entry.name)) continue;
    const full = path.join(root, entry.name);
    yield full;
    yield* walk(full, depth - 1, skip);
  }
}

function isRepo(dir: string): boolean {
  try {
    const dotGit = path.join(dir, '.git');
    return existsSync(dotGit);
  } catch {
    return false;
  }
}

export function flowError(message: string, result: RunResult, args: string[]): GitError {
  const detail = (result.stderr || result.stdout).trim();
  return new GitError(detail ? `${message}\n${detail}` : message, result, `git flow ${args.join(' ')}`);
}

export function shellish(value: string): string {
  return /[\s"]/g.test(value) ? JSON.stringify(value) : value;
}

function splitter(onLine: LineHandler | undefined, stream: 'out' | 'err') {
  let buffer = '';
  return {
    push(chunk: string) {
      buffer += chunk;
      const parts = buffer.split(/\r\n|\r|\n/);
      buffer = parts.pop() ?? '';
      for (const line of parts) {
        if (line) onLine?.(line, stream);
      }
    },
    end() {
      if (buffer) onLine?.(buffer, stream);
      buffer = '';
    },
  };
}
