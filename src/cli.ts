#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import {
  FLOW_TYPES,
  checkoutBranch,
  checkoutFlow,
  createTag,
  deleteFlow,
  deleteRemoteTag,
  deleteTag,
  fetchAll,
  finishFlow,
  flowError,
  initFlow,
  listTags,
  openRepo,
  publishFlow,
  pushAllTags,
  pushTag,
  rebaseFlow,
  repoStatus,
  runFlow,
  startFlow,
  syncAll,
  trackFlow,
  type FlowType,
  type Repo,
} from './core.ts';
import { runTui } from './tui.ts';
import { installZed, runDoctor } from './zed.ts';

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version as string;

type Options = {
  positionals: string[];
  repo?: string;
  debug: boolean;
  json: boolean;
  color: boolean;
  yes: boolean;
  noBump: boolean;
  force: boolean;
  remote: boolean;
  remoteOnly: boolean;
  keep: boolean;
  keepRemote: boolean;
  keepLocal: boolean;
  noFf: boolean;
  squash: boolean;
  fetch: boolean;
  push: boolean;
  pushProduction: boolean;
  pushDevelop: boolean;
  pushTag: boolean;
  noTag: boolean;
  noBackMerge: boolean;
  ffMaster: boolean;
  noDevelopMerge: boolean;
  interactive: boolean;
  preserve: boolean;
  rebaseFinish: boolean;
  defaults: boolean;
  dryRun: boolean;
  project: boolean;
  all: boolean;
  base?: string;
  message?: string;
  tag?: string;
  zedDir?: string;
  key?: string;
  help: boolean;
  version: boolean;
};

const USAGE = `gitflow-tui - Git Flow TUI

Usage:
  gitflow-tui                              Open the Git Flow TUI
  gitflow-tui status [--json]
  gitflow-tui init                         Initialize with default branch names
  gitflow-tui <type> list
  gitflow-tui <type> start <name> [--base <ref>] [--no-bump]
  gitflow-tui <type> finish <name> [options]
  gitflow-tui <type> checkout <name>
  gitflow-tui <type> delete <name> [--force] [--remote]
  gitflow-tui <type> rebase <name> [--base <ref>] [--interactive] [--preserve]
  gitflow-tui <type> publish <name>
  gitflow-tui <type> track <name>
  gitflow-tui sync | fetch
  gitflow-tui tags list [--json] | push [<name>|--all] | create <name> -m <message>
  gitflow-tui tags delete <name> [--remote|--remote-only]
  gitflow-tui doctor
  gitflow-tui install-zed [--dry-run] [--project] [--key <binding>] [--zed-dir <dir>]

Types: ${FLOW_TYPES.join(', ')}
Options:
  -C, --repo <path>    Repository path (default: cwd)
  --debug              Show git commands
  --no-color           Disable colors
  -y, --yes            Do not prompt
  -h, --help           Show this help
  -v, --version        Show version
`;

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(USAGE);
    return;
  }
  if (opts.version) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }

  const cwd = opts.repo ? path.resolve(opts.repo) : process.cwd();
  const command = opts.positionals[0];

  if (!command) {
    if (process.stdin.isTTY && process.stdout.isTTY) {
      await runTui({ cwd, debug: opts.debug, color: opts.color });
    } else {
      await printStatus(cwd, opts, false);
    }
    return;
  }

  if (command === 'help') {
    process.stdout.write(USAGE);
    return;
  }
  if (command === 'version') {
    process.stdout.write(`${VERSION}\n`);
    return;
  }

  if (command === 'install-zed') {
    const result = await installZed({
      dryRun: opts.dryRun,
      project: opts.project,
      zedDir: opts.zedDir,
      key: opts.key,
      cliPath: fileURLToPath(import.meta.url),
    });
    process.stdout.write(result + '\n');
    return;
  }

  if (command === 'doctor') {
    const ok = await runDoctor({ cwd, zedDir: opts.zedDir });
    process.exitCode = ok ? 0 : 1;
    return;
  }

  if (command === 'status') {
    await printStatus(cwd, opts, opts.json);
    return;
  }

  const repo = await openRepo(cwd);
  const onLine = (line: string, stream: 'out' | 'err') =>
    process[stream === 'err' ? 'stderr' : 'stdout'].write(`${line}\n`);
  const common = { onLine, debug: opts.debug };

  if (command === 'fetch') {
    await fetchAll(repo, common);
    return;
  }
  if (command === 'sync') {
    await syncAll(repo, common);
    return;
  }
  if (command === 'init') {
    if (repo.initialized) {
      process.stdout.write('Git Flow is already initialized.\n');
      return;
    }
    await initFlow(repo, { defaults: true, ...common });
    process.stdout.write('Git Flow initialized.\n');
    return;
  }

  if (command === 'tags') {
    await runTags(repo, opts, common);
    return;
  }

  if (command === 'branch') {
    const name = requireArg(opts, 1, 'branch name');
    await checkoutBranch(repo, name, common);
    return;
  }

  if (!isFlowType(command)) {
    throw new Error(`Unknown command: ${command}\n\n${USAGE}`);
  }

  const action = opts.positionals[1] ?? 'list';
  if (action === 'list') {
    const result = await runFlow([command, 'list'], { cwd: repo.root, ...common });
    if (result.code !== 0) throw flowError(`Could not list ${command} branches.`, result, [command, 'list']);
    process.stdout.write(result.stdout || result.stderr);
    return;
  }

  const name = requireArg(opts, 2, `${action} branch name`);
  const options = {
    ...common,
    base: opts.base ?? opts.positionals[3],
    message: opts.message,
    tagName: opts.tag,
    force: opts.force,
    remoteDelete: opts.remote,
    keep: opts.keep,
    keepRemote: opts.keepRemote,
    keepLocal: opts.keepLocal,
    noFf: opts.noFf,
    squash: opts.squash,
    fetch: opts.fetch,
    push: opts.push,
    pushProduction: opts.pushProduction,
    pushDevelop: opts.pushDevelop,
    pushTag: opts.pushTag,
    noTag: opts.noTag,
    noBackMerge: opts.noBackMerge,
    ffMaster: opts.ffMaster,
    noDevelopMerge: opts.noDevelopMerge,
    interactive: opts.interactive,
    preserveMerges: opts.preserve,
    rebase: opts.rebaseFinish,
    noBump: opts.noBump,
  };

  switch (action) {
    case 'start':
      await startFlow(repo, command, name, options);
      break;
    case 'finish':
      await finishFlow(repo, command, name, options);
      break;
    case 'checkout':
      await checkoutFlow(repo, command, name, options);
      break;
    case 'delete':
      await deleteFlow(repo, command, name, options);
      break;
    case 'rebase':
      await rebaseFlow(repo, command, name, options);
      break;
    case 'publish':
      await publishFlow(repo, command, name, options);
      break;
    case 'track':
      await trackFlow(repo, command, name, options);
      break;
    default:
      throw new Error(`Unknown action: ${action}`);
  }
}

