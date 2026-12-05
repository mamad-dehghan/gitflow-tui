import * as readline from 'node:readline';
import path from 'node:path';
import process from 'node:process';
import {
  FLOW_TYPES,
  GitError,
  abortConflict,
  checkoutBranch,
  checkoutFlow,
  conflictState,
  continueConflict,
  createTag,
  deleteFlow,
  deleteRemoteFlow,
  deleteRemoteTag,
  deleteTag,
  fetchAll,
  finishFlow,
  initFlow,
  isDirty,
  listBranchCommits,
  listBranches,
  listTags,
  openRepo,
  publishFlow,
  pushAllTags,
  pushBranch,
  pushTag,
  readPackageVersion,
  rebaseFlow,
  scanRepos,
  setFlowConfig,
  startFlow,
  stashPop,
  stashPush,
  syncAll,
  trackFlow,
  updateBranch,
  validateBranchName,
  type BranchInfo,
  type ConflictState,
  type FlowOptions,
  type FlowType,
  type Repo,
  type TagInfo,
} from './core.ts';

type Item = {
  key: string;
  label: string;
  header?: boolean;
  branch?: BranchInfo;
  tag?: TagInfo;
  newType?: FlowType;
  init?: boolean;
  newTag?: boolean;
  indent?: number;
};

type MenuItem = { label: string; hint?: string; run: () => void | Promise<void> };
type OptionItem = { label: string; flag: keyof FlowOptions; checked: boolean };

type Overlay =
  | { kind: 'none' }
  | { kind: 'menu'; title: string; items: MenuItem[]; index: number; filter: string }
  | { kind: 'picker'; title: string; items: string[]; index: number; filter: string; pick: (value: string) => void | Promise<void>; cancel?: () => void }
  | { kind: 'prompt'; title: string; hint: string; value: string; submit: (value: string) => void | Promise<void> }
  | { kind: 'options'; title: string; items: OptionItem[]; index: number; submit: (items: OptionItem[]) => void | Promise<void> }
  | { kind: 'confirm'; title: string; message: string; yes: () => void | Promise<void>; cancel?: () => void }
  | { kind: 'error'; title: string; lines: string[] }
  | { kind: 'log'; offset: number }
  | { kind: 'help' };

const ESC = '\x1b[';
const ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g;
const SPINNER = ['|', '/', '-', '\\'];

export async function runTui(options: { cwd: string; debug?: boolean; color?: boolean }): Promise<void> {
  const app = new App(options.cwd, Boolean(options.debug), options.color !== false);
  await app.start();
}

class App {
  private workspaceRoot: string;
  private cwd: string;
  private debug: boolean;
  private color: boolean;
  private repo!: Repo;
  private branches: BranchInfo[] = [];
  private tags: TagInfo[] = [];
  private pkgVersion = '';
  private dirty = false;
  private conflict: ConflictState | null = null;
  private preview: { name: string; base: string; lines: string[] } | null = null;
  private previewFor = '';
  private tagsRemote = false;
  private tab: 'branches' | 'versions' = 'branches';
  private index = -1;
  private overlay: Overlay = { kind: 'none' };
  private logLines: string[] = [];
  private busy: string | null = null;
  private spinnerIndex = 0;
  private spinnerTimer: NodeJS.Timeout | null = null;
  private quitAfter = false;
  private done!: () => void;
  private keyHandler = (str: string | undefined, key: readline.Key) => this.onKey(str ?? '', key);
  private resizeHandler = () => this.render();

  constructor(cwd: string, debug: boolean, color: boolean) {
    this.workspaceRoot = cwd;
    this.cwd = cwd;
    this.debug = debug;
    this.color = color;
  }

  async start(): Promise<void> {
    try {
      this.repo = await openRepo(this.cwd);
      this.cwd = this.repo.root;
      await this.reload();
    } catch (error) {
      this.fatal(error);
      return;
    }

    this.enter();
    this.log('Git Flow ready. Press ? for help.');
    this.render();
    await new Promise<void>((resolve) => {
      this.done = resolve;
    });
  }

