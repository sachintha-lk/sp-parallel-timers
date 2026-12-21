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
  const task = { id: 'a', title: 'Review code', timeSpent: 0 };
  let refresh: () => void;
  let releaseProjects: () => void;
  const projects = new Promise<void>((resolve) => { releaseProjects = resolve; });
  Object.assign(window, { PluginAPI: {
    Hooks: { DATA_CHANGED: 'dataChanged' },
    registerHook: (_name: string, handler: () => void) => { refresh = handler; },
    getTasks: async () => [task],
    getCurrentContextTasks: async () => [task],
    getAllProjects: async () => { await projects; return []; },
  } });
  let timers: object[] = [];
  window.addEventListener('message', ({ data }) => {
    if (data.type !== 'PLUGIN_MESSAGE') return;
    const type = data.message.type;
    if (type === 'start' || type === 'pause') {
      timers = [{ taskId: task.id, title: task.title, isRunning: type === 'start',
        lastFlushedAt: Date.now(), sessionFlushedMs: 0, pendingMs: 0 }];
    }
    window.postMessage({ type: 'PLUGIN_MESSAGE_RESPONSE', messageId: data.messageId, result: { timers, error: '' } }, '*');
  });

  const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
  await settle();
  document.querySelector<HTMLElement>('[role="option"]')!.click();
  await settle();
  const ready = document.querySelector<HTMLButtonElement>('button[title="Pause"]')?.disabled === false;
  releaseProjects!();
  await settle();
  const pause = document.querySelector<HTMLButtonElement>('button[title="Pause"]')!;
  pause.focus();
  task.timeSpent = 10000;
  refresh!();
  await settle();
  const connected = document.activeElement === pause;
  pause.click();
  await settle();
  const canResume = !!document.querySelector('button[title="Resume"]');
  document.title = JSON.stringify({ ready, connected, canResume });
}

test('a slow project lookup and a task update leave the running timer usable', (t) => {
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
    '--headless', '--dump-dom', '--virtual-time-budget=1000', `--user-data-dir=${dir}/profile`, pathToFileURL(file).href,
  ], { encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'ignore'] });
  const result = dom.match(/<title>(.*?)<\/title>/)?.[1];
  assert.equal(result, '{"ready":true,"connected":true,"canResume":true}');
});
