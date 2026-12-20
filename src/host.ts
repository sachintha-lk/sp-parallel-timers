import {
  MAX_SILENT_GAP_MS,
  MIN_LOG_MS,
  filterTrackableTasks,
  formatDuration,
  getLogicalDayKey,
  getPendingMs,
  mergeDayDeltas,
  normalizeTitle,
  splitIntervalByDay,
  toErrorMessage,
  type DayContext,
  type HostCommand,
  type HostStateSnapshot,
  type SnackAction,
  type SnackType,
  type TaskSummary,
  type TimerEntry,
} from './shared';

export const BACKGROUND_FLUSH_INTERVAL_MS = 60 * 1000;

export interface HostGateway {
  getAllTasks(): Promise<TaskSummary[]>;
  getSelectedTask(): Promise<TaskSummary | null>;
  getFocusedTask(): Promise<TaskSummary | null>;
  getDayContext(): Promise<DayContext>;
  updateTaskTime(taskId: string, update: { timeSpentOnDay: Record<string, number>; timeSpent: number }): Promise<void>;
  openPanel(): void;
  notify(msg: string, type?: SnackType, action?: SnackAction): void;
}

export interface HostIntervalScheduler {
  setInterval(fn: () => void, ms: number): ReturnType<typeof setInterval>;
  clearInterval(handle: ReturnType<typeof setInterval>): void;
}

type FlushKind = 'noop' | 'logged' | 'gap' | 'missing' | 'parent' | 'error';

const VALID_COMMANDS = new Set<HostCommand['type']>([
  'getState', 'start', 'pause', 'resume', 'stop', 'discard', 'pauseAll', 'resumeAll', 'stopAll',
]);

const isHostCommand = (msg: unknown): msg is HostCommand =>
  typeof msg === 'object' &&
  msg !== null &&
  typeof (msg as { type?: unknown }).type === 'string' &&
  VALID_COMMANDS.has((msg as { type: HostCommand['type'] }).type);

const pluralTimers = (n: number): string => `${n} timer${n === 1 ? '' : 's'}`;

const freeze = (t: TimerEntry, now: number): TimerEntry => ({
  ...t,
  isRunning: false,
  lastFlushedAt: null,
  pendingMs: getPendingMs(t, now),
});

const computeDeltas = (timer: TimerEntry, now: number, offset: number): Record<string, number> => {
  const deltas: Record<string, number> = {};
  if (timer.pendingMs > 0) deltas[getLogicalDayKey(now, offset)] = Math.round(timer.pendingMs);
  if (timer.isRunning && timer.lastFlushedAt !== null && now > timer.lastFlushedAt) {
    for (const [day, ms] of Object.entries(splitIntervalByDay(timer.lastFlushedAt, now, offset))) {
      deltas[day] = (deltas[day] ?? 0) + ms;
    }
  }
  return deltas;
};

const formatStopNotice = (
  title: string,
  kind: FlushKind,
  sessionFlushedMs: number,
): { msg: string; type: SnackType } => {
  if (kind === 'missing') return { msg: `"${title}" was archived or deleted — removed timer.`, type: 'INFO' };
  if (sessionFlushedMs > 0) return { msg: `Logged ${formatDuration(sessionFlushedMs)} to "${title}".`, type: 'SUCCESS' };
  return { msg: `Stopped "${title}" (less than 1s tracked).`, type: 'INFO' };
};

const isDueForFlush = (timer: TimerEntry, minElapsed: number, now: number): boolean =>
  minElapsed <= 0 || (timer.isRunning && timer.lastFlushedAt !== null && now - timer.lastFlushedAt >= minElapsed);

export class HostController {
  private timers: TimerEntry[] = [];
  private lastError = '';
  private isFlushing = false;
  private disposed = false;
  private queue: Promise<void> = Promise.resolve();
  private flushHandle: ReturnType<typeof setInterval> | null = null;
  private readonly openPanelAction: SnackAction;

  constructor(
    private readonly gateway: HostGateway,
    private readonly scheduler: HostIntervalScheduler = globalThis,
  ) {
    this.openPanelAction = { label: 'Open panel', onClick: () => this.gateway.openPanel() };
  }