  private fatal(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`gitflow-tui: ${message}\n`);
    process.exitCode = 1;
  }

  private enter(): void {
    process.stdout.write(`${ESC}?1049h${ESC}?25l`);
    process.stdin.setEncoding('utf8');
    readline.emitKeypressEvents(process.stdin);
    if (process.stdin.isTTY) process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on('keypress', this.keyHandler);
    process.stdout.on('resize', this.resizeHandler);
    this.startSpinner();
  }

  private leave(): void {
    this.stopSpinner();
    process.stdin.off('keypress', this.keyHandler);
    process.stdout.off('resize', this.resizeHandler);
    if (process.stdin.isTTY) process.stdin.setRawMode(false);
    process.stdin.pause();
    process.stdout.write(`${ESC}?25h${ESC}?1049l`);
  }

  private suspend(): void {
    this.stopSpinner();
    if (process.stdin.isTTY) process.stdin.setRawMode(false);
    process.stdin.pause();
    process.stdout.write(`${ESC}?25h${ESC}?1049l`);
  }

  private resume(): void {
    process.stdout.write(`${ESC}?1049h${ESC}?25l`);
    if (process.stdin.isTTY) process.stdin.setRawMode(true);
    process.stdin.resume();
    this.startSpinner();
  }

  private quit(): void {
    if (this.busy) {
      this.quitAfter = true;
      this.log('Waiting for the current operation to finish...');
      this.render();
      return;
    }
    this.leave();
    this.done();
  }

  private startSpinner(): void {
    this.stopSpinner();
    this.spinnerTimer = setInterval(() => {
      this.spinnerIndex = (this.spinnerIndex + 1) % SPINNER.length;
      if (this.busy) this.render();
    }, 120);
  }

  private stopSpinner(): void {
    if (this.spinnerTimer) clearInterval(this.spinnerTimer);
    this.spinnerTimer = null;
  }

  private flowOptions(): FlowOptions {
    return { onLine: (line) => this.log(line), debug: this.debug };
  }

  private async reload(): Promise<void> {
    const previous = this.selectedItem();
    const previousKey = previous?.key ?? '';
    this.repo = await openRepo(this.cwd);
    this.cwd = this.repo.root;
    this.branches = await listBranches(this.repo);
    this.tags = await listTags(this.repo, { remote: this.tagsRemote });
    this.pkgVersion = readPackageVersion(this.repo.root);
    this.dirty = await isDirty(this.repo);
    this.conflict = await conflictState(this.repo);
    this.previewFor = '';
    this.preview = null;
    const selectable = this.selectableItems();
    const previousIndex = selectable.findIndex((item) => item.key === previousKey);
    if (previousIndex >= 0) {
      this.index = previousIndex;
      return;
    }
    const currentIndex = selectable.findIndex((item) => item.branch?.current);
    this.index = currentIndex >= 0 ? currentIndex : Math.max(0, Math.min(this.index, selectable.length - 1));
  }

  private log(line: string): void {
    for (const part of line.replace(ANSI_RE, '').replace(/\r/g, '').split('\n')) {
      const clean = part.trimEnd();
      if (!clean) continue;
      this.logLines.push(clean);
    }
    if (this.logLines.length > 500) this.logLines.splice(0, this.logLines.length - 500);
  }

  private logTail(width: number): string {
    const last = this.logLines[this.logLines.length - 1] ?? '';
    return dim(truncate(`log: ${last}`, width), this.color);
  }

  private onKey(str: string, key: readline.Key): void {
    if (this.busy) {
      if (key.ctrl && key.name === 'c') {
        this.log('Operation in progress. Wait for it to finish, or close the terminal tab.');
        this.render();
      }
      return;
    }
    if (key.ctrl && key.name === 'c') {
      this.quit();
      return;
    }

    if (this.overlay.kind !== 'none') {
      this.onOverlayKey(str, key);
      return;
    }

    if (key.ctrl && key.name === 'p') {
      this.openQuickMenu();
      return;
    }
    if (key.ctrl && key.name === 'f') {
      this.openBranchFinder();
      return;
    }
    if (str === '?') {
      this.overlay = { kind: 'help' };
      this.render();
      return;
    }
    if (str === 'L') {
      this.overlay = { kind: 'log', offset: 0 };
      this.render();
      return;
    }
    if (str === 'q') {
      this.quit();
      return;
    }
    if (str === 'v') {
      this.switchTab(this.tab === 'branches' ? 'versions' : 'branches');
      return;
    }
    if (str === 'R') {
      this.openRepoPicker();
      return;
    }
    if (str === 'F') {
      void this.runAction('Fetch', () => fetchAll(this.repo, this.flowOptions()));
      return;
    }
    if (str === 'S') {
      void this.runAction('Sync root branches', () => syncAll(this.repo, this.flowOptions()));
      return;
    }
    if (str === '/') {
      this.openQuickMenu();
      return;
    }
    if (str === 'i' && !this.repo.initialized) {
      this.openInitMenu();
      return;
    }
    if (this.tab === 'versions') {
      if (str === 'n') {
        this.newTagPrompt();
        return;
      }
      if (str === 'p' || str === 'd') {
        const tag = this.selectedItem()?.tag;
        if (tag && str === 'p' && tag.local && !tag.remote) {
          void this.runAction(`Push ${tag.name}`, () => pushTag(this.repo, tag.name, this.flowOptions()));
        } else if (tag) {
          this.openTagMenu(tag);
        }
        return;
      }
    }
    if (str === 'n') {
      this.openNewPicker();
      return;
    }

    switch (key.name) {
      case 'up': this.move(-1); return;
      case 'down': this.move(1); return;
      case 'pageup': this.move(-8); return;
      case 'pagedown': this.move(8); return;
      case 'home': this.moveTo(0); return;
      case 'end': this.moveTo(9999); return;
      case 'return': this.openActions(); return;
      case 'escape': this.render(); return;
    }
    if (str === 'k') this.move(-1);
    else if (str === 'j') this.move(1);
    else if (str === 'g') this.moveTo(0);
    else if (str === 'G') this.moveTo(9999);
    else if (str === 'f') this.primary('finish');
    else if (str === 'c') this.primary('checkout');
    else if (str === 'p') this.primary('publish');
    else if (str === 'd') this.primary('delete');
    else if (str === 't') this.primary('track');
    else if (str === 'r') this.primary('rebase');
    else if (str === 'P' && this.tab === 'versions') {
      void this.runAction('Push all tags', () => pushAllTags(this.repo, this.flowOptions()));
    }
  }

  private onOverlayKey(str: string, key: readline.Key): void {
    const overlay = this.overlay;
    if (overlay.kind === 'none') return;

    if (overlay.kind === 'error' || overlay.kind === 'help') {
      if (key.name === 'escape' || key.name === 'return' || str === 'q' || str === 'L') {
        this.overlay = { kind: 'none' };
        this.render();
      }
      return;
    }

    if (overlay.kind === 'log') {
      if (key.name === 'escape' || str === 'L' || str === 'q') {
        this.overlay = { kind: 'none' };
      } else if (key.name === 'up' || str === 'k') {
        overlay.offset = Math.min(overlay.offset + 1, Math.max(0, this.logLines.length - 1));
      } else if (key.name === 'down' || str === 'j') {
        overlay.offset = Math.max(0, overlay.offset - 1);
      } else if (key.name === 'pageup') {
        overlay.offset = Math.min(overlay.offset + 10, Math.max(0, this.logLines.length - 1));
      } else if (key.name === 'pagedown') {
        overlay.offset = Math.max(0, overlay.offset - 10);
      }
      this.render();
      return;
    }

    if (overlay.kind === 'confirm') {
      if (key.name === 'escape' || str === 'n' || str === 'N') {
        this.overlay = { kind: 'none' };
        overlay.cancel?.();
        this.render();
      } else if (key.name === 'return' || str === 'y' || str === 'Y') {
        const yes = overlay.yes;
        this.overlay = { kind: 'none' };
        void this.call(yes);
      }
      return;
    }

    if (overlay.kind === 'prompt') {
      if (key.name === 'escape') {
        this.overlay = { kind: 'none' };
        this.render();
        return;
      }
      if (key.name === 'return') {
        const value = overlay.value.trim();
        if (!value) return;
        const submit = overlay.submit;
        this.overlay = { kind: 'none' };
        void this.call(() => submit(value));
        return;
      }
      if (key.name === 'backspace') {
        overlay.value = overlay.value.slice(0, -1);
      } else if (str.length === 1 && !key.ctrl && !key.meta && str !== '\t') {
        overlay.value += str;
      }
      this.render();
      return;
    }

    if (overlay.kind === 'options') {
      const max = overlay.items.length - 1;
      if (key.name === 'escape') {
        this.overlay = { kind: 'none' };
      } else if (key.name === 'up' || str === 'k') {
        overlay.index = Math.max(0, overlay.index - 1);
      } else if (key.name === 'down' || str === 'j') {
        overlay.index = Math.min(max, overlay.index + 1);
      } else if (str === ' ') {
        overlay.items[overlay.index].checked = !overlay.items[overlay.index].checked;
      } else if (key.name === 'return') {
        const submit = overlay.submit;
        const items = overlay.items;
        this.overlay = { kind: 'none' };
        void this.call(() => submit(items));
      }
      this.render();
      return;
    }

    if (overlay.kind === 'menu' || overlay.kind === 'picker') {
      const items = overlay.kind === 'menu' ? filterMenu(overlay.items, overlay.filter) : filterStrings(overlay.items, overlay.filter);
      if (key.name === 'escape') {
        this.overlay = { kind: 'none' };
        if (overlay.kind === 'picker') overlay.cancel?.();
      } else if (key.name === 'up' || str === 'k') {
        overlay.index = Math.max(0, overlay.index - 1);
      } else if (key.name === 'down' || str === 'j') {
        overlay.index = Math.min(Math.max(0, items.length - 1), overlay.index + 1);
      } else if (key.name === 'pageup') {
        overlay.index = Math.max(0, overlay.index - 10);
      } else if (key.name === 'pagedown') {
        overlay.index = Math.min(Math.max(0, items.length - 1), overlay.index + 10);
      } else if (key.name === 'backspace') {
        overlay.filter = overlay.filter.slice(0, -1);
        overlay.index = 0;
      } else if (key.name === 'return') {
        if (overlay.kind === 'menu') {
          const item = (items as MenuItem[])[overlay.index];
          if (item) {
            this.overlay = { kind: 'none' };
            void this.call(() => item.run());
          }
        } else {
          const value = (items as string[])[overlay.index];
          if (value !== undefined) {
            const pick = overlay.pick;
            this.overlay = { kind: 'none' };
            void this.call(() => pick(value));
          }
        }
      } else if (str.length === 1 && !key.ctrl && !key.meta && str !== '\t') {
        overlay.filter += str;
        overlay.index = 0;
      }
      this.render();
    }
  }

  private async call(fn: () => void | Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (error) {
      this.showError('Error', error);
      this.render();
    }
  }

  private move(delta: number): void {
    const selectable = this.selectableItems();
    if (!selectable.length) return;
    this.index = Math.max(0, Math.min(selectable.length - 1, this.index + delta));
    this.render();
  }

  private moveTo(index: number): void {
    const selectable = this.selectableItems();
    if (!selectable.length) return;
    this.index = index >= selectable.length - 1 ? selectable.length - 1 : Math.max(0, index);
    this.render();
  }

  private selectableItems(): Item[] {
    return this.buildItems().filter(isSelectable);
  }

  private selectedItem(): Item | undefined {
    return this.selectableItems()[this.index];
  }

  private buildItems(): Item[] {
    if (this.tab === 'versions') {
      const items: Item[] = [];
      if (this.repo.initialized) items.push({ key: 'new-tag', label: '+ new tag', newTag: true });
      this.tags.forEach((tag) => items.push({ key: `tag:${tag.name}`, label: tag.name, tag }));
      return items;
    }

    const items: Item[] = [];
    if (!this.repo.initialized) {
      items.push({ key: 'init', label: 'Initialize Git Flow', init: true });
    }

    const section: Record<FlowType, string> = {
      feature: 'FEATURES',
      bugfix: 'BUGFIXES',
      release: 'RELEASES',
      hotfix: 'HOTFIXES',
      support: 'SUPPORT',
    };

    const root = this.branches.filter((b) => b.type === 'root');
    if (root.length) {
      items.push({ key: 'header:root', label: 'ROOT', header: true });
      const order = new Map<string, number>([[this.repo.flow?.master ?? '', 0], [this.repo.flow?.develop ?? '', 1]]);
      root
        .slice()
        .sort((a, b) => (order.get(a.name) ?? 9) - (order.get(b.name) ?? 9) || a.name.localeCompare(b.name))
        .forEach((branch) => items.push({ key: `branch:${branch.name}`, label: branch.name, branch }));
    }

    for (const type of this.repo.initialized ? FLOW_TYPES : []) {
      const list = this.branches.filter((b) => b.type === type);
      items.push({ key: `header:${type}`, label: `${section[type]}${list.length ? ` (${list.length})` : ''}`, header: true });
      if (this.repo.initialized) {
        items.push({ key: `new:${type}`, label: `+ new ${type}`, newType: type });
      }
      for (const branch of list) {
        items.push({ key: `branch:${branch.name}`, label: branch.name, branch, indent: 1 });
      }
    }
    return items;
  }

  private openActions(): void {
    const item = this.selectedItem();
    if (!item) return;
    if (item.init) {
      this.openInitMenu();
      return;
    }
    if (item.newType) {
      this.startPrompt(item.newType);
      return;
    }
    if (item.newTag) {
      this.newTagPrompt();
      return;
    }
    if (item.tag) {
      this.openTagMenu(item.tag);
      return;
    }
    if (item.branch) {
      this.openBranchMenu(item.branch);
    }
  }

  private primary(action: 'finish' | 'checkout' | 'publish' | 'delete' | 'track' | 'rebase'): void {
    const item = this.selectedItem();
    if (!item?.branch) return;
    const branch = item.branch;
    if (action === 'finish') {
      if (branch.local && branch.type !== 'support') this.openFinish(branch);
      else this.openBranchMenu(branch);
    } else if (action === 'delete') {
      if (branch.type !== 'root') this.openDelete(branch);
      else this.openBranchMenu(branch);
    } else if (action === 'track') {
      if (branch.remote && !branch.local && ['feature', 'bugfix', 'release'].includes(branch.type)) {
        void this.runAction(`Track ${branch.name}`, () => trackFlow(this.repo, branch.type as FlowType, branch.name, this.flowOptions()));
      } else {
        this.openBranchMenu(branch);
      }
    } else if (action === 'checkout') {
      void this.doCheckout(branch);
    } else if (action === 'publish') {
      if (branch.local && !branch.remote) {
        void this.runAction(`Publish ${branch.name}`, () =>
          publishFlow(this.repo, branch.type as FlowType, branch.name, this.flowOptions()),
        );
      } else {
        this.openBranchMenu(branch);
      }
    } else if (action === 'rebase') {
      if (branch.local) this.openRebase(branch);
      else this.openBranchMenu(branch);
    }
  }

  private openBranchMenu(branch: BranchInfo): void {
    const items: MenuItem[] = [];
    if (branch.type === 'root') {
      items.push({ label: `Checkout ${branch.name}`, run: () => this.doCheckout(branch) });
    } else if (branch.type === 'support') {
      items.push({ label: `Checkout ${branch.name}`, run: () => this.doCheckout(branch) });
      items.push({ label: `Rebase ${branch.name}`, run: () => this.openRebase(branch) });
      if (branch.local && !branch.remote) {
        items.push({
          label: `Publish ${branch.name}`,
          run: () => this.runAction(`Publish ${branch.name}`, () => publishFlow(this.repo, 'support', branch.name, this.flowOptions())),
        });
      }
      if (branch.local && branch.remote) {
        items.push({ label: `Push ${branch.name}`, run: () => this.runAction(`Push ${branch.name}`, () => pushBranch(this.repo, branch.name, this.flowOptions())) });
        items.push({ label: `Update ${branch.name} (fast-forward)`, run: () => this.runAction(`Update ${branch.name}`, () => updateBranch(this.repo, branch.name, this.flowOptions())) });
      }
      items.push({ label: `Delete ${branch.name}`, run: () => this.openDelete(branch) });
    } else {
      items.push({ label: `Checkout ${branch.name}`, run: () => this.doCheckout(branch) });
      if (branch.local) {
        items.push({ label: `Finish ${branch.name}`, run: () => this.openFinish(branch) });
        items.push({ label: `Rebase ${branch.name}`, run: () => this.openRebase(branch) });
      }
      if (branch.local && !branch.remote) {
        items.push({
          label: `Publish ${branch.name}`,
          run: () => this.runAction(`Publish ${branch.name}`, () =>
            publishFlow(this.repo, branch.type as FlowType, branch.name, this.flowOptions())),
        });
      }
      if (branch.local && branch.remote) {
        items.push({ label: `Push ${branch.name}`, run: () => this.runAction(`Push ${branch.name}`, () => pushBranch(this.repo, branch.name, this.flowOptions())) });
        items.push({ label: `Update ${branch.name} (fast-forward)`, run: () => this.runAction(`Update ${branch.name}`, () => updateBranch(this.repo, branch.name, this.flowOptions())) });
      }
      if (!branch.local && branch.remote && ['feature', 'bugfix', 'release'].includes(branch.type)) {
        items.push({
          label: `Track ${branch.name}`,
          run: () => this.runAction(`Track ${branch.name}`, () =>
            trackFlow(this.repo, branch.type as FlowType, branch.name, this.flowOptions())),
        });
      }
      items.push({ label: `Delete ${branch.name}`, run: () => this.openDelete(branch) });
    }
    this.openMenu(branch.name, items);
  }

  private async doCheckout(branch: BranchInfo): Promise<void> {
    await this.runAction(`Checkout ${branch.name}`, () => {
      if (branch.type === 'root') return checkoutBranch(this.repo, branch.name, this.flowOptions());
      return checkoutFlow(this.repo, branch.type as FlowType, branch.name, this.flowOptions());
    });
  }

  private openFinish(branch: BranchInfo): void {
    if (branch.type === 'support' || branch.type === 'root') return;
    const type = branch.type;
    const options = this.finishOptions(type);
    this.overlay = {
      kind: 'options',
      title: `Finish ${branch.name}`,
      items: options,
      index: 0,
      submit: (chosen) => {
        const flags = checkedFlags(chosen);
        if (type === 'release' || type === 'hotfix') {
          this.promptMessage('Tag message', `Finish ${type}: ${branch.name}`, (message) => {
            this.confirm(
              `Finish ${branch.name}`,
              `Merge ${branch.name}, ${type === 'release' || type === 'hotfix' ? 'tag it, ' : ''}and delete the branch?`,
              () => this.runAction(`Finish ${branch.name}`, () =>
                finishFlow(this.repo, type, branch.name, {
                  ...this.flowOptions(),
                  ...flags,
                  message,
                  tagName: branch.name,
                })),
            );
          });
        } else {
          this.confirm(
            `Finish ${branch.name}`,
            `Merge ${branch.name} into the base branch and delete it?`,
            () => this.runAction(`Finish ${branch.name}`, () =>
              finishFlow(this.repo, type, branch.name, { ...this.flowOptions(), ...flags })),
          );
        }
      },
    };
    this.render();
  }

  private finishOptions(type: FlowType): OptionItem[] {
    const items: OptionItem[] = [{ label: 'Fetch from remote first', flag: 'fetch', checked: false }];
    if (type === 'feature' || type === 'bugfix') {
      items.push({ label: 'Rebase before merging', flag: 'rebase', checked: false });
      items.push({ label: 'Preserve merges while rebasing', flag: 'preserveMerges', checked: false });
    }
    if (type === 'feature') items.push({ label: 'Push to remote after finish', flag: 'push', checked: false });
    if (type === 'release' || type === 'hotfix') {
      items.push({ label: 'Push to remote after finish', flag: 'push', checked: false });
      items.push({ label: 'Do not create a tag', flag: 'noTag', checked: false });
      items.push({ label: 'Do not back-merge into develop', flag: 'noBackMerge', checked: false });
    }
    if (type === 'release') {
      items.push({ label: 'Push production branch', flag: 'pushProduction', checked: false });
      items.push({ label: 'Push develop branch', flag: 'pushDevelop', checked: false });
      items.push({ label: 'Push the tag', flag: 'pushTag', checked: false });
      items.push({ label: 'Fast-forward production if possible', flag: 'ffMaster', checked: false });
      items.push({ label: 'Do not merge into develop', flag: 'noDevelopMerge', checked: false });
    }
    items.push({ label: 'Keep branch after finish', flag: 'keep', checked: false });
    items.push({ label: 'Keep remote branch', flag: 'keepRemote', checked: false });
    items.push({ label: 'Keep local branch', flag: 'keepLocal', checked: false });
    items.push({ label: 'Force delete after finish', flag: 'force', checked: false });
    items.push({ label: 'Squash during merge', flag: 'squash', checked: false });
    if (type === 'feature' || type === 'bugfix') {
      items.push({ label: 'Never fast-forward during merge', flag: 'noFf', checked: false });
    }
    return items;
  }

  private openDelete(branch: BranchInfo): void {
    const items: OptionItem[] = [];
    if (branch.local) items.push({ label: 'Force delete (discard unmerged commits)', flag: 'force', checked: false });
    if (branch.remote) items.push({ label: 'Delete remote branch too', flag: 'remoteDelete', checked: false });
    if (items.length === 0) return;
    this.overlay = {
      kind: 'options',
      title: `Delete ${branch.name}`,
      items,
      index: 0,
      submit: (chosen) => {
        const flags = checkedFlags(chosen);
        this.confirm(`Delete ${branch.name}`, `Delete ${branch.name}?`, () =>
          this.runAction(`Delete ${branch.name}`, async () => {
            if (branch.local) {
              await deleteFlow(this.repo, branch.type as FlowType, branch.name, { ...this.flowOptions(), ...flags });
            } else if (branch.remote) {
              await deleteRemoteFlow(this.repo, branch.name, this.flowOptions());
            }
          }));
      },
    };
    this.render();
  }

  private openRebase(branch: BranchInfo): void {
    const items: OptionItem[] = [
      { label: 'Interactive rebase', flag: 'interactive', checked: false },
      { label: 'Preserve merges', flag: 'preserveMerges', checked: false },
    ];
    this.overlay = {
      kind: 'options',
      title: `Rebase ${branch.name}`,
      items,
      index: 0,
      submit: (chosen) => {
        const flags = checkedFlags(chosen);
        const run = (base?: string) => {
          const options = { ...this.flowOptions(), ...flags, base };
          if (options.interactive) {
            void this.runInteractive(`Rebase ${branch.name}`, () =>
              rebaseFlow(this.repo, branch.type as FlowType, branch.name, { ...options, inherit: true }));
          } else {
            void this.runAction(`Rebase ${branch.name}`, () =>
              rebaseFlow(this.repo, branch.type as FlowType, branch.name, options));
          }
        };
        if (branch.type === 'support') {
          run();
          return;
        }
        const roots = this.branches.filter((b) => b.type === 'root' && b.local).map((b) => b.name);
        const preferred = branch.type === 'hotfix' ? this.repo.flow?.master : this.repo.flow?.develop;
        const ordered = preferred && roots.includes(preferred)
          ? [preferred, ...roots.filter((name) => name !== preferred)]
          : roots;
        if (ordered.length === 0) {
          run();
          return;
        }
        this.openPicker('Rebase onto', ordered, (base) => run(base));
      },
    };
    this.render();
  }

  private openInitMenu(): void {
    this.openMenu('Initialize Git Flow', [
      {
        label: 'Use default branch names',
        hint: `master / develop`,
        run: () => this.runAction('Initialize Git Flow', () => initFlow(this.repo, { defaults: true, ...this.flowOptions() })),
      },
      {
        label: 'Configure interactively',
        hint: 'opens git flow init',
        run: () => this.runInteractive('Initialize Git Flow', () =>
          initFlow(this.repo, { defaults: false, inherit: true, ...this.flowOptions() })),
      },
    ]);
  }

  private openConfigEditor(): void {
    const flow = this.repo.flow;
    if (!flow) {
      this.openInitMenu();
      return;
    }
    const items: MenuItem[] = [
      { label: 'Production branch', hint: flow.master, run: () => this.editConfig('gitflow.branch.master', flow.master, true) },
      { label: 'Development branch', hint: flow.develop, run: () => this.editConfig('gitflow.branch.develop', flow.develop, true) },
      ...FLOW_TYPES.map((type) => ({
        label: `${type} prefix`,
        hint: flow.prefix[type],
        run: () => this.editConfig(`gitflow.prefix.${type}`, flow.prefix[type], false),
      })),
      { label: 'Version tag prefix', hint: flow.tagPrefix || '(none)', run: () => this.editConfig('gitflow.prefix.versiontag', flow.tagPrefix, false) },
    ];
    this.openMenu('Git Flow config', items);
  }

  private editConfig(key: string, current: string, isBranch: boolean): void {
    this.overlay = {
      kind: 'prompt',
      title: key,
      hint: 'New value',
      value: current,
      submit: async (value) => {
        const clean = isBranch ? await validateBranchName(this.repo, value) : value.trim();
        await this.runAction(`Set ${key}`, () => setFlowConfig(this.repo, key, clean, this.flowOptions()));
      },
    };
    this.render();
  }

  private openNewPicker(): void {
    if (!this.repo.initialized) {
      this.openInitMenu();
      return;
    }
    this.openMenu('New branch', FLOW_TYPES.map((type) => ({
      label: `New ${type}`,
      run: () => this.startPrompt(type),
    })));
  }

  private startPrompt(type: FlowType): void {
    if (!this.repo.initialized) {
      this.openInitMenu();
      return;
    }
    const prefill = type === 'release' || type === 'hotfix' ? this.pkgVersion : '';
    this.overlay = {
      kind: 'prompt',
      title: `New ${type}`,
      hint: type === 'support' ? 'Branch name (base tag will be selected next)' : 'Branch name',
      value: prefill,
      submit: (value) => this.beginFlow(type, value),
    };
    this.render();
  }

  private async beginFlow(type: FlowType, value: string): Promise<void> {
    const base = type === 'support'
      ? await this.pickSupportBase()
      : await this.maybeSupportBase(type);
    if (base === null) return;
    await this.runAction(`Start ${type} ${value}`, () =>
      startFlow(this.repo, type, value, { ...this.flowOptions(), base: base || undefined }));
    await this.selectBranchByName(`${type}/${value.replace(/\s+/g, '_')}`);
  }

  private async pickSupportBase(): Promise<string | null> {
    const tags = await listTags(this.repo, { remote: false });
    if (tags.length === 0) {
      this.showError('Support base', new Error('No tags found. Create a tag before starting a support branch.'));
      this.render();
      return null;
    }
    return new Promise<string | null>((resolve) => {
      this.overlay = {
        kind: 'picker',
        title: 'Support base tag',
        items: tags.map((tag) => tag.name),
        index: 0,
        filter: '',
        pick: (value) => resolve(value),
        cancel: () => resolve(null),
      };
      this.render();
    });
  }

  private async maybeSupportBase(type: FlowType): Promise<string | null> {
    if (type !== 'release' && type !== 'hotfix') return '';
    const supportPrefix = this.repo.flow?.prefix.support ?? 'support/';
    if (!this.repo.currentBranch.startsWith(supportPrefix)) return '';
    return new Promise<string | null>((resolve) => {
      this.overlay = {
        kind: 'picker',
        title: `Base ${type} on a branch`,
        items: [this.repo.currentBranch, 'Use the default base'],
        index: 0,
        filter: '',
        pick: (value) => resolve(value === 'Use the default base' ? '' : value),
        cancel: () => resolve(null),
      };
      this.render();
    });
  }

  private async selectBranchByName(name: string): Promise<void> {
    const selectable = this.selectableItems();
    const idx = selectable.findIndex((item) => item.branch?.name === name);
    if (idx >= 0) {
      this.index = idx;
      this.render();
    }
  }

  private openTagMenu(tag: TagInfo): void {
    const items: MenuItem[] = [];
    items.push({ label: `Checkout ${tag.name}`, run: () => this.runAction(`Checkout ${tag.name}`, () => checkoutBranch(this.repo, tag.name, this.flowOptions())) });
    if (tag.local && !tag.remote) {
      items.push({ label: `Push ${tag.name}`, run: () => this.runAction(`Push ${tag.name}`, () => pushTag(this.repo, tag.name, this.flowOptions())) });
    }
    if (tag.local) {
      items.push({
        label: `Delete local tag ${tag.name}`,
        run: () => this.confirm(`Delete ${tag.name}`, `Delete local tag ${tag.name}?`, () =>
          this.runAction(`Delete ${tag.name}`, () => deleteTag(this.repo, tag.name, false, this.flowOptions()))),
      });
    }
    if (tag.remote) {
      items.push({
        label: `Delete remote tag ${tag.name}`,
        run: () => this.confirm(`Delete remote ${tag.name}`, `Delete ${tag.name} from the remote?`, () =>
          this.runAction(`Delete remote ${tag.name}`, () => deleteRemoteTag(this.repo, tag.name, this.flowOptions()))),
      });
    }
    items.push({ label: 'Push all tags', run: () => this.runAction('Push all tags', () => pushAllTags(this.repo, this.flowOptions())) });
    this.openMenu(tag.name, items);
  }

  private newTagPrompt(): void {
    this.overlay = {
      kind: 'prompt',
      title: 'New tag',
      hint: 'Tag name',
      value: this.pkgVersion ? `v${this.pkgVersion.replace(/^v/, '')}` : '',
      submit: (name) => {
        this.promptMessage('Tag message', name, (message) => {
          void this.runAction(`Create tag ${name}`, () => createTag(this.repo, name, message, this.flowOptions()));
        });
      },
    };
    this.render();
  }

  private promptMessage(title: string, value: string, submit: (value: string) => void): void {
    this.overlay = { kind: 'prompt', title, hint: 'Message', value, submit };
    this.render();
  }

  private openBranchFinder(): void {
    const names = this.branches.map((b) => b.name);
    if (names.length === 0) return;
    this.openPicker('Find branch', names, (name) => {
      if (this.tab !== 'branches') this.switchTab('branches');
      this.selectBranchByName(name);
    });
  }

  private openRepoPicker(): void {
    const repos = scanRepos(this.workspaceRoot).filter((repo) => repo !== this.cwd);
    if (repos.length === 0) {
      this.log('No other Git repositories found in this workspace.');
      this.render();
      return;
    }
    this.openPicker('Switch repository', repos, async (repo) => {
      this.cwd = repo;
      this.tagsRemote = false;
      this.index = 0;
      await this.runAction(`Switch to ${path.basename(repo)}`, async () => {});
    });
  }

  private openQuickMenu(): void {
    const current = this.selectedItem()?.branch;
    const items: MenuItem[] = [];
    if (this.conflict) {
      const kind = this.conflict.kind;
      items.push({
        label: `Continue ${kind}`,
        run: () => this.confirm(`Continue ${kind}`, `Stage resolved files and continue the ${kind}?`, () =>
          this.runAction(`Continue ${kind}`, () => continueConflict(this.repo, kind, this.flowOptions()))),
      });
      items.push({
        label: `Abort ${kind}`,
        run: () => this.confirm(`Abort ${kind}`, `Abort the ${kind} and restore the state before it started?`, () =>
          this.runAction(`Abort ${kind}`, () => abortConflict(this.repo, kind, this.flowOptions()))),
      });
    }
    if (!this.repo.initialized) {
      items.push({ label: 'Initialize Git Flow', run: () => this.openInitMenu() });
    } else {
      items.push(...FLOW_TYPES.map((type) => ({ label: `New ${type}`, run: () => this.startPrompt(type) })));
      if (current && current.local && current.type !== 'root' && current.type !== 'support') {
        items.push({ label: `Finish ${current.name}`, run: () => this.openFinish(current) });
      }
      items.push({ label: 'Git Flow config', run: () => this.openConfigEditor() });
    }
    items.push({ label: 'Fetch from remote', run: () => this.runAction('Fetch', () => fetchAll(this.repo, this.flowOptions())) });
    items.push({ label: 'Sync root branches', run: () => this.runAction('Sync root branches', () => syncAll(this.repo, this.flowOptions())) });
    if (this.dirty) {
      items.push({ label: 'Stash changes', run: () => this.runAction('Stash changes', () => stashPush(this.repo, this.flowOptions())) });
    }
    items.push({ label: 'Pop stash', run: () => this.runAction('Pop stash', () => stashPop(this.repo, this.flowOptions())) });
    items.push({ label: 'Find branch', hint: 'ctrl-f', run: () => this.openBranchFinder() });
    items.push({ label: 'Show versions', run: () => this.switchTab('versions') });
    items.push({ label: 'Switch repository', run: () => this.openRepoPicker() });
    items.push({ label: 'Refresh', run: () => this.runAction('Refresh', async () => {}) });
    items.push({ label: 'Help', run: () => { this.overlay = { kind: 'help' }; this.render(); } });
    this.openMenu('Git Flow commands', items);
  }

  private openMenu(title: string, items: MenuItem[]): void {
    this.overlay = { kind: 'menu', title, items, index: 0, filter: '' };
    this.render();
  }

  private openPicker(title: string, items: string[], pick: (value: string) => void | Promise<void>): void {
    this.overlay = { kind: 'picker', title, items, index: 0, filter: '', pick };
    this.render();
  }

  private confirm(title: string, message: string, yes: () => void | Promise<void>): void {
    this.overlay = { kind: 'confirm', title, message, yes };
    this.render();
  }

  private switchTab(tab: 'branches' | 'versions'): void {
    this.tab = tab;
    this.index = 0;
    this.overlay = { kind: 'none' };
    if (tab === 'versions' && !this.tagsRemote) {
      this.tagsRemote = true;
      void this.runAction('Load tags', async () => {});
    } else {
      this.render();
    }
  }

  private async runAction(label: string, action: () => Promise<void>, refresh = true): Promise<void> {
    if (this.busy) return;
    this.busy = label;
    this.overlay = { kind: 'none' };
    this.log(`${label}...`);
    this.render();
    try {
      await action();
      this.log(`${label}: done`);
    } catch (error) {
      this.showError(label, error);
    } finally {
      this.busy = null;
      if (refresh) {
        try {
          await this.reload();
        } catch (error) {
          this.showError('Refresh', error);
        }
      }
      this.render();
      if (this.quitAfter) {
        this.quitAfter = false;
        this.quit();
      }
    }
  }

  private async runInteractive(label: string, action: () => Promise<void>): Promise<void> {
    if (this.busy) return;
    this.busy = label;
    this.overlay = { kind: 'none' };
    this.log(`${label}...`);
    this.render();
    this.suspend();
    let error: unknown;
    try {
      await action();
      this.log(`${label}: done`);
    } catch (e) {
      error = e;
    }
    this.resume();
    this.busy = null;
    try {
      await this.reload();
    } catch (e) {
      this.showError('Refresh', e);
    }
    if (error) this.showError(label, error);
    this.render();
    if (this.quitAfter) {
      this.quitAfter = false;
      this.quit();
    }
  }

  private showError(title: string, error: unknown): void {
    const lines: string[] = [];
    if (error instanceof GitError) {
      lines.push(...error.message.split('\n'));
      const detail = (error.result.stderr || error.result.stdout).trim();
      if (detail) lines.push('', ...detail.split(/\r?\n/));
    } else {
      lines.push(...(error instanceof Error ? error.message : String(error)).split('\n'));
    }
    while (lines.length && !lines[0].trim()) lines.shift();
    this.log(`${title}: ${lines[0] ?? 'failed'}`);
    this.overlay = { kind: 'error', title, lines: lines.slice(-80) };
  }

  private render(): void {
    if (!this.repo) return;
    this.ensurePreview();
    const width = Math.max(40, process.stdout.columns || 100);
    const height = Math.max(10, process.stdout.rows || 30);
    const bodyHeight = height - 4;
    const header = this.headerLine(width);
    const body = this.overlay.kind === 'none' ? this.tabScreen(width, bodyHeight) : this.overlayScreen(width, bodyHeight);
    const footer = this.footerLines(width);
    const tail = this.conflict
      ? truncate(`CONFLICT (${this.conflict.kind}): ${this.conflict.files.join(', ') || 'all resolved'} - / to continue or abort`, width)
      : this.logTail(width);
    const lines = composeFrame(header, body, footer, tail, width, height);
    process.stdout.write(`${ESC}H${lines.map((line) => `${line}${ESC}K`).join('\r\n')}`);
  }

  private headerLine(width: number): string {
    const name = path.basename(this.repo.root) || this.repo.root;
    const flow = !this.repo.flowVersion
      ? 'git-flow: missing'
      : this.repo.initialized
        ? `git-flow: ${this.repo.variant}`
        : 'git-flow: not initialized';
    let text = ` GIT FLOW  ${name} (${this.repo.currentBranch})  ${flow}`;
    if (this.pkgVersion) text += `  v${this.pkgVersion}`;
    if (this.dirty) text += '  dirty';
    if (this.conflict) text += this.conflict.kind === 'merge' ? '  MERGING' : '  REBASING';
    if (this.busy) text += `  [${SPINNER[this.spinnerIndex]} ${this.busy}]`;
    return this.color ? `${ESC}1m${fit(text, width)}${ESC}0m` : fit(text, width);
  }

  private tabScreen(width: number, height: number): string[] {
    return this.tab === 'versions' ? this.versionsScreen(width, height) : this.branchesScreen(width, height);
  }

  private branchesScreen(width: number, height: number): string[] {
    const items = this.buildItems();
    const selectable = items.filter(isSelectable);
    const selected = selectable[this.index];
    const leftWidth = Math.max(30, Math.min(54, Math.floor(width * 0.44)));
    const rightWidth = Math.max(10, width - leftWidth - 3);
    const left: { text: string; selected: boolean }[] = [];
    for (const item of items) {
      if (item.header) {
        left.push({ text: dim(`-- ${item.label} --`, this.color), selected: false });
        continue;
      }
      const marker = item === selected ? '> ' : '  ';
      const indent = '  '.repeat(item.indent ?? 0);
      const current = item.branch?.current ? '* ' : '';
      left.push({ text: `${marker}${indent}${current}${item.label}`, selected: item === selected });
    }

    const detail = this.detailLines(selected, rightWidth);
    const start = scrollWindow(selected ? items.indexOf(selected) : 0, items.length, height);
    const lines: string[] = [];
    for (let i = 0; i < height; i++) {
      const entry = left[start + i];
      const leftLine = fit(entry?.text ?? '', leftWidth);
      const styled = entry?.selected ? reverse(leftLine, this.color) : leftLine;
      const rightRaw = detail[i] ?? '';
      lines.push(`${styled} | ${fit(rightRaw, rightWidth)}`);
    }
    return lines;
  }

  private versionsScreen(width: number, height: number): string[] {
    const items = this.buildItems();
    const selected = items.filter(isSelectable)[this.index];
    const nameWidth = Math.max(20, Math.floor(width * 0.45));
    const detailWidth = Math.max(5, width - nameWidth - 3);
    const lines: string[] = [];
    const start = scrollWindow(this.index, items.length, height);
    for (const item of items.slice(start, start + height)) {
      if (item.header) continue;
      const tag = item.tag;
      const marker = item === selected ? '> ' : '  ';
      const name = `${marker}${item.label}`;
      const detail = tag
        ? `${formatDate(tag.date)}  ${[tag.local ? 'local' : '', tag.remote ? 'remote' : ''].filter(Boolean).join('+')}`
        : '';
      const styled = item === selected ? reverse(fit(name, nameWidth), this.color) : fit(name, nameWidth);
      lines.push(`${styled} | ${fit(detail, detailWidth)}`);
    }
    if (lines.length === 0) lines.push('No tags.');
    return lines;
  }

  private previewBase(b: BranchInfo): string | null {
    if (!b.local || !this.repo.flow) return null;
    if (b.type === 'hotfix') return this.repo.flow.master;
    if (b.type === 'feature' || b.type === 'bugfix' || b.type === 'release') return this.repo.flow.develop;
    return null;
  }

  private ensurePreview(): void {
    if (this.busy || this.overlay.kind !== 'none') return;
    const b = this.selectedItem()?.branch;
    const base = b ? this.previewBase(b) : null;
    const name = b && base ? b.name : '';
    if (name === this.previewFor) return;
    this.previewFor = name;
    this.preview = null;
    if (!b || !base) return;
    const root = this.repo.root;
    void listBranchCommits(this.repo, b.name, base).then((lines) => {
      if (this.previewFor !== name || this.repo.root !== root) return;
      this.preview = { name, base, lines };
      this.render();
    });
  }

  private detailLines(item: Item | undefined, width: number): string[] {
    if (!item) return ['Select a branch.'];
    if (item.init) {
      return [
        'GIT FLOW',
        '',
        'Git Flow is not initialized in this repository.',
        'Press i or Enter to initialize it.',
      ];
    }
    if (item.newType) {
      return [`NEW ${item.newType.toUpperCase()}`, '', `Create a new ${item.newType} branch.`, 'Press Enter to continue.'];
    }
    if (item.newTag) {
      return ['NEW TAG', '', 'Create an annotated tag on HEAD.', 'Press Enter to continue.'];
    }
    if (item.tag) {
      const tag = item.tag;
      return [
        `TAG ${tag.name}`,
        '',
        `date: ${formatDate(tag.date)}`,
        `local: ${tag.local ? 'yes' : 'no'}   remote: ${tag.remote ? 'yes' : 'no'}`,
        ...(tag.subject ? ['', `subject: ${tag.subject}`] : []),
        '',
        'enter: actions',
      ].map((line) => truncate(line, width));
    }
    if (item.branch) {
      const b = item.branch;
      const type = b.type.toUpperCase();
      const lines = [
        `${type} ${b.name}`,
        '',
        `local: ${b.local ? 'yes' : 'no'}   remote: ${b.remote ? 'yes' : 'no'}${b.current ? '   current: yes' : ''}`,
        `upstream: ${b.upstream || '-'}`,
        `ahead: ${b.ahead}   behind: ${b.behind}`,
      ];
      if (this.preview && this.preview.name === b.name && this.preview.lines.length) {
        lines.push('', `commits vs ${this.preview.base}:`);
        for (const commit of this.preview.lines) lines.push(`  ${commit}`);
      }
      lines.push('', 'enter: actions');
      if (b.type !== 'root') {
        lines.push('c: checkout  f: finish  r: rebase');
        lines.push('p: publish  d: delete  t: track');
      }
      return lines.map((line) => truncate(line, width));
    }
    return [];
  }

  private overlayScreen(width: number, height: number): string[] {
    const overlay = this.overlay;
    const title = (text: string) => (this.color ? `${ESC}1m${truncate(text, width)}${ESC}0m` : truncate(text, width));

    if (overlay.kind === 'help') {
      return [
        title('GIT FLOW HELP'),
        '',
        'up/down      move selection',
        'enter        actions for the selected branch or tag',
        'n            new branch',
        'c f r p d t  checkout / finish / rebase / publish / delete / track',
        'v            switch between branches and versions',
        '/            command menu',
        'ctrl-f       find branch (type to filter)',
        'F S          fetch / sync root branches',
        'R            switch repository',
        'L            full log',
        '?            this help',
        'q            quit',
        '',
        'Finish and delete actions ask for confirmation.',
        'Press enter or escape to close.',
      ].map((line) => fit(line, width));
    }

    if (overlay.kind === 'log') {
      const max = Math.max(1, height - 2);
      const end = Math.max(0, this.logLines.length - overlay.offset);
      const start = Math.max(0, end - max);
      const lines = this.logLines.slice(start, end).map((line) => fit(truncate(line, width), width));
      while (lines.length < max) lines.push(fit('', width));
      return [title(`LOG (${this.logLines.length})`), ...lines];
    }

    if (overlay.kind === 'error') {
      const lines = [title(`ERROR: ${overlay.title}`), ''];
      for (const line of overlay.lines.slice(-(height - 3))) lines.push(fit(truncate(line, width), width));
      return lines;
    }

    if (overlay.kind === 'prompt') {
      const value = overlay.value || '';
      return [
        title(overlay.title),
        '',
        truncate(overlay.hint, width),
        '',
        fit(`> ${truncate(value, Math.max(1, width - 2))}${value ? '' : '_'}`, width),
        '',
        'enter: confirm   escape: cancel',
      ];
    }

    if (overlay.kind === 'confirm') {
      const lines = [title(overlay.title), ''];
      for (const line of wrap(overlay.message, width)) lines.push(fit(line, width));
      lines.push('', 'y / enter: yes    n / escape: no');
      return lines;
    }

    if (overlay.kind === 'options') {
      const lines = [title(overlay.title), ''];
      overlay.items.forEach((item, index) => {
        const row = `${item.checked ? '[x]' : '[ ]'} ${item.label}`;
        lines.push(index === overlay.index ? reverse(fit(row, width), this.color) : fit(row, width));
      });
      lines.push('', 'space: toggle   enter: continue   escape: cancel');
      return lines;
    }

    if (overlay.kind === 'menu' || overlay.kind === 'picker') {
      const items = overlay.kind === 'menu'
        ? filterMenu(overlay.items, overlay.filter)
        : filterStrings(overlay.items, overlay.filter);
      const max = Math.max(1, height - 5);
      const start = scrollWindow(overlay.index, items.length, max);
      const visible = items.slice(start, start + max);
      const lines = [title(overlay.title), dim(`filter: ${overlay.filter || '(type to filter)'}`, this.color), ''];
      if (visible.length === 0) lines.push('  no matches');
      visible.forEach((item, offset) => {
        const index = start + offset;
        const label = typeof item === 'string' ? item : item.label;
        const hint = typeof item === 'string' ? '' : item.hint ?? '';
        const row = `${index === overlay.index ? '> ' : '  '}${label}${hint ? `  ${hint}` : ''}`;
        lines.push(index === overlay.index ? reverse(fit(row, width), this.color) : fit(row, width));
      });
      lines.push('', 'up/down: move   enter: select   escape: cancel');
      return lines;
    }

    return [];
  }

  private footerLines(width: number): string[] {
    let first: string;
    let second: string;
    if (this.overlay.kind !== 'none') {
      first = 'up/down move   enter select/confirm   escape cancel   ? help';
      second = 'L log   q quit';
    } else if (this.tab === 'versions') {
      first = 'enter actions   n new tag   p push tag   P push all tags   d delete tag';
      second = 'v branches   / commands   F fetch   S sync   R repo   L log   ? help   q quit';
    } else {
      first = 'enter actions   n new   c checkout   f finish   r rebase   p publish   d delete   t track';
      second = 'v versions   / commands   F fetch   S sync   R repo   L log   ? help   q quit';
    }
    return [fit(truncate(first, width), width), fit(truncate(second, width), width)];
  }
}