async function runTags(repo: Repo, opts: Options, common: { onLine: (line: string, stream: 'out' | 'err') => void; debug: boolean }): Promise<void> {
  const action = opts.positionals[1] ?? 'list';
  if (action === 'list') {
    const tags = await listTags(repo, { remote: true, ...common });
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(tags, null, 2)}\n`);
      return;
    }
    for (const tag of tags) {
      const where = [tag.local ? 'local' : '', tag.remote ? 'remote' : ''].filter(Boolean).join('+');
      const date = tag.date ? new Date(tag.date).toISOString().slice(0, 10) : '';
      process.stdout.write(`${tag.name.padEnd(28)} ${date.padEnd(10)} ${where}\n`);
    }
    return;
  }
  if (action === 'push') {
    if (opts.all) {
      await pushAllTags(repo, common);
    } else {
      await pushTag(repo, requireArg(opts, 2, 'tag name'), common);
    }
    return;
  }
  if (action === 'create') {
    const name = requireArg(opts, 2, 'tag name');
    await createTag(repo, name, opts.message ?? name, common);
    return;
  }
  if (action === 'delete') {
    const name = requireArg(opts, 2, 'tag name');
    if (opts.remoteOnly) {
      await deleteRemoteTag(repo, name, common);
    } else {
      await deleteTag(repo, name, opts.remote, common);
    }
    return;
  }
  throw new Error(`Unknown tags action: ${action}`);
}

async function printStatus(cwd: string, opts: Options, json: boolean): Promise<void> {
  const status = await repoStatus(await openRepo(cwd));
  if (json) {
    const { repo, branches, tags, packageVersion } = status;
    process.stdout.write(`${JSON.stringify({
      repo: repo.root,
      currentBranch: repo.currentBranch,
      initialized: repo.initialized,
      flowVersion: repo.flowVersion,
      variant: repo.variant,
      master: repo.flow?.master ?? '',
      develop: repo.flow?.develop ?? '',
      prefix: repo.flow?.prefix ?? null,
      remotes: repo.remotes,
      packageVersion,
      branches,
      tags,
    }, null, 2)}\n`);
    return;
  }

  const { repo, branches, tags, packageVersion } = status;
  process.stdout.write(`repo: ${repo.root}\n`);
  process.stdout.write(`branch: ${repo.currentBranch}\n`);
  process.stdout.write(`git-flow: ${repo.initialized ? `initialized (${repo.flowVersion})` : 'not initialized'}\n`);
  if (repo.flow) {
    process.stdout.write(`master: ${repo.flow.master}\n`);
    process.stdout.write(`develop: ${repo.flow.develop}\n`);
  }
  if (packageVersion) process.stdout.write(`version: ${packageVersion}\n`);
  for (const type of ['root', ...FLOW_TYPES] as const) {
    const list = branches.filter((b) => b.type === type);
    if (list.length === 0) continue;
    process.stdout.write(`\n${type.toUpperCase()}\n`);
    for (const branch of list) {
      const marks = [
        branch.current ? '*' : ' ',
        branch.local ? 'local' : '',
        branch.remote ? 'remote' : '',
        branch.upstream ? `upstream ${branch.upstream}` : '',
        branch.ahead ? `ahead ${branch.ahead}` : '',
        branch.behind ? `behind ${branch.behind}` : '',
      ].filter(Boolean).join('  ');
      process.stdout.write(`  ${branch.name.padEnd(36)} ${marks}\n`);
    }
  }
  if (tags.length) {
    process.stdout.write(`\nTAGS (${tags.length})\n`);
    for (const tag of tags.slice(0, 20)) {
      process.stdout.write(`  ${tag.name}\n`);
    }
  }
}

function isFlowType(value: string): value is FlowType {
  return (FLOW_TYPES as string[]).includes(value);
}

function requireArg(opts: Options, index: number, label: string): string {
  const value = opts.positionals[index];
  if (!value) throw new Error(`Missing ${label}.`);
  return value;
}

function parseArgs(argv: string[]): Options {
  const opts: Options = {
    positionals: [],
    debug: false,
    json: false,
    color: true,
    yes: false,
    noBump: false,
    force: false,
    remote: false,
    remoteOnly: false,
    keep: false,
    keepRemote: false,
    keepLocal: false,
    noFf: false,
    squash: false,
    fetch: false,
    push: false,
    pushProduction: false,
    pushDevelop: false,
    pushTag: false,
    noTag: false,
    noBackMerge: false,
    ffMaster: false,
    noDevelopMerge: false,
    interactive: false,
    preserve: false,
    rebaseFinish: false,
    defaults: false,
    dryRun: false,
    project: false,
    all: false,
    help: false,
    version: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const [flag, inline] = arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined];
    const take = (): string => {
      if (inline !== undefined) return inline;
      const next = argv[++i];
      if (next === undefined) throw new Error(`Missing value for ${flag}`);
      return next;
    };

    switch (flag) {
      case '-C':
      case '--repo': opts.repo = take(); break;
      case '--debug': opts.debug = true; break;
      case '--json': opts.json = true; break;
      case '--no-color': opts.color = false; break;
      case '-y':
      case '--yes': opts.yes = true; break;
      case '--no-bump': opts.noBump = true; break;
      case '-f':
      case '--force': opts.force = true; break;
      case '-r':
      case '--remote': opts.remote = true; break;
      case '--remote-only': opts.remoteOnly = true; break;
      case '-k':
      case '--keep': opts.keep = true; break;
      case '--keep-remote': opts.keepRemote = true; break;
      case '--keep-local': opts.keepLocal = true; break;
      case '--no-ff': opts.noFf = true; break;
      case '-S':
      case '--squash': opts.squash = true; break;
      case '-F':
      case '--fetch': opts.fetch = true; break;
      case '-p':
      case '--push': opts.push = true; break;
      case '--push-production': opts.pushProduction = true; break;
      case '--push-develop': opts.pushDevelop = true; break;
      case '--push-tag': opts.pushTag = true; break;
      case '--no-tag': opts.noTag = true; break;
      case '--no-back-merge': opts.noBackMerge = true; break;
      case '--ff-master': opts.ffMaster = true; break;
      case '--no-develop-merge': opts.noDevelopMerge = true; break;
      case '-i':
      case '--interactive': opts.interactive = true; break;
      case '--preserve': opts.preserve = true; break;
      case '--rebase': opts.rebaseFinish = true; break;
      case '-d':
      case '--defaults': opts.defaults = true; break;
      case '--dry-run': opts.dryRun = true; break;
      case '--project': opts.project = true; break;
      case '--all': opts.all = true; break;
      case '--base': opts.base = take(); break;
      case '-m':
      case '--message': opts.message = take(); break;
      case '-T':
      case '--tag': opts.tag = take(); break;
      case '--zed-dir': opts.zedDir = take(); break;
      case '--key': opts.key = take(); break;
      case '-h':
      case '--help': opts.help = true; break;
      case '-v':
      case '--version': opts.version = true; break;
      default:
        if (arg.startsWith('-')) throw new Error(`Unknown option: ${arg}`);
        opts.positionals.push(arg);
    }
  }
  return opts;
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
