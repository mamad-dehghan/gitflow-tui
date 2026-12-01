import { accessSync, constants, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { applyEdits, modify, parse, type ParseError } from 'jsonc-parser';
import { openRepo, runCommand, runFlow } from './core.ts';

export type InstallOptions = {
  dryRun?: boolean;
  project?: boolean;
  zedDir?: string;
  key?: string;
  cliPath: string;
};

const TASK_LABEL = 'Git Flow';

export function zedConfigDir(explicit?: string): string {
  if (explicit) return path.resolve(explicit);
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'), 'Zed');
  }
  return path.join(process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), '.config'), 'zed');
}

export async function installZed(options: InstallOptions): Promise<string> {
  const dryRun = Boolean(options.dryRun);
  const binding = options.key || 'shift-alt-d';
  const command = resolveTaskCommand(options.cliPath);
  const task = {
    label: TASK_LABEL,
    command: command.command,
    ...(command.args.length ? { args: command.args } : {}),
    reveal: 'always',
    hide: 'on_success',
    use_new_terminal: true,
  };

  if (options.project) {
    const dir = path.join(process.cwd(), '.zed');
    const file = path.join(dir, 'tasks.json');
    const updates = editTaskFile(file, task, dryRun, true);
    return renderInstallResult(
      updates,
      dryRun,
      `Project task written. Add this to your global Zed keymap.json:\n\n${JSON.stringify(keymapBlock(binding), null, 2)}\n\nIf tasks are disabled in Zed settings, set "tasks": { "enabled": true }.`,
    );
  }

  const dir = zedConfigDir(options.zedDir);
  if (!dryRun) mkdirSync(dir, { recursive: true });
  const tasksFile = path.join(dir, 'tasks.json');
  const keymapFile = path.join(dir, 'keymap.json');
  const settingsFile = path.join(dir, 'settings.json');

  const updates: string[] = [];
  updates.push(...editTaskFile(tasksFile, task, dryRun, false));
  updates.push(...editKeymapFile(keymapFile, binding, dryRun));
  updates.push(...editSettingsFile(settingsFile, dryRun));

  return renderInstallResult(
    updates,
    dryRun,
    `Press ${binding} in Zed, or run "task: spawn" and choose "${TASK_LABEL}".`,
  );
}

function resolveTaskCommand(cliPath: string): { command: string; args: string[] } {
  const found = findOnPath(process.platform === 'win32'
  ? ['gitflow-tui.cmd', 'gitflow-tui.exe', 'gitflow-tui.bat', 'gitflow-tui']
  : ['gitflow-tui']);
  if (found) return { command: 'gitflow-tui', args: [] };
  return { command: process.execPath, args: [path.resolve(cliPath)] };
}

function findOnPath(names: string[]): string | null {
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const file = path.join(dir, name);
      try {
        accessSync(file, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
        return file;
      } catch {
        // keep looking
      }
    }
  }
  return null;
}

function keymapBlock(binding: string) {
  return {
    context: 'Workspace',
    bindings: {
      [binding]: ['task::Spawn', { task_name: TASK_LABEL, reveal_target: 'center' }],
    },
  };
}

function editTaskFile(file: string, task: Record<string, unknown>, dryRun: boolean, createDir: boolean): string[] {
  if (createDir) mkdirSync(path.dirname(file), { recursive: true });
  const text = readText(file, '[]\n');
  const parsed = parseJsonc(text);
  if (!Array.isArray(parsed)) return [`skip ${file}: expected a JSON array`];

  const index = parsed.findIndex((item) => item && item.label === TASK_LABEL);
  if (index >= 0) {
    const current = parsed[index];
    if (JSON.stringify(current) === JSON.stringify(task)) return [];
    if (dryRun) return [`would update ${file}`];
    return [writeWithBackup(file, applyJsoncEdit(text, [index], task))];
  }

  if (dryRun) return [`would update ${file}`];
  return [writeWithBackup(file, applyJsoncEdit(text, [parsed.length], task))];
}

function editKeymapFile(file: string, binding: string, dryRun: boolean): string[] {
  const text = readText(file, '[]\n');
  const parsed = parseJsonc(text);
  if (!Array.isArray(parsed)) return [`skip ${file}: expected a JSON array`];

  const exists = parsed.some((block) => {
    const bindings = block?.bindings;
    return bindings && typeof bindings === 'object' && Object.prototype.hasOwnProperty.call(bindings, binding);
  });
  if (exists) return [`skip ${file}: ${binding} is already bound`];

  if (dryRun) return [`would update ${file}`];
  return [writeWithBackup(file, applyJsoncEdit(text, [parsed.length], keymapBlock(binding)))];
}

