import type { PluginAPI as PluginAPIType } from '@super-productivity/plugin-api';
import {
  collectTrackableTasks,
  filterTrackableTasks,
  formatDuration,
  getLogicalDayKey,
  getPendingMs,
  getPluginHooks,
  getTotalSessionMs,
  groupTasksByProject,
  isTaskOverdue,
  normalizeTitle,
  registerHookIfSupported,
  safeOpt,
  toErrorMessage,
  type ActiveWorkContextSummary,
  type DayContext,
  type HostCommand,
  type HostStateSnapshot,
  type ProjectSummary,
  type TaskSummary,
  type TimerEntry,
} from './shared';

declare const PluginAPI: PluginAPIType;

const TICK_MS = 1000;
const HOST_SYNC_EVERY_TICKS = 2;
const HOST_TIMEOUT_MS = 15_000;
const MAX_PICKER_RESULTS = 50;
const TIME_WRITING_COMMANDS = new Set<HostCommand['type']>(['pause', 'pauseAll', 'stop', 'stopAll']);

export interface PanelGateway {
  getAllTasks(): Promise<TaskSummary[]>;
  getContextTasks(): Promise<TaskSummary[]>;
  getAllProjects(): Promise<ProjectSummary[] | null>;
  getActiveWorkContext(): Promise<ActiveWorkContextSummary | null>;
  getDayContext(): Promise<DayContext | null>;
  getSelectedTask(): Promise<TaskSummary | null>;
  selectTask(taskId: string): Promise<void>;
}

const createPanelGateway = (): PanelGateway => ({
  getAllTasks: () => PluginAPI.getTasks(),
  getContextTasks: () => PluginAPI.getCurrentContextTasks(),
  getAllProjects: () =>
    safeOpt(typeof PluginAPI.getAllProjects === 'function', () => PluginAPI.getAllProjects(), 'getAllProjects'),
  getActiveWorkContext: () =>
    safeOpt(
      typeof PluginAPI.getActiveWorkContext === 'function',
      () => PluginAPI.getActiveWorkContext(),
      'getActiveWorkContext',
    ),
  getDayContext: () =>
    safeOpt(
      typeof PluginAPI.getDayContext === 'function',
      () => PluginAPI.getDayContext?.() ?? Promise.resolve(null),
      'getDayContext',
    ),
  getSelectedTask: () =>
    safeOpt(typeof PluginAPI.getSelectedTask === 'function', () => PluginAPI.getSelectedTask(), 'getSelectedTask'),
  selectTask: async (taskId) => {
    if (typeof PluginAPI.selectTask === 'function') await PluginAPI.selectTask(taskId);
  },
});

const h = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: Record<string, string | boolean | undefined>,
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === undefined || v === false) continue;
    if (k === 'className' && typeof v === 'string') node.className = v;
    else if (k === 'disabled' && v === true) (node as HTMLButtonElement).disabled = true;
    else node.setAttribute(k, v === true ? '' : v);
  }
  node.append(...children);
  return node;
};

const ICON_PATHS: Record<string, string> = {
  play: 'M8 5v14l11-7Z',
  pause: 'M6 5h4v14H6Zm8 0h4v14h-4Z',
  stop: 'M6 6h12v12H6Z',
};

const svgIcon = (name: string): SVGSVGElement => {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', ICON_PATHS[name] ?? '');
  svg.append(path);
  return svg;
};

const timerButton = (action: 'pause' | 'resume' | 'stop', id: string, task: string) => {
  const title = { pause: 'Pause', resume: 'Resume', stop: 'Stop and log time' }[action];
  return h(
    'button',
    { type: 'button', title, 'aria-label': `${title}: ${task}`, 'data-action': action, 'data-id': id },
    svgIcon(action === 'resume' ? 'play' : action),
  );
};

let msgSeq = 0;
const sendToHost = (command: HostCommand): Promise<HostStateSnapshot> =>
  new Promise((resolve, reject) => {
    const messageId = `pt-${Date.now()}-${++msgSeq}`;
    const cleanup = (): void => {
      window.clearTimeout(timerId);
      window.removeEventListener('message', onMessage);
    };
    const onMessage = (event: MessageEvent): void => {
      if (event.source !== window.parent) return;
      const data = (event.data ?? {}) as { type?: unknown; messageId?: unknown; result?: unknown; error?: unknown };
      if (data.messageId !== messageId) return;
      if (data.type !== 'PLUGIN_MESSAGE_RESPONSE' && data.type !== 'PLUGIN_MESSAGE_ERROR') return;
      cleanup();
      if (data.type === 'PLUGIN_MESSAGE_RESPONSE') resolve(data.result as HostStateSnapshot);
      else reject(new Error(typeof data.error === 'string' && data.error ? data.error : 'Parallel Timers host did not respond.'));
    };
    const timerId = window.setTimeout(() => {
      cleanup();
      reject(new Error('Parallel Timers host timed out.'));
    }, HOST_TIMEOUT_MS);
    // Plugin iframes run on sandboxed/null origins; event.source === window.parent gates replies.
    // eslint-disable-next-line sonarjs/post-message
    window.addEventListener('message', onMessage);
    // eslint-disable-next-line sonarjs/post-message
    window.parent.postMessage({ type: 'PLUGIN_MESSAGE', messageId, message: command }, '*');
  });

