import type { PluginAPI as PluginAPIType } from '@super-productivity/plugin-api';

declare const PluginAPI: PluginAPIType;

export const MIN_LOG_MS = 1000;
export const MAX_SILENT_GAP_MS = 10 * 60 * 1000;
export const INBOX_PROJECT_ID = 'INBOX_PROJECT';
export const NO_PROJECT_KEY = '__NO_PROJECT__';

const PLUGIN_ID = 'parallel-timers';
const MS_PER_DAY = 24 * 60 * 60 * 1000;
// Adding 2 hours before snapping to local midnight skips 23h/25h DST transitions without repeating or skipping a day.
const DST_SAFETY_OFFSET_MS = 2 * 60 * 60 * 1000;

export interface TaskSummary {
  id: string;
  title: string;
  projectId?: string | null;
  isDone?: boolean;
  subTaskIds?: readonly string[];
  timeSpent?: number;
  timeEstimate?: number;
  dueDay?: string | null;
  dueWithTime?: number | null;
  subTasks?: readonly TaskSummary[];
  timeSpentOnDay?: Record<string, number>;
}

export interface ProjectSummary {
  id: string;
  title: string;
  theme?: {
    primary?: string;
  };
}

export interface ActiveWorkContextSummary {
  id: string;
  type: 'PROJECT' | 'TAG' | 'TODAY';
  title?: string;
}

export interface TaskGroup {
  readonly key: string;
  readonly label: string;
  readonly tasks: readonly TaskSummary[];
}

export type SnackType = 'SUCCESS' | 'ERROR' | 'INFO';
export interface SnackAction {
  readonly label: string;
  readonly onClick: () => void;
}
export interface DayContext {
  todayStr: string;
  startOfNextDayDiffMs: number;
}

export interface TimerEntry {
  readonly taskId: string;
  readonly title: string;
  readonly isRunning: boolean;
  readonly lastFlushedAt: number | null;
  readonly sessionFlushedMs: number;
  readonly pendingMs: number;
}

export interface HostStateSnapshot {
  readonly timers: readonly TimerEntry[];
  readonly error: string;
}

export type HostCommand =
  | { type: 'getState' | 'pauseAll' | 'resumeAll' | 'stopAll' }
  | { type: 'start'; task: TaskSummary }
  | { type: 'pause' | 'resume' | 'stop'; taskId: string };

export const toErrorMessage = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

export const normalizeTitle = (title: string | undefined, fallback = '(Untitled task)'): string =>
  title?.trim() ? title : fallback;

const pad2 = (n: number): string => String(n).padStart(2, '0');

const dayStartMs = (tsMs: number, offsetMs: number): number => {
  const d = new Date(tsMs - offsetMs);
  d.setHours(0, 0, 0, 0);
  return d.getTime() + offsetMs;
};

export const getLogicalDayKey = (tsMs: number, offsetMs = 0): string => {
  const d = new Date(tsMs - offsetMs);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
};

export const splitIntervalByDay = (
  fromMs: number,
  toMs: number,
  offsetMs = 0,
): Record<string, number> => {
  const out: Record<string, number> = {};
  const end = Math.round(toMs);
  let cursor = Math.round(fromMs);
  if (!Number.isFinite(cursor) || !Number.isFinite(end) || end <= cursor) return out;
  while (cursor < end) {
    const nextStart = dayStartMs(dayStartMs(cursor, offsetMs) + MS_PER_DAY + DST_SAFETY_OFFSET_MS, offsetMs);
    const boundary = nextStart > cursor ? Math.min(end, nextStart) : end;
    const key = getLogicalDayKey(cursor, offsetMs);
    if (boundary > cursor) out[key] = (out[key] ?? 0) + (boundary - cursor);
    cursor = boundary;
  }
  return out;
};

export const mergeDayDeltas = (
  existing: Record<string, number> | undefined,
  deltasByDay: Record<string, number>,
): { timeSpentOnDay: Record<string, number>; timeSpent: number } => {
  const timeSpentOnDay: Record<string, number> = existing ? { ...existing } : {};
  for (const [day, delta] of Object.entries(deltasByDay)) {
    if (Number.isFinite(delta) && delta > 0) {
      timeSpentOnDay[day] = (typeof timeSpentOnDay[day] === 'number' ? timeSpentOnDay[day] : 0) + delta;
    }
  }
  const timeSpent = Object.values(timeSpentOnDay).reduce(
    (sum, v) => sum + (typeof v === 'number' && Number.isFinite(v) ? v : 0),
    0,
  );
  return { timeSpentOnDay, timeSpent };
};

export const formatDuration = (ms: number): string => {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return h > 0 ? `${pad2(h)}:${pad2(m)}:${pad2(sec % 60)}` : `${pad2(m)}:${pad2(sec % 60)}`;
};

export const getPendingMs = (timer: TimerEntry, now = Date.now()): number =>
  timer.pendingMs + (timer.isRunning && timer.lastFlushedAt !== null ? Math.max(0, now - timer.lastFlushedAt) : 0);

