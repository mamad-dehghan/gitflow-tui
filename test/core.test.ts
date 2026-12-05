import assert from 'node:assert/strict';
import { readFileSync, readdirSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  abortConflict,
  conflictState,
  continueConflict,
  createTag,
  deleteFlow,
  deleteRemoteTag,
  deleteTag,
  finishFlow,
  isDirty,
  listBranchCommits,
  listBranches,
  listTags,
  openRepo,
  publishFlow,
  pushBranch,
  pushTag,
  scanRepos,
  setFlowConfig,
  startFlow,
  stashPop,
  stashPush,
  trackFlow,
  updateBranch,
} from '../src/core.ts';
import { installZed } from '../src/zed.ts';
import { composeFrame, scrollWindow } from '../src/tui.ts';
import { commitAll, flowRepo, git, remote, repo, tempDir, write } from './helpers.ts';

test('openRepo rejects a directory that is not a Git repository', async () => {
  await assert.rejects(() => openRepo(tempDir()), /Not a Git repository/);
});

test('init creates master/develop and feature start/finish works', async () => {
  const dir = flowRepo();
  let current = await openRepo(dir);
  assert.equal(current.initialized, true);
  assert.equal(current.flow?.master, 'master');
  assert.equal(current.flow?.develop, 'develop');
  assert.deepEqual(
    (await listBranches(current)).filter((b) => b.type === 'root').map((b) => b.name).sort(),
    ['develop', 'master'],
  );

  await startFlow(current, 'feature', 'one');
  assert.equal(git(dir, 'branch', '--show-current').trim(), 'feature/one');
  write(dir, 'file.txt', 'work\n');
  commitAll(dir, 'feature work');

  current = await openRepo(dir);
  await finishFlow(current, 'feature', 'feature/one');
  assert.equal(git(dir, 'branch', '--show-current').trim(), 'develop');
  assert.equal(git(dir, 'branch', '--list', 'feature/one').trim(), '');
  assert.match(git(dir, 'log', '--oneline', 'develop'), /feature work/);
});

