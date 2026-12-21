import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BACKGROUND_FLUSH_INTERVAL_MS,
  HostController,
  type HostGateway,
  type HostIntervalScheduler,
} from '../src/host';
import type { SnackAction, SnackType, TaskSummary } from '../src/shared';

const createHarness = (opts: {
  tasks: TaskSummary[];
  focusedTask?: TaskSummary | null;
  selectedTask?: TaskSummary | null;
}) => {
  const tasks = new Map(opts.tasks.map((t) => [t.id, { ...t }]));
  let openPanelCalls = 0;
  const snacks: { msg: string; type?: SnackType; action?: SnackAction }[] = [];
  const updateCalls: { taskId: string; timeSpentOnDay: Record<string, number> }[] = [];

  let nextId = 1;
  const intervals = new Map<number, { fn: () => void; ms: number; cleared: boolean }>();
  const scheduler: HostIntervalScheduler = {
    setInterval: (fn, ms) => {
      const id = nextId++;
      intervals.set(id, { fn, ms, cleared: false });
      return id as unknown as ReturnType<typeof setInterval>;
    },
    clearInterval: (h) => {
      const job = intervals.get(h as unknown as number);
      if (job) job.cleared = true;
    },
  };

  const gateway: HostGateway = {
    getAllTasks: () => Promise.resolve([...tasks.values()].map((t) => ({ ...t }))),
    getFocusedTask: () => Promise.resolve(opts.focusedTask ?? null),
    getSelectedTask: () => Promise.resolve(opts.selectedTask ?? null),
    getDayContext: () => Promise.resolve({ todayStr: '2026-12-20', startOfNextDayDiffMs: 0 }),
    updateTaskTime: (taskId, update) => {
      updateCalls.push({ taskId, timeSpentOnDay: update.timeSpentOnDay });
      const existing = tasks.get(taskId);
      if (existing) tasks.set(taskId, { ...existing, timeSpentOnDay: update.timeSpentOnDay });
      return Promise.resolve();
    },
    openPanel: () => {
      openPanelCalls += 1;
    },
    notify: (msg, type, action) => {
      snacks.push({ msg, type, action });
    },
  };

  return {
    controller: new HostController(gateway, scheduler),
    tasks,
    snacks,
    updateCalls,
    intervals,
    getOpenPanelCalls: () => openPanelCalls,
  };
};

test('backgroundFlush logs active timers, prunes deleted tasks, and pauses newly parented tasks', async () => {
  const h = createHarness({
    tasks: [
      { id: 't1', title: 'Alpha', timeSpentOnDay: {} },
      { id: 't2', title: 'Deleted later', timeSpentOnDay: {} },
      { id: 't3', title: 'Gains subtasks', timeSpentOnDay: {} },
    ],
  });

  await h.controller.handleCommand({ type: 'start', task: { id: 't1', title: 'Alpha' } });
  await h.controller.handleCommand({ type: 'start', task: { id: 't2', title: 'Deleted later' } });
  await h.controller.handleCommand({ type: 'start', task: { id: 't3', title: 'Gains subtasks' } });

  h.tasks.delete('t2');
  h.tasks.set('t3', { id: 't3', title: 'Gains subtasks', subTaskIds: ['c1'], timeSpentOnDay: {} });

  await h.controller.backgroundFlush(0, Date.now() + 5_000);
  const state = await h.controller.handleCommand({ type: 'getState' });
  assert.equal(h.updateCalls.length, 1);
  assert.equal(h.updateCalls[0].taskId, 't1');
  assert.deepEqual(
    state.timers.map((t) => ({ id: t.taskId, isRunning: t.isRunning })),
    [
      { id: 't1', isRunning: true },
      { id: 't3', isRunning: false },
    ],
  );
  assert.match(state.error, /gained subtasks/);
});

test('backgroundFlush auto-pauses >10m idle gaps without logging sleep time', async () => {
  const h = createHarness({
    tasks: [{ id: 't1', title: 'Overnight', timeSpentOnDay: {} }],
  });

  await h.controller.handleCommand({ type: 'start', task: { id: 't1', title: 'Overnight' } });
  await h.controller.backgroundFlush(60_000, Date.now() + 10 * 60 * 60 * 1000);

  const state = await h.controller.handleCommand({ type: 'getState' });
  assert.equal(h.updateCalls.length, 0);
  assert.equal(state.timers[0].isRunning, false);
  assert.equal(state.timers[0].lastFlushedAt, null);
  assert.equal(h.snacks[0].action?.label, 'Open panel');
});

