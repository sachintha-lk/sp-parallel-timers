<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/icon-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="./plugin/icon.svg" />
  <img src="./plugin/icon.svg" alt="Parallel Timers" width="64" height="64" />
</picture>

# Parallel Timers for Super Productivity

**A [Super Productivity](https://super-productivity.com) plugin to track multiple tasks simultaneously with parallel timers.**

[![Super Productivity](https://img.shields.io/badge/Super%20Productivity-18.0%2B-blue.svg)](https://super-productivity.com)
[![Offline First](https://img.shields.io/badge/offline-no%20network%20requests-brightgreen.svg)](#overview)
[![License](https://img.shields.io/badge/license-Apache--2.0-informational.svg)](./LICENSE)

[Overview](#overview) • [Installation](#installation) • [Usage](#usage) • [How it works](#how-it-works) • [Development](#development)

</div>

## Overview

Super Productivity tracks one active task at a time. **Parallel Timers** plugin lets you track multiple tasks in parallel whenever your work overlaps—for example, working on a feature and a bugfix at the same time, or waiting on a build while debugging another task.

<p align="center">
  <img src="./docs/screenshot-dark.png" alt="Parallel Timers running inside Super Productivity" width="100%" />
</p>

### Features

- **Unlimited concurrent timers**: start, pause, resume, or stop timers independently or together.
- **Runs in the background**: close the side panel anytime—timers keep ticking in the plugin host and flush elapsed time every 60 seconds (and on Finish Day).
- **Context menu & keyboard shortcuts**: start, toggle, or stop all timers without opening the panel.
- **Smart task picker**: suggests open trackable tasks from the current view (including overdue tasks on Today and subtasks), searches across all projects as you type with current-view matches first, and pre-selects your currently selected task.
- **Expandable timers** show the project, session clock and controls in each row. Expand a row to see total time, progress and time left or over the estimate.
- **Built-in safeguards**:
  - **Idle-gap protection**: pauses any running timer unattended for more than 10 minutes (e.g., laptop sleep) instead of silently logging idle hours.
  - **Accurate day boundaries**: splits overnight sessions across logical days, respecting Super Productivity's *start of next day* offset and daylight saving changes.
  - **Safe concurrent logging**: reads the latest task time before every write so it never overwrites time tracked with Super Productivity's built-in timer.
  - **Task lifecycle awareness**: auto-stops and logs when a task is completed, pauses tasks that gain subtasks, and cleans up deleted/archived tasks automatically.
  - **Offline & device-local**: active timers live in the current Super Productivity session (stopping cleanly on app close, just like the built-in timer), while logged task time syncs normally with zero external network requests (`dataSharing: []`).

> [!IMPORTANT]
> **How overlapping tasks are logged:** Each task's timer counts full elapsed time—time is not split between tasks. For example, if you track **Task A** and **Task B** at the same time from 2:00 to 2:30 (30 real minutes), Task A gets `+30 min` and Task B gets `+30 min`, so Super Productivity's daily total increases by 60 minutes.

## Installation

### Desktop & mobile

- **From GitHub Releases**: download `sp-parallel-timers-<version>.zip` from [Releases](https://github.com/sachintha-lk/sp-parallel-timers/releases), then open **Settings → Plugins → Choose Plugin File** in Super Productivity and select the zip file.
- **Community Plugins directory** *(once listed)*: install and update in one click from **Settings → Plugins → Community Plugins**.

### Web

Download `sp-parallel-timers-<version>.zip` from [Releases](https://github.com/sachintha-lk/sp-parallel-timers/releases) and upload it in **Settings → Plugins → Choose Plugin File**.

> [!NOTE]
> One-click installation from GitHub Releases is unavailable in the web app because GitHub does not send CORS headers for release assets. To upgrade manually on any platform, upload the newer release zip—matching `id` (`parallel-timers`) replaces the installed version.

## Usage

### Side panel

Open **Parallel Timers** from Super Productivity's side panel:

1. Focus the search field to see tasks from the current view (including **From previous days** overdue tasks in Today and open subtasks). Type to search across all tasks, with current-view matches listed first.
2. Click a task to start it, or use the arrow keys and press Enter. Suggestions stay visible when there are no timers. With active timers, suggestions open in a dropdown. Starting a task, pressing Escape or leaving search closes it.
3. Click the chevron beside a timer to see its total, including earlier work. Use the double chevron in the header to expand or collapse all timers. Click a title to open task details. Drag rows to reorder them.
4. Use **Pause**, **Resume**, or **Stop** on a timer. With multiple timers, use **Pause all** or **Resume all**. To stop and log every timer, open **More timer actions** and confirm **Stop all**.

### Context menu & shortcuts

| Trigger | Action |
|---|---|
| **Task context menu** | Right-click a task → **Start parallel timer** |
| **Shortcut: Open Parallel Timers panel** | Opens the side panel |
| **Shortcut: Toggle parallel timer for current task** | Starts, resumes, or stops the timer for the focused (or selected) task |
| **Shortcut: Stop and log all parallel timers** | Stops and logs every active timer |

Bind shortcuts in **Settings → Keyboard**.

## How it works

The plugin separates state ownership from the UI using a **single-writer architecture**:

- **`plugin.js` (host)** runs for as long as Super Productivity is open. It owns the in-memory active timers, serialized command queue, periodic 60-second flushes, task lifecycle hooks, and `updateTask` writes.
- **`index.html` (side panel)** is a thin view communicating with the host over `postMessage`. Closing or reloading the panel never interrupts running timers.
- **Compatibility**: supports Super Productivity 18+, with automatic feature detection for hooks and optional APIs, inline SVG icons, and theme-aware styling compatible with both UI Kit v1 and v2.

```text
sp-parallel-timers/
├── plugin/            # manifest.json and monochrome icon.svg
├── docs/              # README screenshot
├── src/
│   ├── shared.ts      # Types, day/DST splitting, project grouping, PluginAPI helpers
│   ├── host.ts        # Timer engine, command queue, 60s flush, shortcuts & hooks
│   ├── plugin.ts      # Host entry (hooks, shortcuts, context menu, messages)
│   ├── ui.ts          # Side-panel controller, host client, DOM rendering, 1s ticks
│   └── template.html  # Side-panel HTML and theme-aware styles (UI Kit v1/v2)
├── tests/             # Unit tests (shared, host, UI catalog)
└── scripts/           # Bundle (build.mjs), test (test.mjs), and zip (pack.mjs)
```

## Development

### Setup & verification

```bash
npm install
npm run check
```

`npm run check` runs the full verification pipeline and produces `dist/sp-parallel-timers-<version>.zip` along with its SHA-256 checksum.

| Command | Purpose |
|---|---|
| `npm run build` | Bundles `dist/plugin.js` and `dist/index.html` with `esbuild` |
| `npm run typecheck` | Runs strict TypeScript checks (`tsc --noEmit`) |
| `npm run lint` | Runs ESLint with `typescript-eslint` (type-checked) and `sonarjs` |
| `npm run dup` | Checks for duplicated code across `src/` with `jscpd` |
| `npm run knip` | Detects unused files, exports, and dependencies |
| `npm test` | Runs all unit tests with Node's built-in test runner |
| `npm run pack` | Builds and packs `dist/sp-parallel-timers-<version>.zip` (`icon.svg`, `index.html`, `manifest.json`, `plugin.js`) |
| `npm run check` | Runs `typecheck`, `lint`, `dup`, `knip`, `test`, and `pack` |

### Releasing

1. Update `version` in `plugin/manifest.json` and `package.json`, commit, and push a matching tag (for example `git tag v0.0.1 && git push --tags`).
2. [`.github/workflows/release.yml`](./.github/workflows/release.yml) verifies the tag matches `plugin/manifest.json`, runs `npm run check`, and attaches `sp-parallel-timers-<version>.zip` with its SHA-256 to the GitHub Release.
3. To publish in Super Productivity's in-app **Community Plugins** directory, open a PR adding the release URL and SHA-256 to [`super-productivity/src/assets/community-plugins.json`](https://github.com/super-productivity/super-productivity/blob/master/src/assets/community-plugins.json).