const dueSortKey = (task: TaskSummary, offsetMs: number): string => {
  if (typeof task.dueWithTime === 'number' && Number.isFinite(task.dueWithTime)) {
    return `${getLogicalDayKey(task.dueWithTime, offsetMs)}:${String(Math.round(task.dueWithTime)).padStart(15, '0')}`;
  }
  return task.dueDay ?? '';
};

const mergeTodayOverdue = (
  contextLeafTasks: readonly TaskSummary[],
  allRawTasks: readonly TaskSummary[],
  taskById: ReadonlyMap<string, TaskSummary>,
  day: DayContext,
): TaskSummary[] => {
  const overdueParents = allRawTasks
    .filter((task) => isTaskOverdue(task, day))
    .sort((a, b) => dueSortKey(a, day.startOfNextDayDiffMs).localeCompare(dueSortKey(b, day.startOfNextDayDiffMs)));
  if (overdueParents.length === 0) return [...contextLeafTasks];

  const seen = new Set(contextLeafTasks.map((t) => t.id));
  const extra = collectTrackableTasks(overdueParents, taskById).filter((t) => !seen.has(t.id));
  return [...contextLeafTasks, ...extra];
};

export const createTaskCatalog = (gateway: PanelGateway) => {
  let allTasks: TaskSummary[] = [];
  let contextTasks: TaskSummary[] = [];
  let taskById = new Map<string, TaskSummary>();
  let projects: ProjectSummary[] | null = null;
  let loadedContext: ActiveWorkContextSummary | null = null;
  let preferredTaskId: string | null = null;
  let refreshSeq = 0;

  return {
    snapshot: () => ({
      tasks: allTasks,
      contextTasks,
      projects,
      loadedContext,
      preferredTaskId,
      activeProjectId: loadedContext?.type === 'PROJECT' ? loadedContext.id : null,
    }),
    hasContextChanged: async (): Promise<boolean> => {
      const context = await gateway.getActiveWorkContext();
      if (context) return context.id !== loadedContext?.id || context.type !== loadedContext.type;

      // Older hosts expose the current task list without a work context identifier.
      const current = collectTrackableTasks(await gateway.getContextTasks(), taskById);
      return current.length !== contextTasks.length || current.some((task, i) => task.id !== contextTasks[i].id);
    },
    findTask: (id: string) => allTasks.find((t) => t.id === id) ?? contextTasks.find((t) => t.id === id),
    findCardTask: (id: string) => taskById.get(id),
    setPreferredTask: (id: string | null) => {
      preferredTaskId = id;
    },
    clearPreferredTask: () => {
      preferredTaskId = null;
    },
    loadProjects: async (): Promise<boolean> => {
      const loaded = await gateway.getAllProjects();
      if (loaded === null) return false;
      projects = loaded;
      return true;
    },
    refresh: async (): Promise<{ applied: boolean; contextChanged: boolean }> => {
      const seq = ++refreshSeq;
      let rawContextTasks: TaskSummary[];
      let rawAllTasks: TaskSummary[];
      let workCtx: ActiveWorkContextSummary | null;
      let dayCtx: DayContext | null;
      try {
        [rawContextTasks, rawAllTasks, workCtx, dayCtx] = await Promise.all([
          gateway.getContextTasks(),
          gateway.getAllTasks(),
          gateway.getActiveWorkContext(),
          gateway.getDayContext(),
        ]);
      } catch (err) {
        if (seq !== refreshSeq) return { applied: false, contextChanged: false };
        throw err;
      }
      if (seq !== refreshSeq) return { applied: false, contextChanged: false };

      const contextChanged =
        loadedContext !== null &&
        workCtx !== null &&
        (workCtx.id !== loadedContext.id || workCtx.type !== loadedContext.type);

      const lookup = new Map<string, TaskSummary>();
      for (const task of rawAllTasks) lookup.set(task.id, task);
      for (const task of rawContextTasks) lookup.set(task.id, task);

      const baseContext = collectTrackableTasks(rawContextTasks, lookup);
      for (const task of baseContext) lookup.set(task.id, task);
      const day = dayCtx ?? { todayStr: getLogicalDayKey(Date.now(), 0), startOfNextDayDiffMs: 0 };

      contextTasks = workCtx?.type === 'TODAY'
        ? mergeTodayOverdue(baseContext, rawAllTasks, lookup, day)
        : baseContext;
      allTasks = filterTrackableTasks(rawAllTasks);
      taskById = lookup;
      loadedContext = workCtx;
      return { applied: true, contextChanged };
    },
  };
};