function editSettingsFile(file: string, dryRun: boolean): string[] {
  if (!existsSync(file)) return [];
  const text = readText(file, '{}');
  const parsed = parseJsonc(text);
  if (!parsed || typeof parsed !== 'object') return [`skip ${file}: expected a JSON object`];
  const settings = parsed as { tasks?: { enabled?: boolean } };
  if (settings.tasks && settings.tasks.enabled === true) return [];
  if (settings.tasks && settings.tasks.enabled !== false) return [];

  if (dryRun) return [`would set tasks.enabled = true in ${file}`];
  return [writeWithBackup(file, applyJsoncEdit(text, ['tasks', 'enabled'], true))];
}

function applyJsoncEdit(text: string, keys: (string | number)[], value: unknown): string {
  const edits = modify(text, keys, value, {
    formattingOptions: { insertSpaces: true, tabSize: 2, eol: '\n' },
  });
  return applyEdits(text, edits);
}

function parseJsonc(text: string): unknown {
  const errors: ParseError[] = [];
  const value = parse(text, errors, { allowTrailingComma: true, disallowComments: false });
  if (errors.length && value === undefined) throw new Error('Invalid JSONC.');
  return value;
}

function readText(file: string, fallback: string): string {
  return existsSync(file) ? readFileSync(file, 'utf8') : fallback;
}

function writeWithBackup(file: string, text: string): string {
  if (existsSync(file)) {
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
    copyFileSync(file, `${file}.bak-${stamp}`);
  }
  writeFileSync(file, text);
  return `updated ${file}`;
}

function renderInstallResult(updates: string[], dryRun: boolean, hint: string): string {
  const lines = updates.length ? updates : ['nothing to change'];
  return `${dryRun ? 'Dry run' : 'Zed integration'}\n${lines.map((line) => `  ${line}`).join('\n')}\n\n${hint}`;
}

export async function runDoctor(options: { cwd: string; zedDir?: string }): Promise<boolean> {
  const checks: [string, boolean, string][] = [];
  checks.push(['node', true, process.version]);
  checks.push(['git', true, await versionOf(['--version'])]);
  checks.push(['git flow', true, await versionOf(['flow', 'version'])]);

  let repoRoot = '';
  try {
    const repo = await openRepo(options.cwd);
    repoRoot = repo.root;
    checks.push(['repository', true, repo.root]);
    checks.push(['git-flow init', repo.initialized, repo.initialized ? `${repo.flowVersion}` : 'run: gitflow-tui init']);
  } catch (error) {
    checks.push(['repository', false, error instanceof Error ? error.message : String(error)]);
  }

  const dir = zedConfigDir(options.zedDir);
  checks.push(['zed config dir', existsSync(dir), dir]);

  const tasks = readJsoncFile(path.join(dir, 'tasks.json'));
  const task = Array.isArray(tasks) ? tasks.find((item) => item && item.label === TASK_LABEL) : undefined;
  checks.push(['zed task', Boolean(task), task ? 'Git Flow' : 'run: gitflow-tui install-zed']);

  const keymapText = existsSync(path.join(dir, 'keymap.json')) ? readFileSync(path.join(dir, 'keymap.json'), 'utf8') : '';
  const hasBinding = /"shift-alt-d"\s*:/.test(keymapText);
  checks.push(['zed keybinding', hasBinding, hasBinding ? 'shift-alt-d' : 'run: gitflow-tui install-zed']);

  const settings = readJsoncFile(path.join(dir, 'settings.json'));
  const tasksEnabled = !settings || !settings.tasks || settings.tasks.enabled !== false;
  checks.push(['zed tasks enabled', tasksEnabled, tasksEnabled ? 'yes' : 'set "tasks": { "enabled": true }']);

  for (const [name, ok, detail] of checks) {
    process.stdout.write(`${ok ? 'ok  ' : 'FAIL'} ${name.padEnd(18)} ${detail}\n`);
  }
  if (repoRoot) process.stdout.write(`\nRepo: ${repoRoot}\n`);
  return checks.every(([, ok]) => ok);
}

async function versionOf(args: string[]): Promise<string> {
  const result = args[0] === '--version' ? await runCommand('git', args) : await runFlow(args.slice(1));
  return (result.stdout || result.stderr).trim().split(/\r?\n/)[0] || 'not found';
}

function readJsoncFile(file: string): any {
  if (!existsSync(file)) return undefined;
  try {
    return parseJsonc(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}
