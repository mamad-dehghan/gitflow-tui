import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function tempDir(prefix = 'gitflow-tui-'): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

export function repo(): string {
  const dir = tempDir();
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'init');
  return dir;
}

export function flowRepo(): string {
  const dir = repo();
  execFileSync('git', ['flow', 'init', '-d'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

export function write(cwd: string, file: string, content: string): void {
  writeFileSync(path.join(cwd, file), content);
}

export function commitAll(cwd: string, message: string): void {
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '-m', message);
}

export function remote(cwd: string): string {
  const dir = path.join(tempDir('gitflow-tui-remote-'), 'origin.git');
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '--bare', '-q');
  git(cwd, 'remote', 'add', 'origin', dir);
  git(cwd, 'push', '-q', '-u', 'origin', 'master');
  git(cwd, 'push', '-q', '-u', 'origin', 'develop');
  return dir;
}
