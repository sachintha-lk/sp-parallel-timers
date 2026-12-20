import type { PluginAPI as PluginAPIType } from '@super-productivity/plugin-api';
import {
  MIN_LOG_MS,
  filterTrackableTasks,
  formatDuration,
  getPendingMs,
  getPluginHooks,
  getTotalSessionMs,
  groupTasksByProject,
  normalizeTitle,
  registerHookIfSupported,
  safeOpt,
  toErrorMessage,
  type ActiveWorkContextSummary,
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
const TIME_WRITING_COMMANDS = new Set<HostCommand['type']>(['pause', 'pauseAll', 'stop', 'stopAll']);

export interface PanelGateway {
  getAllTasks(): Promise<TaskSummary[]>;
  getContextTasks(): Promise<TaskSummary[]>;
  getAllProjects(): Promise<ProjectSummary[] | null>;
  getActiveWorkContext(): Promise<ActiveWorkContextSummary | null>;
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
  trash: 'M6 19a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V7H6v12ZM8 9h8v10H8V9Zm7.5-5-1-1h-5l-1 1H5v2h14V4h-3.5Z',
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

const iconBtn = (label: string, icon: string, action: string, id: string, className?: string, disabled?: boolean) =>
  h(
    'button',
    { type: 'button', className, disabled, 'data-action': action, 'data-id': id },
    ...(icon ? [svgIcon(icon)] : []),
    label,
  );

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

export const createTaskCatalog = (gateway: PanelGateway) => {
  let tasks: TaskSummary[] = [];
  let taskById = new Map<string, TaskSummary>();
  let projects: ProjectSummary[] | null = null;
  let activeProjectId: string | null = null;
  let preferredTaskId: string | null = null;
  let refreshSeq = 0;

  return {
    snapshot: () => ({ tasks, projects, activeProjectId, preferredTaskId }),
    findTask: (id: string) => tasks.find((t) => t.id === id),
    findCardTask: (id: string) => taskById.get(id),
    setPreferredTask: (id: string | null) => {
      preferredTaskId = id;
    },
    clearPreferredTask: () => {
      preferredTaskId = null;
    },
    refresh: async (showAll: boolean, timerIds: readonly string[] = []): Promise<boolean> => {
      const seq = ++refreshSeq;
      const needProjects = showAll || timerIds.length > 0;
      const [rawTasks, loadedProjects, workCtx] = await Promise.all([
        showAll ? gateway.getAllTasks() : gateway.getContextTasks(),
        needProjects && (showAll || projects === null) ? gateway.getAllProjects() : Promise.resolve(projects),
        showAll ? gateway.getActiveWorkContext() : Promise.resolve(null),
      ]);
      if (seq !== refreshSeq) return false;

      const lookup = new Map(rawTasks.map((t) => [t.id, t]));
      if (!showAll && timerIds.some((id) => !lookup.has(id))) {
        const allTasks = await gateway.getAllTasks();
        if (seq !== refreshSeq) return false;
        for (const t of allTasks) lookup.set(t.id, t);
      }

      tasks = filterTrackableTasks(rawTasks);
      taskById = lookup;
      if (needProjects) projects = loadedProjects;
      if (showAll) activeProjectId = workCtx?.type === 'PROJECT' ? workCtx.id : null;
      return true;
    },
  };
};

const formatClockTime = (tsMs: number): string => {
  const d = new Date(tsMs);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

export const formatCardMeta = (
  timer: TimerEntry,
  now: number,
  task?: TaskSummary,
  projectName?: string,
): string => {
  const liveTotal = Math.max(task?.timeSpent ?? 0, timer.sessionFlushedMs) + getPendingMs(timer, now);
  const estimate = task?.timeEstimate ?? 0;
  const parts = [
    estimate > 0 ? `${formatDuration(liveTotal)} / ${formatDuration(estimate)}` : `Total ${formatDuration(liveTotal)}`,
  ];
  if (projectName?.trim()) parts.push(projectName.trim());
  if (typeof task?.dueWithTime === 'number' && Number.isFinite(task.dueWithTime)) {
    parts.push(formatClockTime(task.dueWithTime));
  }
  return parts.join(' · ');
};

const buildCard = (
  timer: TimerEntry,
  now: number,
  disabled: boolean,
  confirming: boolean,
  task?: TaskSummary,
  projectName?: string,
): HTMLElement => {
  const title = normalizeTitle(task?.title, timer.title);
  const id = timer.taskId;
  const actions = confirming
    ? [
        iconBtn('Confirm discard', 'trash', 'confirm-discard', id, 'btn-primary btn-danger', disabled),
        iconBtn('Cancel', '', 'cancel-discard', id, 'btn-text', disabled),
      ]
    : [
        iconBtn(timer.isRunning ? 'Pause' : 'Resume', timer.isRunning ? 'pause' : 'play', timer.isRunning ? 'pause' : 'resume', id, undefined, disabled),
        iconBtn('Stop & Log', 'stop', 'stop', id, 'btn-primary', disabled),
        iconBtn('Discard', 'trash', 'discard', id, 'btn-text btn-danger', disabled),
      ];

  return h(
    'article',
    { className: timer.isRunning ? 'card timer-card is-running' : 'card timer-card', 'data-task-id': id },
    h(
      'div',
      { className: 'row timer-head' },
      h(
        'button',
        { type: 'button', className: 'timer-title grow', title: 'Open task details', 'aria-label': `Open task: ${title}`, 'data-action': 'select', 'data-id': id },
        title,
      ),
      h('span', { className: timer.isRunning ? 'chip timer-status-running' : 'chip' }, timer.isRunning ? 'Running' : 'Paused'),
    ),
    h('div', { className: 'timer-clock' }, formatDuration(getTotalSessionMs(timer, now))),
    h('p', { className: 'text-muted text-sm timer-meta' }, formatCardMeta(timer, now, task, projectName)),
    h('div', { className: 'row timer-actions' }, ...actions),
  );
};

const populateSelectOptions = (
  select: HTMLSelectElement,
  tasks: readonly TaskSummary[],
  grouped: boolean,
  projects: readonly ProjectSummary[] | null,
  activeProjectId: string | null,
): void => {
  const opt = (t: TaskSummary) => h('option', { value: t.id }, normalizeTitle(t.title));
  if (grouped && projects && projects.length > 0) {
    for (const group of groupTasksByProject(tasks, projects, activeProjectId)) {
      select.append(h('optgroup', { label: group.label }, ...group.tasks.map(opt)));
    }
    return;
  }
  select.append(...tasks.map(opt));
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

const probeLuminance = (cssVar: string): number | null => {
  const probe = h('span', { style: `color: var(${cssVar})` });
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

const syncThemeFallback = (): void => {
  const root = document.documentElement;
  const style = getComputedStyle(root);
  root.style.colorScheme = style.getPropertyValue('--is-dark-theme').trim() === '1' ? 'dark' : 'light';
  const ensureContrast = (bgVar: string, fgVar: string): void => {
    const bgLum = probeLuminance(bgVar);
    if (bgLum === null) return;
    const fgLum = style.getPropertyValue(fgVar).trim() ? probeLuminance(fgVar) : null;
    if (fgLum !== null && contrastRatio(bgLum, fgLum) >= 3) return;
    root.style.setProperty(fgVar, bgLum > 0.35 ? '#111' : '#fff');
  };
  ensureContrast('--c-primary', '--c-contrast');
  ensureContrast('--c-warn', '--c-warn-contrast');
};

const bootstrapPanel = async (): Promise<void> => {
  syncThemeFallback();
  const searchInput = $<HTMLInputElement>('searchInput');
  const taskSelect = $<HTMLSelectElement>('taskSelect');
  const allTasksToggle = $<HTMLInputElement>('allTasksToggle');
  const timersList = $<HTMLElement>('timersList');

  const gateway = createPanelGateway();
  const catalog = createTaskCatalog(gateway);

  let timers: TimerEntry[] = [];
  let errorMsg = '';
  let activeOps = 0;
  let syncingHost = false;
  let disposed = false;
  let confirmDiscardId: string | null = null;
  let tickCount = 0;

  const timerIds = (): string[] => timers.map((t) => t.taskId);

  const lookupCardInfo = (taskId: string): { task?: TaskSummary; projectName?: string } => {
    const task = catalog.findCardTask(taskId);
    const projectName = task?.projectId
      ? catalog.snapshot().projects?.find((p) => p.id === task.projectId)?.title
      : undefined;
    return { task, projectName };
  };

  const updateToolbar = (now: number): void => {
    const running = timers.filter((t) => t.isRunning).length;
    const totalMs = timers.reduce((s, t) => s + getTotalSessionMs(t, now), 0);
    const suffix = timers.length > 0 ? ` · ${formatDuration(totalMs)} total` : '';
    $('activeSummary').textContent = `${running} running · ${timers.length} tracked${suffix}`;

    const disabled = timers.length === 0 || activeOps > 0;
    const pauseResumeBtn = $<HTMLButtonElement>('pauseResumeAllBtn');
    pauseResumeBtn.disabled = disabled;
    pauseResumeBtn.textContent = timers.length === 0 || running > 0 ? 'Pause all' : 'Resume all';
    $<HTMLButtonElement>('stopAllBtn').disabled = disabled;
  };

  const renderPicker = (): void => {
    const snap = catalog.snapshot();
    const query = searchInput.value.trim().toLowerCase();
    const activeIds = new Set(timerIds());
    const filtered = snap.tasks.filter(
      (t) => !activeIds.has(t.id) && (!query || normalizeTitle(t.title).toLowerCase().includes(query)),
    );
    const prev = taskSelect.value;
    taskSelect.replaceChildren();

    const startBtn = $<HTMLButtonElement>('startBtn');
    if (filtered.length === 0) {
      taskSelect.append(h('option', { value: '' }, snap.tasks.length === 0 ? 'No trackable tasks found' : 'No matching tasks'));
      startBtn.disabled = true;
    } else {
      populateSelectOptions(taskSelect, filtered, allTasksToggle.checked, snap.projects, snap.activeProjectId);
      if (snap.preferredTaskId && filtered.some((t) => t.id === snap.preferredTaskId)) {
        taskSelect.value = snap.preferredTaskId;
        catalog.clearPreferredTask();
      } else if (filtered.some((t) => t.id === prev)) {
        taskSelect.value = prev;
      }
      startBtn.disabled = activeOps > 0;
    }
    $('taskCount').textContent = `${filtered.length} ${filtered.length === 1 ? 'task' : 'tasks'}`;
  };

  const renderAll = (): void => {
    if (disposed) return;
    const now = Date.now();
    $('errorText').textContent = errorMsg;
    $('errorBox').hidden = errorMsg.length === 0;
    updateToolbar(now);
    timersList.replaceChildren(
      ...(timers.length === 0
        ? [h('div', { className: 'empty-state' }, 'Pick a task above and click Start to run parallel timers.')]
        : timers.map((t) => {
            const info = lookupCardInfo(t.taskId);
            return buildCard(t, now, activeOps > 0, confirmDiscardId === t.taskId, info.task, info.projectName);
          })),
    );
    renderPicker();
  };

  const refreshTasks = async (): Promise<void> => {
    try {
      if ((await catalog.refresh(allTasksToggle.checked, timerIds())) && !disposed) renderAll();
    } catch (err) {
      console.error('ParallelTimers: failed to load tasks', err);
      if (!disposed) {
        errorMsg = 'Failed to load tasks from Super Productivity.';
        renderAll();
      }
    }
  };

  const send = async (command: HostCommand): Promise<void> => {
    if (disposed) return;
    activeOps += 1;
    renderAll();
    try {
      const snap = await sendToHost(command);
      if (disposed) return;
      timers = [...snap.timers];
      errorMsg = snap.error;
      const needsRefresh =
        TIME_WRITING_COMMANDS.has(command.type) ||
        (command.type === 'start' && catalog.snapshot().projects === null);
      if (needsRefresh) {
        try {
          await catalog.refresh(allTasksToggle.checked, timerIds());
        } catch (refreshErr) {
          console.error('ParallelTimers: post-command task refresh failed', refreshErr);
        }
      }
    } catch (err) {
      console.error('ParallelTimers host command failed:', err);
      if (!disposed) errorMsg = toErrorMessage(err);
    } finally {
      activeOps = Math.max(0, activeOps - 1);
      renderAll();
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
      await catalog.refresh(allTasksToggle.checked, timerIds());
      if (!disposed) renderAll();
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
    if (action === 'cancel-discard') {
      confirmDiscardId = null;
      renderAll();
      return;
    }
    if (action === 'discard') {
      const target = timers.find((t) => t.taskId === taskId);
      if (target && getPendingMs(target) >= MIN_LOG_MS) {
        confirmDiscardId = taskId;
        renderAll();
        return;
      }
      void send({ type: 'discard', taskId });
      return;
    }

    confirmDiscardId = null;
    if (action === 'pause' || action === 'resume' || action === 'stop') void send({ type: action, taskId });
    else if (action === 'confirm-discard') void send({ type: 'discard', taskId });
  });

  $('refreshBtn').addEventListener('click', () => void refreshTasks());
  searchInput.addEventListener('input', renderPicker);
  allTasksToggle.addEventListener('change', () => void refreshTasks());
  $('startBtn').addEventListener('click', () => {
    const task = catalog.findTask(taskSelect.value);
    if (task) void send({ type: 'start', task });
  });
  $('pauseResumeAllBtn').addEventListener('click', () =>
    void send({ type: timers.some((t) => t.isRunning) ? 'pauseAll' : 'resumeAll' }),
  );
  $('stopAllBtn').addEventListener('click', () => {
    confirmDiscardId = null;
    void send({ type: 'stopAll' });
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
  window.addEventListener('focus', () => void syncHostSilently());

  const [, selectedTask] = await Promise.all([send({ type: 'getState' }), gateway.getSelectedTask()]);
  if (disposed) return;
  catalog.setPreferredTask(selectedTask?.id ?? null);
  await refreshTasks();
  catalog.clearPreferredTask();
  renderAll();

  const tickHandle = setInterval(() => {
    if (disposed) return;
    tickCount += 1;
    if (tickCount % HOST_SYNC_EVERY_TICKS === 0) void syncHostSilently();
    if (!timers.some((t) => t.isRunning)) return;
    const now = Date.now();
    updateToolbar(now);
    for (const timer of timers) {
      if (!timer.isRunning) continue;
      const card = timersList.querySelector<HTMLElement>(`[data-task-id="${CSS.escape(timer.taskId)}"]`);
      const clock = card?.querySelector('.timer-clock');
      const meta = card?.querySelector('.timer-meta');
      const info = lookupCardInfo(timer.taskId);
      if (clock) clock.textContent = formatDuration(getTotalSessionMs(timer, now));
      if (meta) meta.textContent = formatCardMeta(timer, now, info.task, info.projectName);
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
