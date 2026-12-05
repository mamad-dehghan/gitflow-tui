# Git Flow TUI

[![npm version](https://img.shields.io/npm/v/gitflow-tui.svg)](https://www.npmjs.com/package/gitflow-tui)

A standalone terminal UI and CLI for the Git Flow workflow.

It manages feature, bugfix, release, hotfix, and support branches; tags and versions;
`package.json` version bumps; and `CHANGELOG.md` updates from one dashboard. It runs in
any terminal, including Zed's integrated terminal.

```
 GIT FLOW  my-app (develop)  git-flow: avh  v1.4.2
-- ROOT --                             | FEATURE feature/checkout-v2
  master                               |
> * develop                            | local: yes   remote: yes   current: yes
-- FEATURES (1) --                     | upstream: origin/feature/checkout-v2
  + new feature                        | ahead: 2   behind: 0
>   * feature/checkout-v2              |
-- BUGFIXES --                         | enter: actions
  + new bugfix                         | c: checkout  f: finish  r: rebase
-- RELEASES --                         | p: publish  d: delete  t: track
  + new release                        |
-- HOTFIXES --                         |
  + new hotfix                         |
-- SUPPORT --                          |
  + new support                        |
enter actions   n new   c checkout   f finish   r rebase   p publish   d delete   t track
v versions   / commands   F fetch   S sync   R repo   L log   ? help   q quit
log: Start feature checkout-v2: done
```

## Requirements

- Node.js 22.18 or newer (24 recommended; TypeScript runs directly)
- Git
- [git-flow AVH](https://github.com/petervanderdoes/gitflow-avh) (`git flow` must work)
- Zed is optional for the task and keybinding integration

## Install

```sh
npm install -g gitflow-tui
gitflow-tui
```

Or try it without a global install:

```sh
npx gitflow-tui
```

## TUI keys

| Key | Action |
| --- | --- |
| `up` / `down`, `j` / `k` | Move |
| `enter` | Actions for the selected branch or tag |
| `n` | New branch (or new tag in the versions view) |
| `c` | Checkout |
| `f` | Finish |
| `r` | Rebase |
| `p` | Publish / push tag |
| `d` | Delete (with confirmation) |
| `t` | Track remote branch |
| `v` | Switch branches / versions |
| `/` or `ctrl-p` | Command menu |
| `ctrl-f` | Find branch by name (type to filter) |
| `F` | Fetch |
| `S` | Sync root branches |
| `R` | Switch repository |
| `L` | Full log |
| `?` | Help |
| `q` | Quit |

Finish and delete ask for confirmation and offer the usual Git Flow options (fetch,
rebase, keep, force delete, push, tag, squash, no-ff, and so on).
Release and hotfix finish ask for a tag message.

## What it does

- Init Git Flow with defaults, or run `git flow init` interactively
- Feature, bugfix, release, hotfix: start, finish, checkout, delete, rebase, publish, push, track
- Support: start (from a tag), checkout, delete, rebase, publish, push
- Root branch checkout and sync; fast-forward update for any published branch
- Dirty-tree indicator in the header; stash / pop from the command menu (`/`)
- Commit preview in the detail pane: commits the selected branch has ahead of its base
- Merge/rebase conflict detection with continue / abort from the command menu
- Git Flow config editor (command menu): production/development branch names, branch
  prefixes, and version tag prefix, written to local git config
- Fetch, push all tags, push one tag, delete local/remote tags, create annotated tags
- Nested branch names (`feature/a/b`) and remote-only branches
- Multiple repositories in one workspace (`R`)
- Automatic `package.json` version bump on release/hotfix start
- Automatic `CHANGELOG.md` `[Unreleased]` replacement on release/hotfix finish, with a
  fresh `[Unreleased]` section restored for the next cycle
- Streaming log, `--debug` shows every git command

## Zed IDE

Zed runs the TUI through a task. The optional integration adds a task and a keybinding:

```sh
gitflow-tui install-zed
```

It writes:

- task **Git Flow**
- keybinding **`shift-alt-d`** → `task::Spawn` with `task_name: "Git Flow"` and `reveal_target: "center"`

Open it with **`Shift+Alt+D`**, or through the command palette
(`Ctrl+Shift+P` on Windows/Linux, `Cmd+Shift+P` on macOS) → `task: spawn` → **Git Flow**.

`install-zed` preserves JSONC comments and writes `.bak-*` backups. Use `--dry-run` to
preview, `--project` for a project-local task, `--key` to use a different binding, or
`--zed-dir` for a non-standard Zed config directory.

Manual setup:

```json
// tasks.json
[
  {
    "label": "Git Flow",
    "command": "gitflow-tui",
    "reveal": "always",
    "hide": "on_success",
    "use_new_terminal": true
  }
]
```

```json
// keymap.json
{
  "context": "Workspace",
  "bindings": {
    "shift-alt-d": [
      "task::Spawn",
      { "task_name": "Git Flow", "reveal_target": "center" }
    ]
  }
}
```

If tasks are disabled in Zed settings, enable them with:

```json
{
  "tasks": { "enabled": true }
}
```

## CLI

Everything the TUI does is scriptable:

```sh
gitflow-tui status
gitflow-tui status --json
gitflow-tui init

gitflow-tui feature start my-feature
gitflow-tui feature finish my-feature
gitflow-tui feature rebase my-feature --base develop
gitflow-tui release start 1.2.0
gitflow-tui release finish 1.2.0 -m "Release 1.2.0"

gitflow-tui support start 6.0 1.0.0
gitflow-tui support delete 6.0 --force

gitflow-tui tags list
gitflow-tui tags push --all
gitflow-tui tags create v1.2.0 -m "Release 1.2.0"
gitflow-tui tags delete v1.2.0 --remote

gitflow-tui sync
gitflow-tui fetch
gitflow-tui doctor
```

Branch names can be given short (`my-feature`) or full (`feature/my-feature`).

Useful flags: `--repo/-C`, `--base`, `--force`, `--remote`, `--keep`, `--keep-remote`,
`--keep-local`, `--no-ff`, `--squash`, `--fetch`, `--push`, `--no-tag`, `--no-bump`,
`--interactive`, `--preserve`, `--dry-run`, `--json`, `--debug`.

## Limits

- The TUI is terminal-based; the Zed integration adds a task and keybinding, so there
  is no Zed sidebar or status-bar button.
- `git-flow AVH` is the tested implementation. `git-flow-next` is detected but not
  fully supported yet.
- Interactive rebase suspends the TUI and uses your configured Git editor.
- Network operations run with `GIT_TERMINAL_PROMPT=0` so they cannot hang invisibly.
  If a push needs credentials, configure SSH or a credential helper, or run the push
  once in a terminal.
- Merge/rebase conflicts are detected: the header and bottom line show the state, and the
  command menu (`/`) offers continue / abort. Resolve the files in your editor first;
  continue stages them and refuses while conflict markers remain.
- English UI only for now.

## Troubleshooting

```sh
gitflow-tui doctor
```

It checks Node, Git, git-flow, the current repository, the Zed config directory, the
task, the keybinding, and `tasks.enabled`.

If `Shift+Alt+D` does nothing, run `task: spawn` from the command palette and choose
**Git Flow**. If the task is missing, rerun `gitflow-tui install-zed`.

## Development

```sh
npm install
npm run build
npm test
npm run typecheck
npm link
```

The source is TypeScript in `src/`. `npm run build` compiles it to `dist/`, and the
published `gitflow-tui` binary runs from `dist/`. Tests run the TypeScript source
directly with Node's type stripping. `src/core.ts` wraps git and git-flow,
`src/tui.ts` is the terminal UI, `src/zed.ts` edits Zed config, and `src/cli.ts` is the
entry point.

## License

MIT
