import assert from 'node:assert/strict';
import test from 'node:test';
import {
  INBOX_PROJECT_ID,
  NO_PROJECT_KEY,
  collectTrackableTasks,
  filterTrackableTasks,
  formatDuration,
  getLogicalDayKey,
  groupTasksByProject,
  isTaskOverdue,
  mergeDayDeltas,
  splitIntervalByDay,
  type ProjectSummary,
  type TaskSummary,
} from '../src/shared';

test('formatDuration renders mm:ss under an hour and hh:mm:ss above', () => {
  assert.equal(formatDuration(0), '00:00');
  assert.equal(formatDuration(65_000), '01:05');
  assert.equal(formatDuration(3_723_000), '01:02:03');
  assert.equal(formatDuration(-5_000), '00:00');
});

test('getLogicalDayKey honors startOfNextDayDiffMs offset', () => {
  const twoAm = new Date(2026, 11, 20, 2, 0, 0).getTime();
  assert.equal(getLogicalDayKey(twoAm, 0), '2026-12-20');
  assert.equal(getLogicalDayKey(twoAm, 4 * 60 * 60 * 1000), '2026-12-19');
});

test('splitIntervalByDay splits an overnight interval across logical days', () => {
  const start = new Date(2026, 11, 20, 23, 30, 0).getTime();
  const end = new Date(2026, 11, 21, 1, 15, 0).getTime();
  assert.deepEqual(splitIntervalByDay(start, end, 0), {
    '2026-12-20': 30 * 60 * 1000,
    '2026-12-21': 75 * 60 * 1000,
  });
});

test('mergeDayDeltas preserves existing time and recomputes total', () => {
  assert.deepEqual(
    mergeDayDeltas(
      { '2026-12-19': 10_000, '2026-12-20': 20_000 },
      { '2026-12-20': 5_000, '2026-12-21': 3_000 },
    ),
    {
      timeSpentOnDay: { '2026-12-19': 10_000, '2026-12-20': 25_000, '2026-12-21': 3_000 },
      timeSpent: 38_000,
    },
  );
});

test('filterTrackableTasks excludes done tasks and parents with subtasks', () => {
  const filtered = filterTrackableTasks([
    { id: '1', title: 'Leaf task', isDone: false, subTaskIds: [] },
    { id: '2', title: 'Done task', isDone: true },
    { id: '3', title: 'Parent task', isDone: false, subTaskIds: ['4'] },
    { id: '4', title: 'Subtask', isDone: false },
  ]);
  assert.deepEqual(
    filtered.map((t) => t.id),
    ['1', '4'],
  );
});

test('collectTrackableTasks flattens nested and mapped subtasks while skipping done, parents, and cycles', () => {
  const leaf = { id: 'leaf', title: 'Leaf', subTaskIds: [] };
  const nestedSub = { id: 'sub-nested', title: 'Nested sub' };
  const doneSub = { id: 'sub-done', title: 'Done sub', isDone: true };
  const mappedSub = { id: 'sub-mapped', title: 'Mapped sub' };
  const parentNested = {
    id: 'p-nested',
    title: 'Parent nested',
    subTaskIds: ['sub-nested', 'sub-done'],
    subTasks: [nestedSub, doneSub],
  };
  const parentMapped = { id: 'p-mapped', title: 'Parent mapped', subTaskIds: ['sub-mapped'] };
  const cycleA = { id: 'ca', title: 'Cycle A', subTaskIds: ['cb'] };
  const cycleB = { id: 'cb', title: 'Cycle B', subTaskIds: ['ca'] };
  const byId = new Map([
    [mappedSub.id, mappedSub],
    [cycleA.id, cycleA],
    [cycleB.id, cycleB],
  ]);

  assert.deepEqual(
    collectTrackableTasks([leaf, parentNested, parentMapped, cycleA], byId).map((t) => t.id),
    ['leaf', 'sub-nested', 'sub-mapped'],
  );
});

test('isTaskOverdue honors dueWithTime priority, day offset, and dueDay', () => {
  const day = { todayStr: '2026-12-21', startOfNextDayDiffMs: 4 * 60 * 60 * 1000 };
  const earlyToday = new Date(2026, 11, 21, 2, 0, 0).getTime(); // still logical 2026-12-20
  const afterRollover = new Date(2026, 11, 21, 5, 0, 0).getTime(); // logical 2026-12-21

  assert.equal(isTaskOverdue({ id: '1', title: 'Old day', dueDay: '2026-12-20' }, day), true);
  assert.equal(isTaskOverdue({ id: '2', title: 'Today', dueDay: '2026-12-21' }, day), false);
  assert.equal(isTaskOverdue({ id: '3', title: 'Done old', dueDay: '2026-12-20', isDone: true }, day), false);
  assert.equal(isTaskOverdue({ id: '4', title: 'Before rollover', dueWithTime: earlyToday }, day), true);
  assert.equal(
    isTaskOverdue({ id: '5', title: 'Time wins over legacy dueDay', dueDay: '2026-12-20', dueWithTime: afterRollover }, day),
    false,
  );
  assert.equal(isTaskOverdue({ id: '6', title: 'Invalid dueDay', dueDay: 'not-a-date' }, day), false);
});

test('groupTasksByProject orders active project first, others alphabetically, Inbox and No Project last', () => {
  const projects: ProjectSummary[] = [
    { id: INBOX_PROJECT_ID, title: 'Inbox' },
    { id: 'p-work', title: 'Work' },
    { id: 'p-alpha', title: 'alpha' },
    { id: 'p-personal', title: 'Personal' },
    { id: 'p-blank', title: '   ' },
  ];
  const tasks: TaskSummary[] = [
    { id: 't1', title: 'Loose', projectId: null },
    { id: 't2', title: 'Inbox', projectId: INBOX_PROJECT_ID },
    { id: 't3', title: 'Personal', projectId: 'p-personal' },
    { id: 't4', title: 'Work', projectId: 'p-work' },
    { id: 't5', title: 'Alpha', projectId: 'p-alpha' },
    { id: 't6', title: 'Unknown', projectId: 'unknown' },
    { id: 't7', title: 'Blank', projectId: 'p-blank' },
  ];

  const groups = groupTasksByProject(tasks, projects, 'p-work');
  assert.deepEqual(
    groups.map((g) => ({ key: g.key, label: g.label, ids: g.tasks.map((t) => t.id) })),
    [
      { key: 'p-work', label: 'Work', ids: ['t4'] },
      { key: 'p-alpha', label: 'alpha', ids: ['t5'] },
      { key: 'p-personal', label: 'Personal', ids: ['t3'] },
      { key: 'p-blank', label: 'Untitled project', ids: ['t7'] },
      { key: INBOX_PROJECT_ID, label: 'Inbox', ids: ['t2'] },
      { key: NO_PROJECT_KEY, label: 'No Project', ids: ['t1', 't6'] },
    ],
  );
});
