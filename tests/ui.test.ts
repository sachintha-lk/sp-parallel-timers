import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createTaskCatalog,
  formatCardMeta,
  formatSession,
  formatTimerSummary,
  matchTasks,
  orderTimers,
  pickerViewLabel,
  resolvePickerOptions,
  type PanelGateway,
} from '../src/ui';

const stubGateway = (overrides: Partial<PanelGateway> = {}): PanelGateway => ({
  getAllTasks: () => Promise.resolve([]),
  getContextTasks: () => Promise.resolve([]),
  getAllProjects: () => Promise.resolve(null),
  getActiveWorkContext: () => Promise.resolve(null),
  getDayContext: () => Promise.resolve(null),
  getSelectedTask: () => Promise.resolve(null),
  selectTask: () => Promise.resolve(),
  ...overrides,
});

test('suggestion heading names the view and keeps Today separate from project names', () => {
  const tasks = [{ id: 'a', title: 'Review code', projectId: 'side' }];
  const projects = [{ id: 'side', title: 'Side Project' }];
  assert.equal(pickerViewLabel({ type: 'PROJECT', id: 'side' }, tasks, projects), 'In this view · Side Project');
  assert.equal(pickerViewLabel({ type: 'TAG', id: 't', title: 'Focus' }, tasks, projects), 'In this view · Focus');
  assert.equal(pickerViewLabel({ type: 'TODAY', id: 'TODAY' }, tasks, projects), 'Today and overdue');
  assert.equal(pickerViewLabel({ type: 'TAG', id: 't' }, tasks, projects), 'In this view');
});

test('older panels show a shared project name only when all context tasks belong to it', () => {
  const tasks = [{ id: 'a', title: 'Review code', projectId: 'side' }];
  const projects = [{ id: 'side', title: 'Side Project' }];
  assert.equal(pickerViewLabel(null, tasks, projects), 'In this view · Side Project');
  assert.equal(pickerViewLabel(null, tasks, null), 'In this view');
  assert.equal(pickerViewLabel(null, [], projects), 'In this view');
  const other = { id: 'b', title: 'Test webhook', projectId: 'billing' };
  assert.equal(pickerViewLabel(null, [...tasks, other], projects), 'In this view');
});

test('createTaskCatalog loads all tasks, context tasks, projects, and activeProjectId', async () => {
  const catalog = createTaskCatalog(
    stubGateway({
      getAllTasks: () =>
        Promise.resolve([
          { id: 't1', title: 'Trackable', projectId: 'p1', isDone: false, subTaskIds: [] },
          { id: 't2', title: 'Done', projectId: 'p1', isDone: true, subTaskIds: [] },
        ]),
      getContextTasks: () =>
        Promise.resolve([
          { id: 't1', title: 'Trackable', projectId: 'p1', isDone: false, subTaskIds: [] },
        ]),
      getAllProjects: () => Promise.resolve([{ id: 'p1', title: 'Work' }]),
      getActiveWorkContext: () => Promise.resolve({ id: 'p1', type: 'PROJECT' }),
    }),
  );

  await catalog.refresh();
  await catalog.loadProjects();
  const snap = catalog.snapshot();
  assert.deepEqual(snap.tasks.map((t) => t.id), ['t1']);
  assert.deepEqual(snap.contextTasks.map((t) => t.id), ['t1']);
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

  await catalog.refresh();
  assert.deepEqual(catalog.snapshot().contextTasks.map((t) => t.id), ['ctx-task']);
  const cardTask = catalog.findCardTask('other-proj');
  assert.equal(cardTask?.title, 'Project A Task');
  assert.equal(cardTask?.timeEstimate, 1_800_000);
});

test('createTaskCatalog includes overdue tasks and flattened subtasks in Today suggestions', async () => {
  const overdueSub = { id: 'ov-sub', title: 'Overdue subtask', projectId: 'p1' };
  const catalog = createTaskCatalog(
    stubGateway({
      getActiveWorkContext: () => Promise.resolve({ id: 'TODAY', type: 'TODAY' }),
      getDayContext: () => Promise.resolve({ todayStr: '2026-12-21', startOfNextDayDiffMs: 0 }),
      getContextTasks: () =>
        Promise.resolve([
          {
            id: 'today-parent',
            title: 'Today parent',
            subTaskIds: ['today-sub'],
            subTasks: [{ id: 'today-sub', title: 'Today subtask', projectId: 'p2' }],
          },
        ]),
      getAllTasks: () =>
        Promise.resolve([
          { id: 'today-parent', title: 'Today parent', subTaskIds: ['today-sub'] },
          { id: 'today-sub', title: 'Today subtask', projectId: 'p2' },
          { id: 'ov-later', title: 'Overdue Dec 20', projectId: 'p1', dueDay: '2026-12-20' },
          { id: 'ov-early', title: 'Overdue Dec 16', projectId: 'p2', dueDay: '2026-12-16' },
          { id: 'ov-parent', title: 'Overdue parent', projectId: 'p1', dueDay: '2026-12-18', subTaskIds: ['ov-sub'] },
          overdueSub,
          { id: 'future', title: 'Tomorrow', projectId: 'p1', dueDay: '2026-12-22' },
        ]),
    }),
  );

  await catalog.refresh();
  assert.deepEqual(
    catalog.snapshot().contextTasks.map((t) => t.id),
    ['today-sub', 'ov-early', 'ov-sub', 'ov-later'],
  );
});