  initialize(): void {
    if (this.disposed) return;
    this.flushHandle ??= this.scheduler.setInterval(
      () => void this.backgroundFlush(BACKGROUND_FLUSH_INTERVAL_MS),
      BACKGROUND_FLUSH_INTERVAL_MS,
    );
  }

  dispose(): void {
    this.disposed = true;
    if (this.flushHandle !== null) {
      this.scheduler.clearInterval(this.flushHandle);
      this.flushHandle = null;
    }
  }

  handleCommand(cmd: HostCommand): Promise<HostStateSnapshot> {
    return this.runExclusive(async () => {
      if (cmd.type !== 'getState') this.lastError = (await this.executeCommand(cmd)).join(' ');
      return this.snapshot();
    });
  }

  async handleMessage(msg: unknown): Promise<HostStateSnapshot> {
    if (!isHostCommand(msg)) throw new Error('Unknown parallel-timers host command.');
    return this.handleCommand(msg);
  }

  backgroundFlush(minElapsedMs: number, now?: number): Promise<void> {
    if (this.isFlushing || this.disposed) return Promise.resolve();
    this.isFlushing = true;
    return this.runExclusive(async () => {
      try {
        if (this.disposed || !this.timers.some((t) => t.isRunning)) return;
        const res = await this.flushTimers({ minElapsedMs, maxGapMs: MAX_SILENT_GAP_MS, now });
        this.lastError = res.errors.join(' ');
        if (res.pausedGapCount > 0) {
          this.gateway.notify(
            `Paused ${pluralTimers(res.pausedGapCount)} after an idle gap.`,
            'INFO',
            this.openPanelAction,
          );
        }
        if (res.errors.length > 0) console.error('ParallelTimers background flush errors:', res.errors);
      } catch (err) {
        console.error('ParallelTimers background flush failed:', err);
      } finally {
        this.isFlushing = false;
      }
    });
  }

  startFromContextMenu(taskId: string): Promise<void> {
    return this.runExclusive(async () => {
      if (this.disposed) return;
      const task = (await this.gateway.getAllTasks()).find((t) => t.id === taskId);
      if (!task) this.gateway.notify('Task not found.', 'ERROR');
      else this.startOrResumeTask(task);
    });
  }

  toggleCurrentTask(): Promise<void> {
    return this.runExclusive(async () => {
      if (this.disposed) return;
      const task = (await this.gateway.getFocusedTask()) ?? (await this.gateway.getSelectedTask());
      if (!task) {
        this.gateway.notify('Focus or select a task to toggle its parallel timer.', 'INFO');
        return;
      }
      const existing = this.timers.find((t) => t.taskId === task.id);
      if (existing?.isRunning) {
        const { errors } = await this.stopTimers([existing], Date.now(), { snackAction: this.openPanelAction });
        this.lastError = errors.join(' ');
        if (errors.length > 0) this.gateway.notify(errors[0], 'ERROR');
        return;
      }
      this.startOrResumeTask(task);
    });
  }

  stopAllTimers(): Promise<void> {
    return this.runExclusive(async () => {
      if (this.disposed) return;
      if (this.timers.length === 0) {
        this.gateway.notify('No active parallel timers.', 'INFO');
        return;
      }
      const { loggedCount, errors } = await this.stopTimers(this.timers, Date.now(), { bulk: true });
      this.lastError = errors.join(' ');
      if (errors.length > 0) this.gateway.notify(errors[0], 'ERROR');
      else if (loggedCount === 0) this.gateway.notify('Stopped all parallel timers (less than 1s tracked).', 'INFO');
    });
  }

  handleTaskComplete(taskId: string): Promise<void> {
    if (!taskId) return Promise.resolve();
    return this.runExclusive(async () => {
      if (this.disposed) return;
      const existing = this.timers.find((t) => t.taskId === taskId);
      if (!existing) return;
      this.lastError = (await this.stopTimers([existing], Date.now())).errors.join(' ');
    });
  }

  private snapshot(): HostStateSnapshot {
    return { timers: [...this.timers], error: this.lastError };
  }