test('stopAllTimers reports SUCCESS (not <1s tracked) when stopping paused timers that already logged time', async () => {
  const h = createHarness({
    tasks: [{ id: 't1', title: 'Paused work', timeSpentOnDay: {} }],
  });

  await h.controller.handleCommand({ type: 'start', task: { id: 't1', title: 'Paused work' } });
  await h.controller.backgroundFlush(0, Date.now() + 5_000);
  await h.controller.handleCommand({ type: 'pause', taskId: 't1' });

  h.snacks.length = 0;
  await h.controller.stopAllTimers();
  assert.equal(h.snacks.length, 1);
  assert.equal(h.snacks[0].type, 'SUCCESS');
  assert.match(h.snacks[0].msg, /Stopped and logged 1 timer/);
});

test('context menu, shortcuts, taskComplete, message bridge, and dispose behave as expected', async () => {
  const focused: TaskSummary = { id: 'f1', title: 'Focused', isDone: false, subTaskIds: [] };
  const selected: TaskSummary = { id: 's1', title: 'Selected', isDone: false, subTaskIds: [] };
  const h = createHarness({
    tasks: [
      focused,
      selected,
      { id: 'done', title: 'Done', isDone: true },
      { id: 'parent', title: 'Parent', subTaskIds: ['c1'] },
    ],
    focusedTask: focused,
    selectedTask: selected,
  });

  h.controller.initialize();
  await h.controller.startFromContextMenu('done');
  await h.controller.startFromContextMenu('parent');
  assert.equal((await h.controller.handleMessage({ type: 'getState' })).timers.length, 0);

  await h.controller.startFromContextMenu('s1');
  h.snacks[2].action?.onClick();
  assert.equal(h.getOpenPanelCalls(), 1);

  await h.controller.toggleCurrentTask();
  assert.equal((await h.controller.handleMessage({ type: 'getState' })).timers.length, 2);

  await h.controller.handleTaskComplete('s1');
  assert.equal((await h.controller.handleMessage({ type: 'getState' })).timers.length, 1);

  const paused = await h.controller.handleMessage({ type: 'pause', taskId: 'f1' });
  assert.equal(paused.timers[0].isRunning, false);

  const resumed = await h.controller.handleMessage({ type: 'resume', taskId: 'f1' });
  assert.equal(resumed.timers[0].isRunning, true);

  await h.controller.stopAllTimers();
  assert.equal((await h.controller.handleMessage({ type: 'getState' })).timers.length, 0);

  await assert.rejects(() => h.controller.handleMessage({ type: 'nope' }), /Unknown/);
  await assert.rejects(() => h.controller.handleMessage(null), /Unknown/);

  h.controller.dispose();
  assert.equal([...h.intervals.values()][0].ms, BACKGROUND_FLUSH_INTERVAL_MS);
  assert.equal([...h.intervals.values()][0].cleared, true);
});

test('stop removes a timer whose task gained subtasks even with unflushed time', async () => {
  const h = createHarness({ tasks: [{ id: 'p1', title: 'Became parent', subTaskIds: [] }] });
  const realNow = Date.now;
  let now = 1_000_000;
  Date.now = () => now;
  try {
    await h.controller.handleCommand({ type: 'start', task: { id: 'p1', title: 'Became parent' } });
    h.tasks.set('p1', { id: 'p1', title: 'Became parent', subTaskIds: ['sub1'] });
    now += 5_000;

    const stopped = await h.controller.handleCommand({ type: 'stop', taskId: 'p1' });
    assert.equal(stopped.timers.length, 0);
    assert.match(stopped.error, /gained subtasks/);
  } finally {
    Date.now = realNow;
  }
});

test('pause across logical midnight splits elapsed time across both days', async () => {
  const h = createHarness({ tasks: [{ id: 't1', title: 'Overnight', timeSpentOnDay: {} }] });
  const realNow = Date.now;
  let now = new Date(2026, 11, 20, 23, 59, 40).getTime();
  Date.now = () => now;
  try {
    await h.controller.handleCommand({ type: 'start', task: { id: 't1', title: 'Overnight' } });
    now = new Date(2026, 11, 21, 0, 0, 20).getTime();
    await h.controller.handleCommand({ type: 'pause', taskId: 't1' });

    assert.deepEqual(h.tasks.get('t1')?.timeSpentOnDay, {
      '2026-12-20': 20_000,
      '2026-12-21': 20_000,
    });
  } finally {
    Date.now = realNow;
  }
});