test('resolvePickerOptions suggests current view with project labels outside single projects and searches everywhere', () => {
  const projects = [
    { id: 'p1', title: 'Work', theme: { primary: '#ffeb3b' } },
    { id: 'p2', title: 'Personal' },
    { id: 'INBOX_PROJECT', title: 'Inbox' },
  ];
  const ctx = { id: 'ctx', title: 'Write spec', projectId: 'p1' };
  const other = { id: 'other', title: 'Write tests', projectId: 'p2' };
  const inbox = { id: 'inb', title: 'Write notes', projectId: 'INBOX_PROJECT' };

  const projectSuggestions = resolvePickerOptions({
    allTasks: [ctx, other, inbox],
    contextTasks: [ctx],
    projects,
    activeProjectId: 'p1',
    isSingleProjectView: true,
    timerIds: [],
    search: '',
  });
  assert.deepEqual(projectSuggestions.options, [{ task: ctx, project: '', color: '#ffeb3b' }]);
  assert.equal(projectSuggestions.hint, '');

  const todaySuggestions = resolvePickerOptions({
    allTasks: [ctx, other, inbox],
    contextTasks: [ctx, inbox],
    projects,
    activeProjectId: null,
    isSingleProjectView: false,
    timerIds: [],
    search: '',
  });
  assert.deepEqual(todaySuggestions.options, [
    { task: ctx, project: 'Work', color: '#ffeb3b' },
    { task: inbox, project: 'Inbox', color: undefined },
  ]);

  const searchResults = resolvePickerOptions({
    allTasks: [other, inbox, ctx],
    contextTasks: [ctx],
    projects,
    activeProjectId: 'p1',
    isSingleProjectView: true,
    timerIds: [],
    search: 'write',
  });
  assert.deepEqual(searchResults.options, [
    { task: ctx, project: 'Work', color: '#ffeb3b' },
    { task: other, project: 'Personal', color: undefined },
    { task: inbox, project: 'Inbox', color: undefined },
  ]);

  const byProject = resolvePickerOptions({
    allTasks: [other, inbox, ctx],
    contextTasks: [ctx],
    projects,
    activeProjectId: 'p1',
    isSingleProjectView: true,
    timerIds: [],
    search: 'personal',
  });
  assert.deepEqual(byProject.options, [{ task: other, project: 'Personal', color: undefined }]);

  const emptyContext = resolvePickerOptions({
    allTasks: [other],
    contextTasks: [],
    projects,
    activeProjectId: 'p1',
    isSingleProjectView: true,
    timerIds: [],
    search: '',
  });
  assert.equal(emptyContext.hint, 'No tasks in this view. Type to search all tasks.');
});

test('an open picker detects missed project and tag switches without reloading unchanged tasks', async () => {
  let view = { type: 'PROJECT' as 'PROJECT' | 'TAG', id: 'a' };
  let reads = 0;
  const catalog = createTaskCatalog(stubGateway({
    getActiveWorkContext: async () => view,
    getContextTasks: async () => {
      reads++;
      return [{ id: view.id, title: view.type }];
    },
  }));

  await catalog.refresh();
  assert.equal(await catalog.hasContextChanged(), false);
  assert.equal(reads, 1);
  view = { type: 'PROJECT', id: 'b' };
  assert.equal(await catalog.hasContextChanged(), true);
  await catalog.refresh();
  assert.equal(catalog.snapshot().contextTasks[0].id, 'b');
  assert.equal(await catalog.hasContextChanged(), false);
  view = { type: 'TAG', id: 'b' };
  assert.equal(await catalog.hasContextChanged(), true);
});

test('without a context API the picker detects a switch to an empty list', async () => {
  let tasks = [{ id: 'a', title: 'Today' }];
  const catalog = createTaskCatalog(stubGateway({ getContextTasks: async () => tasks }));
  await catalog.refresh();
  assert.equal(await catalog.hasContextChanged(), false);
  tasks = [];
  assert.equal(await catalog.hasContextChanged(), true);
});

test('timer summary reports each nonempty state even when the list is mixed', () => {
  assert.equal(formatTimerSummary(2, 0), '2 running');
  assert.equal(formatTimerSummary(1, 2), '1 running · 2 paused');
  assert.equal(formatTimerSummary(0, 2), '2 paused');
});

