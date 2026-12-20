import assert from 'node:assert/strict';
import test from 'node:test';
import { createTaskCatalog, formatCardMeta, type PanelGateway } from '../src/ui';

const stubGateway = (overrides: Partial<PanelGateway> = {}): PanelGateway => ({
  getAllTasks: () => Promise.resolve([]),
  getContextTasks: () => Promise.resolve([]),
  getAllProjects: () => Promise.resolve(null),
  getActiveWorkContext: () => Promise.resolve(null),
  getSelectedTask: () => Promise.resolve(null),
  selectTask: () => Promise.resolve(),
  ...overrides,
});

test('createTaskCatalog loads projects and activeProjectId when showAll is enabled', async () => {
  const catalog = createTaskCatalog(
    stubGateway({
      getAllTasks: () =>
        Promise.resolve([
          { id: 't1', title: 'Trackable', projectId: 'p1', isDone: false, subTaskIds: [] },
          { id: 't2', title: 'Done', projectId: 'p1', isDone: true, subTaskIds: [] },
        ]),
      getAllProjects: () => Promise.resolve([{ id: 'p1', title: 'Work' }]),
      getActiveWorkContext: () => Promise.resolve({ id: 'p1', type: 'PROJECT' }),
    }),
  );

  await catalog.refresh(true);
  const snap = catalog.snapshot();
  assert.deepEqual(
    snap.tasks.map((t) => t.id),
    ['t1'],
  );
  assert.deepEqual(snap.projects, [{ id: 'p1', title: 'Work' }]);
  assert.equal(snap.activeProjectId, 'p1');
});

test('createTaskCatalog preserves card metadata for running timers outside the active context', async () => {
  const catalog = createTaskCatalog(
    stubGateway({
      getContextTasks: () => Promise.resolve([{ id: 'ctx-task', title: 'In Today' }]),
      getAllTasks: () =>
        Promise.resolve([
          { id: 'ctx-task', title: 'In Today' },
          { id: 'other-proj', title: 'Project A Task', projectId: 'p1', timeSpent: 600_000, timeEstimate: 1_800_000 },
        ]),
      getAllProjects: () => Promise.resolve([{ id: 'p1', title: 'Project A' }]),
    }),
  );

  await catalog.refresh(false, ['other-proj']);
  assert.deepEqual(
    catalog.snapshot().tasks.map((t) => t.id),
    ['ctx-task'],
  );
  const cardTask = catalog.findCardTask('other-proj');
  assert.equal(cardTask?.title, 'Project A Task');
  assert.equal(cardTask?.timeEstimate, 1_800_000);
});

test('formatCardMeta shows task total/estimate, project name, and scheduled time cleanly', () => {
  const timer = {
    taskId: 't1',
    title: 'Build feature',
    isRunning: true,
    lastFlushedAt: 10_000,
    sessionFlushedMs: 60_000,
    pendingMs: 0,
  };
  const scheduled = new Date(2026, 11, 20, 14, 30, 0).getTime();

  assert.equal(
    formatCardMeta(
      timer,
      25_000,
      { id: 't1', title: 'Build feature', timeSpent: 600_000, timeEstimate: 1_800_000, dueWithTime: scheduled },
      'Work',
    ),
    '10:15 / 30:00 · Work · 14:30',
  );

  assert.equal(
    formatCardMeta(timer, 25_000, { id: 't1', title: 'Build feature', timeSpent: 600_000 }),
    'Total 10:15',
  );
});
