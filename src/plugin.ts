import type { PluginAPI as PluginAPIType } from '@super-productivity/plugin-api';
import { HostController, type HostGateway } from './host';
import {
  getLogicalDayKey,
  getPluginHooks,
  openPluginPanel,
  registerHookIfSupported,
  safeOpt,
  showPluginSnack,
} from './shared';

declare const PluginAPI: PluginAPIType;

const gateway: HostGateway = {
  getAllTasks: () => PluginAPI.getTasks(),
  getSelectedTask: () =>
    safeOpt(typeof PluginAPI.getSelectedTask === 'function', () => PluginAPI.getSelectedTask(), 'getSelectedTask'),
  getFocusedTask: () =>
    safeOpt(typeof PluginAPI.getFocusedTask === 'function', () => PluginAPI.getFocusedTask(), 'getFocusedTask'),
  getDayContext: async () =>
    typeof PluginAPI.getDayContext === 'function'
      ? PluginAPI.getDayContext()
      : { todayStr: getLogicalDayKey(Date.now(), 0), startOfNextDayDiffMs: 0 },
  updateTaskTime: (taskId, update) => PluginAPI.updateTask(taskId, update),
  openPanel: openPluginPanel,
  notify: showPluginSnack,
};

const host = new HostController(gateway);

const bootstrap = (): void => {
  PluginAPI.registerTaskContextMenuEntry?.({
    id: 'start-parallel-timer',
    label: 'Start parallel timer',
    icon: 'timer',
    onClick: ({ taskId }) => void host.startFromContextMenu(taskId),
  });

  if (typeof PluginAPI.registerShortcut === 'function') {
    PluginAPI.registerShortcut({ id: 'open-panel', label: 'Open Parallel Timers panel', onExec: openPluginPanel });
    PluginAPI.registerShortcut({
      id: 'toggle-task-timer',
      label: 'Toggle parallel timer for current task',
      onExec: () => void host.toggleCurrentTask(),
    });
    PluginAPI.registerShortcut({
      id: 'stop-all-timers',
      label: 'Stop and log all parallel timers',
      onExec: () => void host.stopAllTimers(),
    });
  }

  PluginAPI.onMessage?.((msg) => host.handleMessage(msg));

  const hooks = getPluginHooks();
  registerHookIfSupported(hooks.FINISH_DAY, () => host.backgroundFlush(0));
  registerHookIfSupported(hooks.TASK_COMPLETE, (p) => {
    const taskId = typeof (p as { taskId?: unknown } | null)?.taskId === 'string'
      ? (p as { taskId: string }).taskId
      : '';
    void host.handleTaskComplete(taskId);
  });

  PluginAPI.onUnload?.(() => host.dispose());
  host.initialize();
};

if (typeof PluginAPI.onReady === 'function') PluginAPI.onReady(bootstrap);
else bootstrap();