test('session clocks keep hours visible across the hour boundary', () => {
  assert.equal(formatSession(38_000), '00:00:38');
  assert.equal(formatSession(3_599_999), '00:59:59');
  assert.equal(formatSession(3_600_000), '01:00:00');
});

test('task progress includes pending time and distinguishes missing and exceeded estimates', () => {
  const timer = {
    taskId: 't1',
    title: 'Build feature',
    isRunning: true,
    lastFlushedAt: 10_000,
    sessionFlushedMs: 60_000,
    pendingMs: 0,
  };
  const task = { id: 't1', title: 'Build feature', timeSpent: 600_000 };
  assert.deepEqual(formatCardMeta(timer, 25_000, { ...task, timeEstimate: 1_800_000 }), {
    text: '10m / 30m estimated', balance: '19m left', progress: 615 / 1800,
  });
  assert.deepEqual(formatCardMeta(timer, 25_000, task), { text: '10m tracked', balance: '', progress: null });
  assert.deepEqual(formatCardMeta(timer, 10_000, { ...task, timeEstimate: 600_000 }), {
    text: '10m / 10m estimated', balance: 'On estimate', progress: 1,
  });
  assert.deepEqual(formatCardMeta(timer, 25_000, { ...task, timeEstimate: 600_000 }), {
    text: '10m / 10m estimated', balance: '15s over', progress: 615 / 600,
  });
});

test('task search trims and ignores case, skips tracked tasks and preserves source order', () => {
  const tasks = ['Write notes', 'Write code', 'Rewrite draft'].map((title, id) => ({ title, id: String(id) }));
  assert.deepEqual(matchTasks(tasks, ['1'], ' WRITE ').matches, [tasks[0], tasks[2]]);
  assert.deepEqual(matchTasks(tasks, [], ' ').matches, tasks);
});

test('picker distinguishes empty views, tracked tasks and unmatched searches', () => {
  const tasks = [{ title: 'Review', id: 'a' }];
  assert.equal(matchTasks([], [], '').hint, 'No open tasks without subtasks.');
  assert.equal(matchTasks(tasks, ['a'], '').hint, 'All available tasks have timers.');
  assert.deepEqual(matchTasks(tasks, [], 'other'), { matches: [], hint: 'No matches. Try another title.' });
});

test('orderTimers preserves custom order, drops removed timers, and appends new ones', () => {
  const make = (id: string) => ({
    taskId: id, title: id, isRunning: false, lastFlushedAt: null, sessionFlushedMs: 0, pendingMs: 0,
  });
  const timers = [make('a'), make('b'), make('c')];
  assert.deepEqual(
    orderTimers(timers, ['c', 'gone', 'a']).map((t) => t.taskId),
    ['c', 'a', 'b'],
  );
  assert.deepEqual(orderTimers(timers, []).map((t) => t.taskId), ['a', 'b', 'c']);
});

test('non-TODAY contexts do not pull in overdue tasks', async () => {
  const catalog = createTaskCatalog(
    stubGateway({
      getActiveWorkContext: () => Promise.resolve({ id: 'p1', type: 'PROJECT', title: 'Work' }),
      getDayContext: () => Promise.resolve({ todayStr: '2026-12-21', startOfNextDayDiffMs: 0 }),
      getContextTasks: () => Promise.resolve([{ id: 'in-p1', title: 'Project task', projectId: 'p1' }]),
      getAllTasks: () =>
        Promise.resolve([
          { id: 'in-p1', title: 'Project task', projectId: 'p1' },
          { id: 'ov', title: 'Overdue elsewhere', projectId: 'p2', dueDay: '2026-12-20' },
        ]),
    }),
  );

  await catalog.refresh();
  assert.deepEqual(catalog.snapshot().contextTasks.map((t) => t.id), ['in-p1']);
});

test('a stale failed refresh is ignored after a newer refresh succeeds', async () => {
  let rejectFirst!: (err: Error) => void;
  let calls = 0;
  const catalog = createTaskCatalog(
    stubGateway({
      getContextTasks: () => {
        calls += 1;
        if (calls === 1) return new Promise((_, reject) => { rejectFirst = reject; });
        return Promise.resolve([{ id: 't2', title: 'Inbox task' }]);
      },
      getAllTasks: () => Promise.resolve([{ id: 't2', title: 'Inbox task' }]),
    }),
  );

  const first = catalog.refresh();
  const second = await catalog.refresh();
  assert.equal(second.applied, true);
  rejectFirst(new Error('stale failure'));
  assert.deepEqual(await first, { applied: false, contextChanged: false });
  assert.deepEqual(catalog.snapshot().contextTasks.map((t) => t.id), ['t2']);
});