const formatClockTime = (tsMs: number): string => {
  const d = new Date(tsMs);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

export const formatSession = (ms: number): string =>
  ms < 3_600_000 ? `00:${formatDuration(ms)}` : formatDuration(ms);

const formatSpent = (ms: number): string => {
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  return [hours && `${hours}h`, minutes % 60 && `${minutes % 60}m`, seconds % 60 && `${seconds % 60}s`]
    .filter(Boolean).join(' ') || '0s';
};

export const formatCardMeta = (timer: TimerEntry, now: number, task?: TaskSummary) => {
  const total = Math.max(task?.timeSpent ?? 0, timer.sessionFlushedMs) + getPendingMs(timer, now);
  const estimate = task?.timeEstimate ?? 0;
  const spent = formatSpent(total);
  if (estimate <= 0) return { text: `${spent} tracked`, over: null, progress: null };
  const over = total >= estimate + 1000 ? `${formatSpent(total - estimate)} over` : null;
  return { text: `${spent} of ${formatSpent(estimate)} estimated`, over, progress: total / estimate };
};

const updateCard = (card: HTMLElement, timer: TimerEntry, now: number, task?: TaskSummary): void => {
  const clock = card.querySelector('.timer-clock');
  const meta = card.querySelector('.timer-meta');
  const track = card.querySelector<HTMLElement>('.track');
  const fill = track?.querySelector('span');
  if (!clock || !meta || !track || !fill) return;
  clock.textContent = formatSession(getTotalSessionMs(timer, now));
  const { text, over, progress } = formatCardMeta(timer, now, task);
  if (over) {
    let overEl = meta.querySelector('.over-meta');
    if (!overEl) {
      meta.textContent = text;
      overEl = h('span', { className: 'over-meta' });
      meta.append(overEl);
    } else if (meta.firstChild?.nodeType === Node.TEXT_NODE) {
      meta.firstChild.textContent = text;
    }
    overEl.textContent = over;
  } else {
    meta.textContent = text;
  }
  track.hidden = progress === null;
  if (progress !== null) {
    track.classList.toggle('over', progress > 1);
    fill.style.width = `${Math.min(progress, 1) * 100}%`;
  }
};

const buildCard = (timer: TimerEntry, title: string): HTMLElement => {
  const id = timer.taskId;

  return h(
    'article',
    {
      className: timer.isRunning ? 'timer-card is-running' : 'timer-card',
      'data-task-id': id,
      draggable: 'true',
      'aria-label': `${timer.isRunning ? 'Running' : 'Paused'} timer for ${title}`,
    },
    h(
      'button',
      { type: 'button', className: 'timer-title', title: 'Open task details', 'aria-label': `Open task: ${title}`, 'data-action': 'select', 'data-id': id },
      title,
    ),
    h('p', { className: 'project' }),
    h('div', { className: 'row session' },
      h('span', { className: 'timer-clock', role: 'timer', 'aria-label': 'Session duration', title: 'Session duration' }),
      h('div', { className: 'row timer-actions' },
        timerButton(timer.isRunning ? 'pause' : 'resume', id, title),
        timerButton('stop', id, title),
      ),
    ),
    h('div', { className: 'track', 'aria-hidden': 'true' }, h('span')),
    h('p', { className: 'timer-meta' }),
  );
};

// A task refresh can land between pointerdown and pointerup. Detaching the
// pressed button or option cancels the browser's click, even if rebuilt identically.
const syncRows = (list: HTMLElement, rows: Element[]): void => {
  rows.forEach((row, index) => {
    const current = list.children[index];
    if (current !== row) list.insertBefore(row, current ?? null);
  });
  while (list.children.length > rows.length) list.lastElementChild?.remove();
};

const formatContext = (task?: TaskSummary, projectName?: string): string => {
  const context = [projectName?.trim()];
  if (typeof task?.dueWithTime === 'number' && Number.isFinite(task.dueWithTime)) {
    context.push(`Scheduled ${formatClockTime(task.dueWithTime)}`);
  }
  return context.filter(Boolean).join(' · ');
};

export const formatTimerSummary = (running: number, paused: number): string =>
  [running && `${running} running`, paused && `${paused} paused`].filter(Boolean).join(' · ');

export const orderTimers = (timers: readonly TimerEntry[], order: readonly string[]): TimerEntry[] => {
  const byId = new Map(timers.map((t) => [t.taskId, t]));
  const ordered: TimerEntry[] = [];
  for (const id of order) {
    const t = byId.get(id);
    if (t) {
      ordered.push(t);
      byId.delete(id);
    }
  }
  ordered.push(...byId.values());
  return ordered;
};

export const matchTasks = (tasks: readonly TaskSummary[], timerIds: readonly string[], search: string) => {
  const active = new Set(timerIds);
  const query = search.trim().toLowerCase();
  const available = tasks.filter((task) => !active.has(task.id));
  const matches = available.filter((task) => normalizeTitle(task.title).toLowerCase().includes(query));
  if (available.length) return { matches, hint: matches.length ? '' : 'No matches. Try another title.' };
  return { matches, hint: tasks.length ? 'All available tasks have timers.' : 'No open tasks without subtasks.' };
};

export interface PickerOption {
  readonly task: TaskSummary;
  readonly project: string;
  readonly color?: string;
}

export const resolvePickerOptions = (params: {
  allTasks: readonly TaskSummary[];
  contextTasks: readonly TaskSummary[];
  projects: readonly ProjectSummary[] | null;
  activeProjectId: string | null;
  isSingleProjectView: boolean;
  timerIds: readonly string[];
  search: string;
}): { options: PickerOption[]; totalMatches: number; hint: string } => {
  const { allTasks, contextTasks, projects, activeProjectId, isSingleProjectView, timerIds, search } = params;
  const projectById = new Map((projects ?? []).map((p) => [p.id, p]));
  const labelFor = (task: TaskSummary): string => {
    const p = task.projectId ? projectById.get(task.projectId) : undefined;
    return p ? normalizeTitle(p.title, 'Untitled project') : '';
  };
  const colorFor = (task: TaskSummary): string | undefined =>
    task.projectId ? projectById.get(task.projectId)?.theme?.primary?.trim() : undefined;
  const query = search.trim().toLowerCase();
  const active = new Set(timerIds);

  if (!query) {
    const { matches, hint } = matchTasks(contextTasks, timerIds, '');
    const showProject = !isSingleProjectView;
    const hasOtherTasks = allTasks.some((t) => !active.has(t.id));
    let adjustedHint = hint;
    if (!matches.length && hasOtherTasks) {
      adjustedHint = contextTasks.length
        ? 'All tasks here have timers. Type to search all.'
        : 'No tasks in this view. Type to search all tasks.';
    }
    return {
      options: matches.map((task) => ({ task, project: showProject ? labelFor(task) : '', color: colorFor(task) })),
      totalMatches: matches.length,
      hint: adjustedHint,
    };
  }

  const available = allTasks.filter((t) => !active.has(t.id));
  const matches = available.filter(
    (t) => normalizeTitle(t.title).toLowerCase().includes(query) || labelFor(t).toLowerCase().includes(query),
  );
  let hint = '';
  if (!available.length) {
    hint = allTasks.length ? 'All available tasks have timers.' : 'No open tasks without subtasks.';
  } else if (!matches.length) {
    hint = 'No matches. Try another title or project.';
  }
  const contextIds = new Set(contextTasks.map((t) => t.id));
  const inContext = matches.filter((t) => contextIds.has(t.id));
  const otherTasks = matches.filter((t) => !contextIds.has(t.id));
  const groupedOthers = projects?.length
    ? groupTasksByProject(otherTasks, projects, activeProjectId).flatMap((g) =>
        g.tasks.map((task) => ({ task, project: g.label, color: colorFor(task) })),
      )
    : otherTasks.map((task) => ({ task, project: labelFor(task), color: colorFor(task) }));

  return {
    options: [
      ...inContext.map((task) => ({ task, project: labelFor(task), color: colorFor(task) })),
      ...groupedOthers,
    ],
    totalMatches: matches.length,
    hint,
  };
};

const snapshotsEqual = (a: readonly TimerEntry[], b: readonly TimerEntry[]): boolean =>
  a.length === b.length &&
  a.every(
    (t, i) =>
      t.taskId === b[i].taskId &&
      t.isRunning === b[i].isRunning &&
      t.lastFlushedAt === b[i].lastFlushedAt &&
      t.sessionFlushedMs === b[i].sessionFlushedMs &&
      t.pendingMs === b[i].pendingMs,
  );

const $ = <T extends HTMLElement>(id: string): T => {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing required element #${id}`);
  return node as T;
};

const srgbLuminance = (r: number, g: number, b: number): number => {
  const ch = (v: number): number => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
};

const contrastRatio = (a: number, b: number): number =>
  (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);

const resolveColorLuminance = (cssValue: string): number | null => {
  const probe = h('span');
  probe.style.color = cssValue;
  if (!probe.style.color) return null;
  document.body.append(probe);
  const resolved = getComputedStyle(probe).color;
  probe.remove();
  const canvas = document.createElement('canvas');
  canvas.width = 1;
  canvas.height = 1;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.fillStyle = resolved;
  ctx.fillRect(0, 0, 1, 1);
  const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
  return a === 0 ? null : srgbLuminance(r, g, b);
};

const contrastCache = new Map<string, string | null>();
const contrastFor = (cssColor: string): string | null => {
  if (contrastCache.has(cssColor)) return contrastCache.get(cssColor) ?? null;
  const lum = resolveColorLuminance(cssColor);
  let res: string | null = null;
  if (lum !== null) res = lum > 0.179 ? '#000' : '#fff';
  contrastCache.set(cssColor, res);
  return res;
};

const syncThemeFallback = (): void => {
  const root = document.documentElement;
  const style = getComputedStyle(root);
  root.style.colorScheme = style.getPropertyValue('--is-dark-theme').trim() === '1' ? 'dark' : 'light';
  const bgLum = resolveColorLuminance('var(--c-primary)');
  if (bgLum === null) return;
  const fgLum = style.getPropertyValue('--c-contrast').trim() ? resolveColorLuminance('var(--c-contrast)') : null;
  if (fgLum !== null && contrastRatio(bgLum, fgLum) >= 4.5) return;
  root.style.setProperty('--c-contrast', bgLum > 0.179 ? '#000' : '#fff');
};

const bootstrapPanel = async (): Promise<void> => {
  syncThemeFallback();
  const searchInput = $<HTMLInputElement>('searchInput');
  const results = $('results');
  let expanded = true;
  let loading = true;
  let loadFailed = false;
  let selectedId: string | null = null;
  let projectsLoading = false;
  const timersList = $<HTMLElement>('timersList');

  const gateway = createPanelGateway();
  const catalog = createTaskCatalog(gateway);

  let timers: TimerEntry[] = [];
  let cardOrder: string[] = [];
  let draggedId: string | null = null;
  let dragBlocked = false;
  let errorMsg = '';
  let activeOps = 0;
  let syncingHost = false;
  let disposed = false;
  let tickCount = 0;

  const timerIds = (): string[] => timers.map((t) => t.taskId);

  const lookupCardInfo = (taskId: string): { task?: TaskSummary; projectName?: string; projectColor?: string } => {
    const task = catalog.findCardTask(taskId);
    const project = task?.projectId
      ? catalog.snapshot().projects?.find((p) => p.id === task.projectId)
      : undefined;
    return { task, projectName: project?.title, projectColor: project?.theme?.primary?.trim() };
  };

  const updateToolbar = (now: number): void => {
    const running = timers.filter((t) => t.isRunning).length;
    const totalMs = timers.reduce((s, t) => s + getTotalSessionMs(t, now), 0);
    $('toolbar').hidden = timers.length < 2;
    $('summary').hidden = timers.length < 2;
    $('combinedTime').textContent = formatSession(totalMs);
    $('activeSummary').textContent = formatTimerSummary(running, timers.length - running);

    const disabled = timers.length === 0 || activeOps > 0;
    const pauseResumeBtn = $<HTMLButtonElement>('pauseResumeAllBtn');
    pauseResumeBtn.disabled = disabled;
    pauseResumeBtn.textContent = timers.length === 0 || running > 0 ? 'Pause all' : 'Resume all';
    $<HTMLButtonElement>('stopAllBtn').disabled = disabled;
  };

  const highlight = (option?: Element | null): void => {
    results.querySelector('[aria-selected="true"]')?.setAttribute('aria-selected', 'false');
    selectedId = option?.getAttribute('data-id') ?? null;
    if (!option) {
      searchInput.removeAttribute('aria-activedescendant');
      return;
    }
    option.setAttribute('aria-selected', 'true');
    searchInput.setAttribute('aria-activedescendant', option.id);
    if (document.activeElement === searchInput) option.scrollIntoView({ block: 'nearest' });
  };

  const renderOption = (item: PickerOption, index: number): HTMLElement => {
    const { task, project, color } = item;
    const label = h('span', {}, normalizeTitle(task.title));
    if (project) label.append(h('small', {}, project));
    const existing = results.children[index];
    const row = existing instanceof HTMLElement && existing.dataset.id === task.id && label.isEqualNode(existing.lastElementChild)
      ? existing
      : h('div', {
          id: `task-${index}`, role: 'option', 'data-id': task.id, 'aria-selected': 'false',
        }, svgIcon('play'), label);
    if (color) row.style.setProperty('--option-accent', color);
    else row.style.removeProperty('--option-accent');
    return row;
  };

  const renderOptions = (options: readonly PickerOption[]): void => {
    const snap = catalog.snapshot();
    const preferred = selectedId ?? snap.preferredTaskId;
    const rows = options.slice(0, MAX_PICKER_RESULTS).map((item, index) => renderOption(item, index));
    syncRows(results, rows);
    highlight(rows.find((row) => row.getAttribute('data-id') === preferred) ?? rows[0]);
  };

  const renderPicker = (): void => {
    document.querySelector('.picker')?.classList.toggle('is-collapsed', !expanded);
    $('closePicker').hidden = !expanded;
    searchInput.placeholder = expanded ? 'Search all tasks...' : 'Start a timer...';
    const hintBox = $('pickerHint');
    const pickerHeader = $('pickerHeader');
    if (loading || loadFailed || !expanded) {
      hintBox.hidden = !expanded && !loading && !loadFailed;
      pickerHeader.hidden = true;
      results.replaceChildren();
      results.hidden = true;
      searchInput.setAttribute('aria-expanded', 'false');
      hintBox.textContent = loadFailed ? 'Could not load tasks. Try refreshing.' : 'Loading tasks...';
      highlight();
      return;
    }
    const snap = catalog.snapshot();
    const isSearching = searchInput.value.trim().length > 0;
    const { options, totalMatches, hint } = resolvePickerOptions({
      allTasks: snap.tasks,
      contextTasks: snap.contextTasks,
      projects: snap.projects,
      activeProjectId: snap.activeProjectId,
      isSingleProjectView: snap.loadedContext?.type === 'PROJECT',
      timerIds: timerIds(),
      search: searchInput.value,
    });
    const projectTitle = snap.loadedContext?.type === 'PROJECT'
      ? snap.projects?.find((p) => p.id === snap.loadedContext?.id)?.title
      : undefined;
    const ctxTitle = snap.loadedContext?.title?.trim();
    let label = normalizeTitle(ctxTitle && ctxTitle.length > 0 ? ctxTitle : projectTitle, 'In this view');
    if (isSearching) label = 'Search results';
    else if (snap.loadedContext?.type === 'TODAY') label = 'Today and overdue';
    pickerHeader.hidden = !options.length;
    $('pickerLabel').textContent = label;
    $('pickerCount').textContent = String(totalMatches);
    const text = totalMatches > MAX_PICKER_RESULTS
      ? `Showing first ${MAX_PICKER_RESULTS} of ${totalMatches}. Type to narrow.`
      : hint;
    hintBox.textContent = text;
    hintBox.hidden = text.length === 0;
    results.hidden = !options.length;
    searchInput.setAttribute('aria-expanded', String(!results.hidden));
    renderOptions(options);
  };

  const focusAction = (id: string, action: string): void => {
    const button = timersList.querySelector<HTMLButtonElement>(
      `[data-id="${CSS.escape(id)}"][data-action="${action}"]`,
    );
    (button ?? timersList.querySelector<HTMLButtonElement>('.timer-title') ?? searchInput).focus();
  };

  const renderCard = (timer: TimerEntry, existingById: ReadonlyMap<string, HTMLElement>, now: number): HTMLElement => {
    const { task, projectName, projectColor } = lookupCardInfo(timer.taskId);
    const title = normalizeTitle(task?.title, timer.title);
    const existing = existingById.get(timer.taskId);
    const card = existing?.classList.contains('is-running') === timer.isRunning
      && existing.querySelector('.timer-title')?.textContent === title
      ? existing : buildCard(timer, title);
    if (projectColor) {
      card.style.setProperty('--card-accent', projectColor);
      const contrast = contrastFor(projectColor);
      if (contrast) card.style.setProperty('--card-contrast', contrast);
      else card.style.removeProperty('--card-contrast');
    } else {
      card.style.removeProperty('--card-accent');
      card.style.removeProperty('--card-contrast');
    }
    const project = card.querySelector('.project');
    if (project) project.textContent = formatContext(task, projectName);
    for (const button of card.querySelectorAll<HTMLButtonElement>('.timer-actions button')) {
      button.disabled = activeOps > 0;
    }
    updateCard(card, timer, now, task);
    return card;
  };

  const renderAll = (): void => {
    if (disposed) return;
    const now = Date.now();
    $('errorText').textContent = errorMsg;
    $('errorBox').hidden = errorMsg.length === 0;
    updateToolbar(now);
    const focused = document.activeElement;
    const ordered = orderTimers(timers, cardOrder);
    cardOrder = ordered.map((t) => t.taskId);
    const existingById = new Map<string, HTMLElement>();
    for (const child of timersList.children) {
      if (child instanceof HTMLElement && child.dataset.taskId) {
        existingById.set(child.dataset.taskId, child);
      }
    }
    syncRows(timersList, ordered.map((timer) => renderCard(timer, existingById, now)));
    if (focused instanceof HTMLButtonElement && !focused.isConnected && focused.dataset.id && focused.dataset.action && !activeOps) {
      focusAction(focused.dataset.id, focused.dataset.action);
    }
    renderPicker();
  };

  const ensureProjects = (force = false): void => {
    if (projectsLoading || (!force && catalog.snapshot().projects !== null)) return;
    projectsLoading = true;
    void catalog.loadProjects()
      .then((changed) => { if (changed && !disposed) renderAll(); })
      .catch((err: unknown) => console.error('ParallelTimers: failed to load projects', err))
      .finally(() => { projectsLoading = false; });
  };

  const refreshTasks = async (soft = false): Promise<void> => {
    try {
      const { applied, contextChanged } = await catalog.refresh();
      if (!applied || disposed) return;
      if (contextChanged) {
        searchInput.value = '';
        selectedId = null;
        expanded = true;
        results.scrollTop = 0;
      }
      loading = false;
      loadFailed = false;
      renderAll();
      ensureProjects(!soft);
    } catch (err) {
      console.error('ParallelTimers: failed to load tasks', err);
      if (!disposed && !soft) {
        loading = false;
        loadFailed = true;
        renderAll();
      }
    }
  };

  const restoreCommandFocus = (focused: Element | null, command: HostCommand): void => {
    if (disposed || document.activeElement !== document.body || !(focused instanceof HTMLButtonElement)) return;
    if (focused.dataset.id) {
      const action = command.type === 'pause' ? 'resume' : 'pause';
      focusAction(focused.dataset.id, action);
    } else if (focused.closest('[hidden]')) searchInput.focus();
    else focused.focus();
  };

  const send = async (command: HostCommand): Promise<void> => {
    if (disposed) return;
    const focused = document.activeElement;
    activeOps += 1;
    renderAll();
    try {
      const snap = await sendToHost(command);
      if (disposed) return;
      if (timers.length && !snap.timers.length) expanded = true;
      timers = [...snap.timers];
      errorMsg = snap.error;
      if (command.type === 'start' && timers.some((t) => t.taskId === command.task.id)) {
        searchInput.value = '';
      }
      const needsRefresh =
        TIME_WRITING_COMMANDS.has(command.type) ||
        (command.type === 'start' && catalog.snapshot().projects === null);
      if (needsRefresh) void refreshTasks(true);
    } catch (err) {
      console.error('ParallelTimers host command failed:', err);
      if (!disposed) errorMsg = toErrorMessage(err);
    } finally {
      activeOps = Math.max(0, activeOps - 1);
      renderAll();
      restoreCommandFocus(focused, command);
    }
  };

  const syncHostSilently = async (): Promise<void> => {
    if (disposed || activeOps > 0 || syncingHost) return;
    syncingHost = true;
    try {
      const snap = await sendToHost({ type: 'getState' });
      if (disposed || activeOps > 0) return;
      if (snapshotsEqual(timers, snap.timers) && errorMsg === snap.error) return;
      timers = [...snap.timers];
      errorMsg = snap.error;
      renderAll();
      void refreshTasks(true);
    } catch (err) {
      console.error('ParallelTimers host sync failed:', err);
    } finally {
      syncingHost = false;
    }
  };

  timersList.addEventListener('click', (event) => {
    const btn = (event.target as Element | null)?.closest<HTMLButtonElement>('button[data-action]');
    const action = btn?.dataset.action;
    const taskId = btn?.dataset.id;
    if (!action || !taskId) return;

    if (action === 'select') {
      void gateway.selectTask(taskId).catch((err: unknown) => console.error('ParallelTimers:', err));
      return;
    }

    if (action === 'pause' || action === 'resume' || action === 'stop') void send({ type: action, taskId });
  });

  timersList.addEventListener('pointerdown', (event) => {
    dragBlocked = Boolean((event.target as Element | null)?.closest('button'));
  });

  timersList.addEventListener('dragstart', (event) => {
    if (dragBlocked) {
      event.preventDefault();
      return;
    }
    const card = (event.target as Element | null)?.closest<HTMLElement>('.timer-card');
    if (!card?.dataset.taskId || !event.dataTransfer) return;
    draggedId = card.dataset.taskId;
    card.classList.add('is-dragging');
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', draggedId);
  });

  timersList.addEventListener('dragover', (event) => {
    if (!draggedId) return;
    event.preventDefault();
    const target = (event.target as Element | null)?.closest<HTMLElement>('.timer-card');
    const targetId = target?.dataset.taskId;
    if (!target || !targetId || targetId === draggedId) return;
    const rect = target.getBoundingClientRect();
    const insertAfter = event.clientY >= rect.top + rect.height / 2;
    const next = cardOrder.filter((id) => id !== draggedId);
    const idx = next.indexOf(targetId);
    if (idx === -1) return;
    next.splice(insertAfter ? idx + 1 : idx, 0, draggedId);
    if (next.every((id, i) => id === cardOrder[i])) return;
    cardOrder = next;
    renderAll();
  });

  timersList.addEventListener('drop', (event) => {
    if (draggedId) event.preventDefault();
  });

  timersList.addEventListener('dragend', () => {
    draggedId = null;
    timersList.querySelector('.is-dragging')?.classList.remove('is-dragging');
  });

  const compactBtn = $('compactBtn');
  compactBtn.addEventListener('click', () => {
    const compact = timersList.classList.toggle('compact');
    compactBtn.setAttribute('aria-pressed', String(compact));
  });

  // A view switch can be missed by the iframe even when the timers stay unchanged.
  let checkingContext = false;
  const canCheckContext = (): boolean =>
    !disposed && !document.hidden && !loading && !activeOps;
  const checkContext = async (): Promise<void> => {
    if (checkingContext || !canCheckContext()) return;
    checkingContext = true;
    try {
      if (await catalog.hasContextChanged() && canCheckContext()) await refreshTasks();
    } catch (err) {
      console.error('ParallelTimers: could not check the current view', err);
    } finally {
      checkingContext = false;
    }
  };

  $('refreshBtn').addEventListener('click', () => void refreshTasks());
  const openPicker = (): void => {
    const opening = !expanded;
    expanded = true;
    if (opening) void checkContext();
    renderPicker();
  };
  const startTask = (id: string | null): void => {
    if (!id || loading || loadFailed || activeOps) return;
    const task = catalog.findTask(id);
    if (task) {
      searchInput.focus();
      void send({ type: 'start', task });
    }
  };
  searchInput.addEventListener('focus', openPicker);
  searchInput.addEventListener('click', () => {
    if (!expanded) openPicker();
  });
  searchInput.addEventListener('input', () => {
    selectedId = null;
    openPicker();
  });
  results.addEventListener('mousedown', (event) => event.preventDefault());
  results.addEventListener('click', (event) => {
    const option = (event.target as Element).closest<HTMLElement>('[role="option"]');
    startTask(option?.dataset.id ?? null);
  });
  searchInput.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      if (event.repeat) return;
      if (expanded) startTask(selectedId);
      else openPicker();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!expanded) return openPicker();
      const current = results.querySelector('[aria-selected="true"]');
      const next = event.key === 'ArrowDown' ? current?.nextElementSibling : current?.previousElementSibling;
      if (next) highlight(next);
    }
  });
  const closePicker = (): void => {
    searchInput.focus();
    searchInput.value = '';
    expanded = false;
    renderPicker();
  };
  $('closePicker').addEventListener('click', closePicker);
  document.addEventListener('keydown', (event) => {
    if (event.isComposing || event.key !== 'Escape' || event.target !== searchInput) return;
    closePicker();
    event.preventDefault();
    event.stopPropagation();
  });
  $('pauseResumeAllBtn').addEventListener('click', () =>
    void send({ type: timers.some((t) => t.isRunning) ? 'pauseAll' : 'resumeAll' }),
  );
  const stopDialog = $<HTMLDialogElement>('stopDialog');
  $('stopAllBtn').addEventListener('click', () => {
    stopDialog.returnValue = '';
    stopDialog.showModal();
  });
  stopDialog.addEventListener('close', () => {
    if (stopDialog.returnValue === 'stop') void send({ type: 'stopAll' });
  });

  const hooks = getPluginHooks();
  const refreshAll = (): void => {
    void refreshTasks();
    void syncHostSilently();
  };
  registerHookIfSupported(hooks.WORK_CONTEXT_CHANGE, () => void refreshTasks());
  if (hooks.DATA_CHANGED) {
    registerHookIfSupported(hooks.DATA_CHANGED, refreshAll);
  } else {
    registerHookIfSupported(hooks.ANY_TASK_UPDATE, refreshAll);
    registerHookIfSupported(hooks.PROJECT_LIST_UPDATE, () => void refreshTasks());
  }
  const syncPanel = (): void => {
    void syncHostSilently();
    void checkContext();
  };
  window.addEventListener('focus', syncPanel);

  const [, selectedTask] = await Promise.all([send({ type: 'getState' }), gateway.getSelectedTask()]);
  if (disposed) return;
  catalog.setPreferredTask(selectedTask?.id ?? null);
  await refreshTasks();
  catalog.clearPreferredTask();

  const tickHandle = setInterval(() => {
    if (disposed) return;
    tickCount += 1;
    if (tickCount % HOST_SYNC_EVERY_TICKS === 0) syncPanel();
    if (!timers.some((t) => t.isRunning)) return;
    const now = Date.now();
    updateToolbar(now);
    for (const timer of timers) {
      if (!timer.isRunning) continue;
      const card = timersList.querySelector<HTMLElement>(`[data-task-id="${CSS.escape(timer.taskId)}"]`);
      if (card) updateCard(card, timer, now, catalog.findCardTask(timer.taskId));
    }
  }, TICK_MS);

  window.addEventListener('beforeunload', () => {
    disposed = true;
    clearInterval(tickHandle);
  });
};

if (typeof document !== 'undefined' && typeof window !== 'undefined') {
  // SP <= 18 injects window.PluginAPI before </body> (after our inline <script>); v19+ injects it in <head>.
  if (typeof PluginAPI !== 'undefined') void bootstrapPanel();
  else document.addEventListener('DOMContentLoaded', () => void bootstrapPanel(), { once: true });
}
