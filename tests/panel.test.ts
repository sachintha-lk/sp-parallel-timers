import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

// Run inside the real panel. Browsers discard a click if a refresh detaches
// the pressed element before pointerup, even if its replacement looks identical.
async function checkPanel() {
  const task = { id: 'a', title: 'Review code', timeSpent: 0, timeEstimate: 60000, projectId: 'work' };
  const available = [task, { id: 'c', title: 'Send notes' }];
  let refresh: () => void;
  let releaseProjects: () => void;
  const projects = new Promise<void>((resolve) => { releaseProjects = resolve; });
  Object.assign(window, { PluginAPI: {
    Hooks: { DATA_CHANGED: 'dataChanged' },
    registerHook: (_name: string, handler: () => void) => { refresh = handler; },
    getTasks: async () => available,
    getCurrentContextTasks: async () => available,
    getAllProjects: async () => { await projects; return [{ id: 'work', title: 'Work' }]; },
  } });
  let timers: object[] = [];
  window.addEventListener('message', ({ data }) => {
    if (data.type !== 'PLUGIN_MESSAGE') return;
    const type = data.message.type;
    if (type === 'stopAll') timers = [];
    if (type === 'start' || type === 'pause') {
      timers = [{ taskId: task.id, title: task.title, isRunning: type === 'start',
        lastFlushedAt: Date.now(), sessionFlushedMs: 0, pendingMs: 0 }];
    }
    window.postMessage({ type: 'PLUGIN_MESSAGE_RESPONSE', messageId: data.messageId, result: { timers, error: '' } }, '*');
  });

  try {
  const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
  const waitFor = async <T>(read: () => T | null | false | undefined): Promise<T> => {
    for (let i = 0; i < 100; i += 1) {
      const value = read();
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('Timed out waiting for panel state');
  };
  await waitFor(() => document.querySelector<HTMLElement>('[role="option"]'));
  const search = document.querySelector<HTMLInputElement>('[role="combobox"]')!;
  const suggestionsVisible = () => search.getAttribute('aria-expanded') === 'true'
    && !!document.querySelector('[role="option"]')?.getClientRects().length;
  const emptyList = suggestionsVisible();
  document.querySelector<HTMLElement>('[role="option"]')!.click();
  const pauseBtn = await waitFor(() => {
    const btn = document.querySelector<HTMLButtonElement>('button[title="Pause"]');
    return btn && !btn.disabled ? btn : null;
  });
  const ready = pauseBtn.disabled === false;
  releaseProjects!();
  await waitFor(() => document.body.innerText.includes('Work'));
  const pause = document.querySelector<HTMLButtonElement>('button[title="Pause"]')!;
  const hiddenAfterStart = !suggestionsVisible();
  const initialTop = pause.getBoundingClientRect().top;
  search.click();
  const dropdown = suggestionsVisible() && pause.getBoundingClientRect().top === initialTop;
  search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  const escaped = !suggestionsVisible();
  search.click();
  pause.focus();
  const hiddenOnBlur = !suggestionsVisible();
  const toggle = () => document.querySelector<HTMLButtonElement>('[aria-label="Time details for Review code"]')!;
  const all = document.querySelector<HTMLButtonElement>('[aria-controls="timersList"]')!;
  const visibleDetails = () => Array.from(document.querySelectorAll<HTMLButtonElement>('[aria-label^="Time details for "]'))
    .filter((button) => document.getElementById(button.getAttribute('aria-controls')!)!.getClientRects().length > 0)
    .map((button) => button.getAttribute('aria-label'));
  const collapsed = toggle().getAttribute('aria-expanded') === 'false' && !visibleDetails().length
    && document.body.innerText.includes('Work') && !document.body.innerText.includes('estimated');
  toggle().click();
  const expanded = document.body.innerText.includes('1m estimated') && document.body.innerText.includes('left');
  pause.focus();
  task.timeSpent = 10000;
  refresh!();
  await settle();
  const connected = document.activeElement === pause;
  pause.click();
  await settle();
  const canResume = !!document.querySelector('button[title="Resume"]');
  timers.push({ taskId: 'b', title: 'Plan tests', isRunning: false,
    lastFlushedAt: null, sessionFlushedMs: 0, pendingMs: 5000 });
  refresh!();
  await settle();
  const afterPause = visibleDetails();
  all.click();
  const afterExpandAll = visibleDetails();
  all.click();
  const afterCollapseAll = visibleDetails();
  toggle().click();
  const afterToggle = visibleDetails();
  const more = document.querySelector<HTMLButtonElement>('[aria-label="More timer actions"]')!;
  const stopAll = document.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!;
  const stopHidden = !stopAll.getClientRects().length;
  more.click();
  const stopVisible = !!stopAll.getClientRects().length;
  stopAll.click();
  const confirmStop = document.querySelector<HTMLDialogElement>('dialog')!;
  const asksFirst = confirmStop.open && timers.length === 2;
  confirmStop.querySelector<HTMLButtonElement>('button[value="cancel"]')!.click();
  const cancelled = !confirmStop.open && timers.length === 2;

  // The host can also stop all timers via a shortcut outside the panel.
  timers = [];
  refresh!();
  await settle();
  const emptyAgain = suggestionsVisible();
  document.title = JSON.stringify({
    emptyList, hiddenAfterStart, dropdown, escaped, hiddenOnBlur, stopHidden, stopVisible, asksFirst, cancelled, emptyAgain,
    ready, connected, canResume, collapsed, expanded, afterPause, afterExpandAll, afterCollapseAll, afterToggle,
  });
  } catch (err) {
    document.title = JSON.stringify({ error: err instanceof Error ? err.stack ?? err.message : String(err) });
  }
}

test('suggestions, timer details and bulk controls follow the active sessions', (t) => {
  const browser = process.env.PATH?.split(delimiter)
    .flatMap((dir) => ['google-chrome', 'chromium', 'chromium-browser'].map((name) => join(dir, name)))
    .find((file) => existsSync(file));
  if (!browser) return t.skip('Chrome or Chromium is unavailable');

  const dir = mkdtempSync(join(tmpdir(), 'parallel-panel-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = execFileSync('esbuild', [join(process.cwd(), 'src/ui.ts'), '--bundle'], { encoding: 'utf8' });
  const html = readFileSync('src/template.html', 'utf8')
    .replace('/* __INLINE_SCRIPT__ */', () => `(${checkPanel.toString()})();\n${script}`);
  const file = join(dir, 'index.html');
  writeFileSync(file, html);
  const dom = execFileSync(browser, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    '--no-first-run', '--disable-extensions', '--disable-background-networking',
    '--dump-dom', '--virtual-time-budget=5000',
    `--user-data-dir=${dir}/profile`, pathToFileURL(file).href,
  ], { encoding: 'utf8', timeout: 25000, stdio: ['ignore', 'pipe', 'ignore'] });
  const result = dom.match(/<title>(.*?)<\/title>/)?.[1];
  const review = 'Time details for Review code';
  assert.deepEqual(JSON.parse(result ?? 'null'), {
    emptyList: true, hiddenAfterStart: true, dropdown: true, escaped: true, hiddenOnBlur: true,
    stopHidden: true, stopVisible: true, asksFirst: true, cancelled: true, emptyAgain: true,
    ready: true, connected: true, canResume: true, collapsed: true, expanded: true,
    afterPause: [review], afterExpandAll: [review, 'Time details for Plan tests'],
    afterCollapseAll: [], afterToggle: [review],
  });
});