export const getTotalSessionMs = (timer: TimerEntry, now = Date.now()): number =>
  timer.sessionFlushedMs + getPendingMs(timer, now);

const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export const filterTrackableTasks = (tasks: readonly TaskSummary[]): TaskSummary[] =>
  tasks.filter((task) => !task.isDone && (task.subTaskIds?.length ?? 0) === 0);

const getSubTasks = (
  task: TaskSummary,
  taskById?: ReadonlyMap<string, TaskSummary>,
): readonly TaskSummary[] => {
  if (task.subTasks?.length) return task.subTasks;
  if (!taskById || !task.subTaskIds?.length) return [];
  return task.subTaskIds.flatMap((id) => {
    const child = taskById.get(id);
    return child ? [child] : [];
  });
};

export const collectTrackableTasks = (
  tasks: readonly TaskSummary[],
  taskById?: ReadonlyMap<string, TaskSummary>,
): TaskSummary[] => {
  const seen = new Set<string>();
  const out: TaskSummary[] = [];
  const visit = (task: TaskSummary): void => {
    if (seen.has(task.id) || task.isDone) return;
    seen.add(task.id);
    if ((task.subTaskIds?.length ?? 0) > 0) {
      getSubTasks(task, taskById).forEach(visit);
      return;
    }
    out.push(task);
  };
  tasks.forEach(visit);
  return out;
};

export const isTaskOverdue = (task: TaskSummary, day: DayContext): boolean => {
  if (task.isDone) return false;
  if (typeof task.dueWithTime === 'number' && Number.isFinite(task.dueWithTime)) {
    return getLogicalDayKey(task.dueWithTime, day.startOfNextDayDiffMs) < day.todayStr;
  }
  return typeof task.dueDay === 'string' && ISO_DAY_RE.test(task.dueDay) && task.dueDay < day.todayStr;
};

const projectRank = (key: string, activeProjectId: string | null): number => {
  if (activeProjectId !== null && key === activeProjectId) return 0;
  if (key === INBOX_PROJECT_ID) return 2;
  if (key === NO_PROJECT_KEY) return 3;
  return 1;
};

export const groupTasksByProject = (
  tasks: readonly TaskSummary[],
  projects: readonly ProjectSummary[],
  activeProjectId: string | null,
): TaskGroup[] => {
  const labelById = new Map(projects.map((p) => [p.id, normalizeTitle(p.title, 'Untitled project')]));
  const buckets = new Map<string, { label: string; tasks: TaskSummary[] }>();
  for (const task of tasks) {
    const pid = task.projectId && labelById.has(task.projectId) ? task.projectId : null;
    const key = pid ?? NO_PROJECT_KEY;
    const bucket = buckets.get(key) ?? {
      label: pid ? (labelById.get(pid) ?? 'Untitled project') : 'No Project',
      tasks: [],
    };
    bucket.tasks.push(task);
    buckets.set(key, bucket);
  }
  return [...buckets.entries()]
    .map(([key, bucket]) => ({ key, ...bucket }))
    .sort(
      (a, b) =>
        projectRank(a.key, activeProjectId) - projectRank(b.key, activeProjectId) ||
        a.label.localeCompare(b.label, undefined, { sensitivity: 'base' }),
    );
};

export const safeOpt = async <T>(available: boolean, read: () => Promise<T>, label: string): Promise<T | null> => {
  if (!available) return null;
  try {
    return await read();
  } catch (err) {
    console.error(`ParallelTimers: ${label} failed`, err);
    return null;
  }
};

export const getPluginHooks = (): Record<string, string | undefined> => PluginAPI.Hooks;

export const registerHookIfSupported = (
  hook: string | undefined,
  handler: (payload: unknown) => unknown,
): void => {
  if (!hook || typeof PluginAPI.registerHook !== 'function') return;
  try {
    PluginAPI.registerHook(
      hook as Parameters<typeof PluginAPI.registerHook>[0],
      handler as Parameters<typeof PluginAPI.registerHook>[1],
    );
  } catch (err) {
    console.error(`ParallelTimers: registerHook(${hook}) unsupported`, err);
  }
};

export const openPluginPanel = (): void => {
  try {
    PluginAPI.dispatchAction({ type: '[Layout] Show PluginPanel', pluginId: PLUGIN_ID });
  } catch (err) {
    console.error('ParallelTimers: dispatchAction failed', err);
  }
};

export const showPluginSnack = (msg: string, type: SnackType = 'INFO', action?: SnackAction): void => {
  const send = (cfg: { msg: string; type: SnackType; action?: SnackAction }): void => {
    // showSnack returns a Promise inside iframe panels (and void in the host worker).
    void Promise.resolve(PluginAPI.showSnack(cfg)).catch((err: unknown) => {
      console.error('ParallelTimers: showSnack failed', err);
    });
  };
  try {
    send(action ? { msg, type, action } : { msg, type });
  } catch {
    if (action) send({ msg, type });
  }
};