  private runExclusive<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work);
    this.queue = next.then(() => undefined, () => undefined);
    return next;
  }

  private async readDayOffset(errors: string[]): Promise<number> {
    try {
      return (await this.gateway.getDayContext()).startOfNextDayDiffMs;
    } catch (err) {
      errors.push(`Could not read day offset, using local midnight: ${toErrorMessage(err)}`);
      return 0;
    }
  }

  private async executeCommand(cmd: HostCommand): Promise<string[]> {
    const now = Date.now();
    switch (cmd.type) {
      case 'start':
        this.startTimer(cmd.task, now);
        return [];
      case 'pause':
        return this.pauseTimers(this.timers.filter((t) => t.taskId === cmd.taskId && t.isRunning), now);
      case 'resume':
        this.resumeTimers(this.timers.filter((t) => t.taskId === cmd.taskId && !t.isRunning), now);
        return [];
      case 'stop':
        return (await this.stopTimers(this.timers.filter((t) => t.taskId === cmd.taskId), now)).errors;
      case 'discard':
        this.timers = this.timers.filter((t) => t.taskId !== cmd.taskId);
        return [];
      case 'pauseAll':
        return this.pauseTimers(this.timers.filter((t) => t.isRunning), now);
      case 'resumeAll':
        this.resumeTimers(this.timers.filter((t) => !t.isRunning), now);
        return [];
      case 'stopAll':
        return (await this.stopTimers(this.timers, now, { bulk: true })).errors;
      default:
        return [];
    }
  }

  private startOrResumeTask(task: TaskSummary): void {
    if (filterTrackableTasks([task]).length === 0) {
      this.gateway.notify('Cannot track a completed task or a parent task with subtasks.', 'INFO');
      return;
    }
    const existing = this.timers.find((t) => t.taskId === task.id);
    const title = normalizeTitle(task.title);
    if (existing?.isRunning) {
      this.gateway.notify(`Timer already running for "${title}".`, 'INFO', this.openPanelAction);
      return;
    }
    if (existing) this.resumeTimers([existing], Date.now());
    else this.startTimer(task);
    this.lastError = '';
    this.gateway.notify(`${existing ? 'Resumed' : 'Started'} parallel timer: "${title}".`, 'SUCCESS', this.openPanelAction);
  }

  private startTimer(task: TaskSummary, now = Date.now()): void {
    if (this.timers.some((t) => t.taskId === task.id)) return;
    this.timers = [
      ...this.timers,
      {
        taskId: task.id,
        title: normalizeTitle(task.title),
        isRunning: true,
        lastFlushedAt: now,
        sessionFlushedMs: 0,
        pendingMs: 0,
      },
    ];
  }

  private async pauseTimers(targets: readonly TimerEntry[], now: number): Promise<string[]> {
    if (targets.length === 0) return [];
    const errors: string[] = [];
    const frozenList = targets.map((timer) => freeze(timer, now));
    const byId = await this.flushBatch(frozenList, now, errors);

    this.timers = this.timers.flatMap((t) => {
      const res = byId.get(t.taskId);
      if (!res) return [t];
      if (res.out.kind === 'missing') return [];
      return [res.out.kind === 'error' ? res.entry : res.out.timer];
    });
    return errors;
  }

  private resumeTimers(targets: readonly TimerEntry[], now: number): void {
    if (targets.length === 0) return;
    const ids = new Set(targets.map((t) => t.taskId));
    this.timers = this.timers.map((t) => (ids.has(t.taskId) ? { ...t, isRunning: true, lastFlushedAt: now } : t));
  }

  private async stopTimers(
    targets: readonly TimerEntry[],
    now: number,
    opts: { bulk?: boolean; snackAction?: SnackAction } = {},
  ) {
    if (targets.length === 0) return { loggedCount: 0, errors: [] as string[] };
    const errors: string[] = [];
    const frozenList = targets.map((timer) => freeze(timer, now));
    const byId = await this.flushBatch(frozenList, now, errors);

    let loggedCount = 0;
    this.timers = this.timers.flatMap((t) => {
      const res = byId.get(t.taskId);
      if (!res) return [t];
      if (res.out.kind === 'parent' || res.out.kind === 'error') {
        return [res.out.kind === 'parent' ? res.out.timer : res.entry];
      }
      if (res.out.kind === 'logged' || res.out.timer.sessionFlushedMs > 0) loggedCount += 1;
      if (!opts.bulk) {
        const notice = formatStopNotice(t.title, res.out.kind, res.out.timer.sessionFlushedMs);
        this.gateway.notify(notice.msg, notice.type, opts.snackAction);
      }
      return [];
    });

    if (opts.bulk && loggedCount > 0 && errors.length === 0) {
      this.gateway.notify(`Stopped and logged ${pluralTimers(loggedCount)}.`, 'SUCCESS');
    }
    return { loggedCount, errors };
  }

  private async flushTimers(opts: { minElapsedMs?: number; maxGapMs?: number; now?: number }) {
    const now = opts.now ?? Date.now();
    const minElapsed = opts.minElapsedMs ?? 0;
    const due = this.timers.filter((t) => isDueForFlush(t, minElapsed, now));
    if (due.length === 0) return { pausedGapCount: 0, errors: [] as string[] };

    const errors: string[] = [];
    const byId = await this.flushBatch(due, now, errors, opts.maxGapMs);
    let pausedGapCount = 0;

    this.timers = this.timers.flatMap((t) => {
      const res = byId.get(t.taskId);
      if (!res || res.out.kind === 'noop' || res.out.kind === 'error') return [t];
      if (res.out.kind === 'missing') return [];
      if (res.out.kind === 'gap') pausedGapCount += 1;
      return [res.out.timer];
    });

    return { pausedGapCount, errors };
  }

  private async flushBatch(
    entries: readonly TimerEntry[],
    now: number,
    errors: string[],
    maxGapMs?: number,
  ) {
    const offset = await this.readDayOffset(errors);
    const prepared = entries.map((entry) => {
      const isGap =
        maxGapMs !== undefined &&
        entry.isRunning &&
        entry.lastFlushedAt !== null &&
        now - entry.lastFlushedAt > maxGapMs;
      const deltas = isGap ? {} : computeDeltas(entry, now, offset);
      const totalMs = isGap ? 0 : Object.values(deltas).reduce((s, v) => s + v, 0);
      return { entry, isGap, deltas, totalMs };
    });

    let taskById: Map<string, TaskSummary> | null = new Map();
    if (prepared.some((p) => !p.isGap && p.totalMs >= MIN_LOG_MS)) {
      try {
        // Fresh-read tasks immediately before merging so concurrent time edits are never clobbered.
        taskById = new Map((await this.gateway.getAllTasks()).map((t) => [t.id, t]));
      } catch (err) {
        errors.push(toErrorMessage(err));
        taskById = null;
      }
    }

    const results = await Promise.all(
      prepared.map((item) => this.flushPrepared(item, now, taskById, errors)),
    );
    return new Map(results.map((out, i) => [entries[i].taskId, { entry: entries[i], out }]));
  }

  private async flushPrepared(
    item: { entry: TimerEntry; isGap: boolean; deltas: Record<string, number>; totalMs: number },
    now: number,
    taskById: Map<string, TaskSummary> | null,
    errors: string[],
  ): Promise<{ kind: FlushKind; timer: TimerEntry; loggedMs: number }> {
    const { entry, isGap, deltas, totalMs } = item;
    if (isGap) return { kind: 'gap', loggedMs: 0, timer: { ...entry, isRunning: false, lastFlushedAt: null } };
    if (totalMs < MIN_LOG_MS) return { kind: 'noop', timer: entry, loggedMs: 0 };
    if (taskById === null) return { kind: 'error', timer: entry, loggedMs: 0 };

    const target = taskById.get(entry.taskId);
    if (!target) return { kind: 'missing', timer: entry, loggedMs: 0 };
    if ((target.subTaskIds?.length ?? 0) > 0) {
      errors.push(`"${entry.title}" gained subtasks and was paused so subtask totals stay accurate.`);
      return { kind: 'parent', timer: freeze(entry, now), loggedMs: 0 };
    }

    try {
      await this.gateway.updateTaskTime(entry.taskId, mergeDayDeltas(target.timeSpentOnDay, deltas));
      return {
        kind: 'logged',
        loggedMs: totalMs,
        timer: {
          ...entry,
          title: normalizeTitle(target.title),
          sessionFlushedMs: entry.sessionFlushedMs + totalMs,
          pendingMs: 0,
          lastFlushedAt: entry.isRunning ? now : null,
        },
      };
    } catch (err) {
      errors.push(toErrorMessage(err));
      return { kind: 'error', timer: entry, loggedMs: 0 };
    }
  }
}