test('release start bumps package.json and finish tags plus updates changelog', async () => {
  const dir = flowRepo();
  write(dir, 'package.json', JSON.stringify({ name: 'demo', version: '0.1.0' }, null, 2) + '\n');
  write(dir, 'CHANGELOG.md', '# Changelog\n\n## [Unreleased] - yyyy-mm-dd\n\n- things\n\n[Unreleased]: https://example.com/compare\n');
  commitAll(dir, 'add metadata');

  let current = await openRepo(dir);
  await startFlow(current, 'release', '1.0.0');
  assert.equal((JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')) as { version: string }).version, '1.0.0');
  assert.match(git(dir, 'log', '--oneline', '-1'), /Version bump to 1.0.0/);

  current = await openRepo(dir);
  await finishFlow(current, 'release', 'release/1.0.0', { message: 'Release 1.0.0', tagName: '1.0.0' });
  assert.equal(git(dir, 'tag', '--list', '1.0.0').trim(), '1.0.0');
  const changelog = readFileSync(path.join(dir, 'CHANGELOG.md'), 'utf8');
  assert.match(changelog, /## \[1\.0\.0\] - \d{4}-\d{2}-\d{2}/);
  assert.match(changelog, /## \[Unreleased\]\r?\n\r?\n## \[1\.0\.0\]/);
  assert.match(changelog, /\[1\.0\.0\]: https:\/\/example\.com\/compare/);
  assert.equal(changelog.match(/## \[Unreleased\]/g)?.length, 1);
  assert.equal(git(dir, 'branch', '--list', 'release/1.0.0').trim(), '');
  assert.equal(git(dir, 'branch', '--show-current').trim(), 'develop');
});

test('tags can be pushed and deleted locally and remotely', async () => {
  const dir = flowRepo();
  const bare = remote(dir);
  const current = await openRepo(dir);

  await createTag(current, 'v1.0.0', 'first release');
  await pushTag(current, 'v1.0.0');
  const tags = await listTags(current, { remote: true });
  assert.equal(tags.find((tag) => tag.name === 'v1.0.0')?.remote, true);

  await deleteTag(current, 'v1.0.0', true);
  assert.equal(git(dir, 'tag', '--list').trim(), '');
  const remoteTags = git(bare, 'for-each-ref', '--format=%(refname:short)', 'refs/tags').trim();
  assert.equal(remoteTags, '');

  await createTag(current, 'v2.0.0', 'second');
  await pushTag(current, 'v2.0.0');
  await deleteRemoteTag(current, 'v2.0.0');
  assert.equal(git(bare, 'for-each-ref', '--format=%(refname:short)', 'refs/tags').trim(), '');
});

test('publish and track a feature branch against a remote', async () => {
  const dir = flowRepo();
  remote(dir);
  let current = await openRepo(dir);
  await startFlow(current, 'feature', 'pub');
  await publishFlow(current, 'feature', 'feature/pub');

  current = await openRepo(dir);
  git(dir, 'checkout', '-q', 'develop');
  git(dir, 'branch', '-D', 'feature/pub');
  await trackFlow(current, 'feature', 'feature/pub');
  assert.equal(git(dir, 'branch', '--list', 'feature/pub').trim(), '* feature/pub');
});

test('pushBranch updates an already published branch on the remote', async () => {
  const dir = flowRepo();
  const bare = remote(dir);
  let current = await openRepo(dir);
  await startFlow(current, 'feature', 'pub2');
  await publishFlow(current, 'feature', 'feature/pub2');
  write(dir, 'file.txt', 'more work\n');
  commitAll(dir, 'more work');
  current = await openRepo(dir);
  await pushBranch(current, 'feature/pub2');
  assert.match(git(bare, 'log', '--oneline', 'feature/pub2'), /more work/);
});

test('updateBranch fast-forwards a published branch and refuses divergence', async () => {
  const dir = flowRepo();
  remote(dir);
  let current = await openRepo(dir);
  await startFlow(current, 'feature', 'upd');
  write(dir, 'file.txt', 'one\n');
  commitAll(dir, 'one');
  await publishFlow(current, 'feature', 'feature/upd');

  git(dir, 'reset', '--hard', 'HEAD~1');
  current = await openRepo(dir);
  await updateBranch(current, 'feature/upd');
  assert.match(git(dir, 'log', '--oneline', '-1'), /one/);

  git(dir, 'reset', '--hard', 'HEAD~1');
  git(dir, 'checkout', '-q', 'develop');
  current = await openRepo(dir);
  await updateBranch(current, 'feature/upd');
  assert.match(git(dir, 'log', '--oneline', '-1', 'feature/upd'), /one/);

  git(dir, 'checkout', '-q', 'feature/upd');
  git(dir, 'reset', '--hard', 'HEAD~1');
  write(dir, 'file.txt', 'local only\n');
  commitAll(dir, 'local only');
  git(dir, 'checkout', '-q', 'develop');
  current = await openRepo(dir);
  await assert.rejects(() => updateBranch(current, 'feature/upd'), /diverged/);
});

test('setFlowConfig updates git-flow configuration read back by openRepo', async () => {
  const dir = flowRepo();
  let current = await openRepo(dir);
  assert.equal(current.flow?.prefix.feature, 'feature/');

  await setFlowConfig(current, 'gitflow.prefix.feature', 'feat/');
  current = await openRepo(dir);
  assert.equal(current.flow?.prefix.feature, 'feat/');

  await setFlowConfig(current, 'gitflow.prefix.versiontag', 'v');
  current = await openRepo(dir);
  assert.equal(current.flow?.tagPrefix, 'v');

  await startFlow(current, 'feature', 'custom');
  assert.equal(git(dir, 'branch', '--show-current').trim(), 'feat/custom');
});

test('isDirty detects changes and stash push/pop round-trips them', async () => {
  const dir = flowRepo();
  write(dir, 'file.txt', 'initial\n');
  commitAll(dir, 'add file');
  const current = await openRepo(dir);
  assert.equal(await isDirty(current), false);

  write(dir, 'file.txt', 'changed\n');
  assert.equal(await isDirty(current), true);

  await stashPush(current);
  assert.equal(await isDirty(current), false);
  assert.equal(readFileSync(path.join(dir, 'file.txt'), 'utf8').replace(/\r\n/g, '\n'), 'initial\n');

  await stashPop(current);
  assert.equal(await isDirty(current), true);
  assert.equal(readFileSync(path.join(dir, 'file.txt'), 'utf8').replace(/\r\n/g, '\n'), 'changed\n');
});

test('listBranchCommits shows commits ahead of the base branch', async () => {
  const dir = flowRepo();
  const current = await openRepo(dir);
  await startFlow(current, 'feature', 'preview');
  write(dir, 'a.txt', 'a\n');
  commitAll(dir, 'first change');
  write(dir, 'b.txt', 'b\n');
  commitAll(dir, 'second change');
  const commits = await listBranchCommits(current, 'feature/preview', 'develop');
  assert.equal(commits.length, 2);
  assert.match(commits[0], /second change/);
  assert.match(commits[1], /first change/);
  assert.deepEqual(await listBranchCommits(current, 'feature/preview', 'feature/preview'), []);
});

test('conflictState detects a merge conflict; abort and continue work', async () => {
  const dir = repo();
  const main = git(dir, 'branch', '--show-current').trim();
  write(dir, 'file.txt', 'base\n');
  commitAll(dir, 'base');
  git(dir, 'checkout', '-q', '-b', 'other');
  write(dir, 'file.txt', 'other\n');
  commitAll(dir, 'other');
  git(dir, 'checkout', '-q', main);
  write(dir, 'file.txt', 'main\n');
  commitAll(dir, 'main change');
  const current = await openRepo(dir);

  assert.throws(() => git(dir, 'merge', 'other'));
  const state = await conflictState(current);
  assert.equal(state?.kind, 'merge');
  assert.deepEqual(state?.files, ['file.txt']);

  await assert.rejects(() => continueConflict(current, 'merge'), /Unresolved conflicts/);
  await abortConflict(current, 'merge');
  assert.equal(await conflictState(current), null);

  assert.throws(() => git(dir, 'merge', 'other'));
  write(dir, 'file.txt', 'resolved\n');
  await continueConflict(current, 'merge');
  assert.equal(await conflictState(current), null);
  assert.match(git(dir, 'log', '--oneline', '-1'), /Merge/);
});

test('conflictState detects a rebase conflict; abort and continue work', async () => {
  const dir = repo();
  const main = git(dir, 'branch', '--show-current').trim();
  write(dir, 'file.txt', 'base\n');
  commitAll(dir, 'base');
  git(dir, 'checkout', '-q', '-b', 'feature');
  write(dir, 'file.txt', 'feature\n');
  commitAll(dir, 'feature change');
  git(dir, 'checkout', '-q', main);
  write(dir, 'file.txt', 'main\n');
  commitAll(dir, 'main change');
  git(dir, 'checkout', '-q', 'feature');
  const current = await openRepo(dir);

  assert.throws(() => git(dir, 'rebase', main));
  const state = await conflictState(current);
  assert.equal(state?.kind, 'rebase');
  assert.deepEqual(state?.files, ['file.txt']);

  await abortConflict(current, 'rebase');
  assert.equal(await conflictState(current), null);
  assert.equal(git(dir, 'branch', '--show-current').trim(), 'feature');

  assert.throws(() => git(dir, 'rebase', main));
  write(dir, 'file.txt', 'resolved\n');
  await continueConflict(current, 'rebase');
  assert.equal(await conflictState(current), null);
  assert.match(git(dir, 'log', '--oneline', '-1'), /feature change/);
});

test('support branches can start from a tag and be deleted by short name', async () => {
  const dir = flowRepo();
  const current = await openRepo(dir);
  await createTag(current, '1.0.0', 'base');
  await startFlow(current, 'support', '6.0', { base: '1.0.0' });
  assert.equal(git(dir, 'branch', '--list', 'support/6.0').trim(), '* support/6.0');
  await deleteFlow(await openRepo(dir), 'support', '6.0', { force: true });
  assert.equal(git(dir, 'branch', '--list', 'support/6.0').trim(), '');
  assert.equal(git(dir, 'branch', '--show-current').trim(), 'develop');
});

test('scanRepos finds nested repositories', async () => {
  const root = tempDir();
  const a = path.join(root, 'a');
  const b = path.join(root, 'b', 'c');
  mkdirSync(a, { recursive: true });
  mkdirSync(b, { recursive: true });
  git(a, 'init', '-q');
  git(b, 'init', '-q');
  const found = scanRepos(root);
  assert.ok(found.includes(a));
  assert.ok(found.includes(b));
});

test('install-zed preserves JSONC comments and is idempotent', async () => {
  const zed = tempDir();
  writeFileSync(
    path.join(zed, 'settings.json'),
    '// Zed settings\n{\n  // tasks\n  "tasks": {\n    "enabled": false,\n  },\n  "theme": "One Dark",\n}\n',
  );
  writeFileSync(
    path.join(zed, 'keymap.json'),
    '// keymap\n[\n  {\n    "context": "Workspace",\n    "bindings": {\n      // "ctrl-s": "workspace::SaveAll"\n    },\n  },\n]\n',
  );

  const first = await installZed({ zedDir: zed, cliPath: path.resolve('src/cli.ts') });
  assert.match(first, /updated/);
  const settings = readFileSync(path.join(zed, 'settings.json'), 'utf8');
  assert.match(settings, /\/\/ Zed settings/);
  assert.match(settings, /"enabled": true/);
  assert.match(readFileSync(path.join(zed, 'keymap.json'), 'utf8'), /"shift-alt-d"/);
  assert.match(readFileSync(path.join(zed, 'tasks.json'), 'utf8'), /"label": "Git Flow"/);
  assert.ok(readdirSync(zed).some((file) => file.includes('.bak-')));

  const second = await installZed({ zedDir: zed, cliPath: path.resolve('src/cli.ts') });
  assert.match(second, /nothing to change|skip/);
});

test('composeFrame fills the terminal exactly', () => {
  const lines = composeFrame('\u001b[1mheader\u001b[0m', ['a', 'b'], ['f1', 'f2'], 'log', 40, 8);
  assert.equal(lines.length, 8);
  for (const line of lines) {
    assert.equal(line.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '').length, 40);
  }
  assert.match(lines[0], /header/);
  assert.match(lines[7], /log/);
});

test('scrollWindow keeps the selection visible', () => {
  assert.equal(scrollWindow(0, 100, 10), 0);
  assert.equal(scrollWindow(50, 100, 10), 45);
  assert.equal(scrollWindow(99, 100, 10), 90);
  assert.equal(scrollWindow(3, 5, 10), 0);
  assert.equal(scrollWindow(0, 0, 10), 0);
});