export function scrollWindow(index: number, total: number, height: number): number {
  return Math.max(0, Math.min(index - Math.floor(height / 2), Math.max(0, total - height)));
}

export function composeFrame(header: string, body: string[], footer: string[], log: string, width: number, height: number): string[] {
  const bodyHeight = Math.max(1, height - 4);
  const lines: string[] = [fit(header, width)];
  for (let i = 0; i < bodyHeight; i++) lines.push(fit(body[i] ?? '', width));
  lines.push(fit(footer[0] ?? '', width));
  lines.push(fit(footer[1] ?? '', width));
  lines.push(fit(log, width));
  return lines.slice(0, height);
}

function isSelectable(item: Item): boolean {
  return Boolean(item.branch || item.tag || item.newType || item.init || item.newTag);
}

function checkedFlags(items: OptionItem[]): FlowOptions {
  const flags: FlowOptions = {};
  for (const item of items) {
    if (item.checked) (flags as Record<string, unknown>)[item.flag] = true;
  }
  return flags;
}

function filterMenu(items: MenuItem[], filter: string): MenuItem[] {
  const needle = filter.toLowerCase();
  if (!needle) return items;
  return items.filter((item) => `${item.label} ${item.hint ?? ''}`.toLowerCase().includes(needle));
}

function filterStrings(items: string[], filter: string): string[] {
  const needle = filter.toLowerCase();
  if (!needle) return items;
  return items.filter((item) => item.toLowerCase().includes(needle));
}

function formatDate(ms: number): string {
  if (!ms) return '';
  return new Date(ms).toISOString().slice(0, 10);
}

function truncate(text: string, width: number): string {
  // shortcut: wide glyphs count as one cell; adequate for branch/tag names.
  if (width <= 0) return '';
  return text.length > width ? text.slice(0, Math.max(0, width - 1)) + '…' : text;
}

function fit(text: string, width: number): string {
  const plain = text.replace(ANSI_RE, '');
  if (plain.length > width) return truncate(plain, width);
  return text + ' '.repeat(Math.max(0, width - plain.length));
}

function wrap(text: string, width: number): string[] {
  const words = text.split(/\s+/);
  const lines: string[] = [];
  let line = '';
  for (const word of words) {
    if (!line) line = word;
    else if (line.length + word.length + 1 <= width) line += ` ${word}`;
    else {
      lines.push(line);
      line = word;
    }
  }
  if (line) lines.push(line);
  return lines;
}

function dim(text: string, enabled: boolean): string {
  return enabled ? `${ESC}2m${text}${ESC}0m` : text;
}

function reverse(text: string, enabled: boolean): string {
  return enabled ? `${ESC}7m${text}${ESC}0m` : text;
}
