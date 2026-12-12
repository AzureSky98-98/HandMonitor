import assert from 'node:assert/strict';
import { join, resolve, extname } from 'node:path';
import { mkdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const root = fileURLToPath(new URL('../wwwroot/', import.meta.url));
const staticServer = createServer(async (request, response) => {
  try {
    const pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
    const path = resolve(root, `.${pathname === '/' ? '/index.html' : pathname}`);
    if (!path.startsWith(root) || pathname.startsWith('/api/')) { response.writeHead(404); response.end(); return; }
    response.setHeader('Content-Type', ({ '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.jpg': 'image/jpeg' })[extname(path)] || 'application/octet-stream');
    response.end(await readFile(path));
  } catch { response.writeHead(404); response.end(); }
});
await new Promise(resolve => staticServer.listen(0, '127.0.0.1', resolve));
const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || (process.platform === 'win32' ? 'msedge' : undefined), headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 1050 } });
const page = await context.newPage();
page.setDefaultTimeout(10000);
const errors = [];
page.on('pageerror', error => errors.push(error.message));
const base = process.env.HAND_MONITOR_URL || `http://127.0.0.1:${staticServer.address().port}`;
const state = { token: 'mock-only', locked: false, connected: true, reached: true, fail: false, delayPreview: false, delayExecute: false };
let previewRelease;
const previewReleases = new Set();
let executeRelease;
const executeReleases = new Map();
let nextId = 0;
const plans = new Map();
const requests = [];
const configurationRequests = [];
const runs = new Map();
let archiveUnavailable = false;
async function runRoute(route) {
  const path = new URL(route.request().url()).pathname;
  if (archiveUnavailable) return route.fulfill({ status: 503, json: { error: '模拟归档不可用' } });
  if (path.endsWith('/start')) {
    const body = route.request().postDataJSON();
    runs.set(body.id, { ...body, startedAt: new Date().toISOString(), status: 'unconfirmed', events: [] });
    return route.fulfill({ json: { id: body.id } });
  }
  if (path === '/api/runs') return route.fulfill({ json: [...runs.values()].reverse() });
  const run = runs.get(path.split('/')[3]);
  assert.ok(run, `Missing run: ${path}`);
  if (path.endsWith('/events')) run.events.push(route.request().postDataJSON());
  if (path.endsWith('/finish')) Object.assign(run, route.request().postDataJSON());
  if (path.endsWith('/download')) return route.fulfill({ json: run });
  if (path.endsWith('/report')) return route.fulfill({ contentType: 'text/markdown', body: `# ${run.name}\n${run.status}` });
  return route.fulfill({ json: { ok: true } });
}
await context.route('**/api/runs**', runRoute);
let settings = { sourceAddress: '192.168.123.100', adapterId: 'mock-adapter',
  left: { enabled: true, address: '192.168.123.210', port: 6000, unitId: 255 },
  right: { enabled: true, address: '192.168.123.211', port: 6000, unitId: 255 } };
await context.route('**/api/connections**', async route => {
  const path = new URL(route.request().url()).pathname;
  configurationRequests.push(path);
  if (path.endsWith('/test')) return route.fulfill({ json: { readOnly: true, results: [
    { side: 'left', ok: true, message: 'TCP / Modbus 寄存器读取成功', angles: [1, 2, 3, 4, 5, 6], faults: [0, 0, 0, 0, 0, 0], hasDeviceFault: false },
    { side: 'right', ok: false, stage: 'connection', message: '模拟连接超时' }
  ] } });
  if (path.endsWith('/save')) {
    settings = route.request().postDataJSON(); state.token = 'mock-config-changed';
    return route.fulfill({ json: { ok: true, message: '连接配置已应用；请重新开启调试模式' } });
  }
  return route.fulfill({ json: { settings, adapters: [{ id: 'mock-adapter', name: '以太网测试', description: '模拟网卡',
    address: '192.168.123.100', mask: '255.255.255.0', up: true }] } });
});
const initialAngles = [500, 200, 300, 400, 500, 600];
let angles = { left: [...initialAngles], right: [...initialAngles] };
const storedPose = (id, side, name, values) => ({ id, side, name, note: '', createdAt: new Date().toISOString(), samples: Array.from({ length: 10 }, (_, index) => ({
  sequence: index + 1, sampledAt: new Date(Date.now() + index).toISOString(), angles: values,
  forces: [0, 0, 0, 0, 0, 0], currents: [0, 0, 0, 0, 0, 0], faultBytes: [0, 0, 0, 0, 0, 0]
})) });
const poses = [storedPose('open-right', 'right', '右手张开测试', [900, 800, 700, 600, 500, 400]),
  storedPose('close-left', 'left', '左手收拢测试', [100, 200, 300, 400, 500, 600])];
let shared = { storeId: 'mock-shared-store', revision: 0, gestures: { schema: 'rh56-gestures', version: 1, records: [] }, tasks: { version: 2, tasks: [] }, migrations: [] };
let libraryOffline = false;
let rejectNextSave = false;
async function libraryRoute(route) {
  const path = new URL(route.request().url()).pathname;
  if (libraryOffline) return route.fulfill({ status: 503, json: { error: '模拟共享库不可用' } });
  if (path.endsWith('/migrate')) {
    const body = route.request().postDataJSON();
    if (!shared.migrations.includes(body.id)) {
      for (const record of body.gestures.records) if (!shared.gestures.records.some(item => item.id === record.id)) shared.gestures.records.push(record);
      for (const task of body.tasks.tasks) if (!shared.tasks.tasks.some(item => item.id === task.id)) shared.tasks.tasks.push(task);
      shared.migrations.push(body.id); shared.revision++;
    }
  } else if (path.endsWith('/save')) {
    const body = route.request().postDataJSON();
    if (rejectNextSave || body.revision !== shared.revision) {
      rejectNextSave = false;
      return route.fulfill({ status: 409, json: { error: '共享库已被另一页面修改，请刷新后再保存' } });
    }
    shared[body.kind] = body.data; shared.revision++;
  }
  return route.fulfill({ json: structuredClone(shared) });
}
await context.route('**/api/library**', libraryRoute);
await context.addInitScript(({ poses }) => {
  if (!localStorage.getItem('rh56-gesture-library-v1')) localStorage.setItem('rh56-gesture-library-v1', JSON.stringify({ schema: 'rh56-gestures', version: 1, records: poses }));
  if (!localStorage.getItem('rh56-task-library-v1')) localStorage.setItem('rh56-task-library-v1', JSON.stringify({ version: 1, tasks: [
    { id: 'migrated-task', name: '迁移测试任务', nodes: [{ id: 'migrated-node', kind: 'gesture', gestureId: 'open-right' }] }
  ] }));
}, { poses });
await context.route('**/api/state', route => route.fulfill({ json: {
  feedbackReadOnly: true, controlToken: state.token, control: { busy: false, locked: state.locked, reason: state.locked ? '实际受力超过当前力限标度' : null },
  hands: ['left', 'right'].map(id => ({ id, address: id === 'left' ? '192.168.123.210' : '192.168.123.211', connected: state.connected,
    sequence: Date.now(), sampledAt: new Date().toISOString(), angles: angles[id], forces: [0, 0, 0, 0, 0, 0], currents: [0, 0, 0, 0, 0, 0], faultBytes: [0, 0, 0, 0, 0, 0] }))
} }));
await context.route('**/api/control/**', async route => {
  const path = new URL(route.request().url()).pathname;
  const body = route.request().postDataJSON(); requests.push({ path, body });
  if (path.endsWith('/review')) return route.fulfill({ json: {
    id: 'review-only', incidentId: null, side: body.side, samples: 10, spread: [0, 0, 0, 0, 0, 0], canRecover: true, expiresAt: new Date(Date.now() + 60000).toISOString(),
    snapshot: { angles: angles[body.side], targets: angles[body.side], speeds: [50, 50, 50, 50, 50, 50], limits: [700, 700, 700, 700, 700, 700], forces: [0, 0, 0, 0, 0, 0], temperatures: [30, 30, 30, 30, 30, 30] }
  } });
  if (path.endsWith('/preview')) {
    if (body.runId) {
      const node = runs.get(body.runId)?.nodes.find(node => node.id === body.nodeId);
      assert.ok(node, 'Every command requires its archived node');
      assert.equal(node.speed, body.speed); assert.equal(node.force, body.force); assert.deepEqual(node.gesture.angles, body.angles);
    }
    const id = String(++nextId); plans.set(id, body);
    if (state.delayPreview) await new Promise(resolve => { previewReleases.add(resolve); previewRelease = () => { for (const release of previewReleases) release(); previewReleases.clear(); }; });
    return route.fulfill({ json: { id, side: body.side, kind: body.kind } });
  }
  if (path.endsWith('/execute')) {
    const plan = plans.get(body.id); assert.ok(plan, 'Execution requires a fresh preview'); plans.delete(body.id);
    if (state.delayExecute) await new Promise(resolve => { executeRelease = resolve; });
    if (state.holdExecutions) await new Promise(resolve => executeReleases.set(plan.side, resolve));
    if (state.fail || state.failSide === plan.side) return route.fulfill({ status: 409, json: { error: '模拟写后故障', mayHaveWritten: true } });
    angles[plan.side] = plan.angles || [...initialAngles];
    return route.fulfill({ json: { ok: true, side: plan.side, reached: state.reached, angles: angles[plan.side], message: state.reached ? '模拟到位' : '模拟反馈稳定但未到目标' } });
  }
  throw new Error(`Unexpected control request: ${path}`);
});
function executions() { return requests.filter(item => item.path.endsWith('/execute')); }
function previews() { return requests.filter(item => item.path.endsWith('/preview')); }
async function ready(selector) { await page.locator(`${selector}:not([disabled])`).waitFor(); }
async function until(condition) {
  const deadline = Date.now() + 10000;
  while (!condition()) { if (Date.now() > deadline) throw new Error('Mock request timeout'); await new Promise(resolve => setTimeout(resolve, 20)); }
}
async function waitRequests(count) { await page.waitForFunction(() => document.querySelector('#task-message').textContent.includes('任务完成')); assert.equal(executions().length, count); }
async function reset() {
  state.token = 'mock-only'; state.connected = true; state.locked = false; state.reached = true; state.fail = false; state.delayPreview = false; state.delayExecute = false;
  state.holdExecutions = false; state.failSide = null; executeReleases.clear();
  requests.length = 0; plans.clear(); previewRelease = null; executeRelease = null;
  await page.reload(); await page.locator('#tab-tasks').click(); await page.locator('#control-debug-mode').check();
  await page.locator('#task-select').selectOption({ label: '双手任务测试' }); await ready('#task-run');
}
try {
  await page.goto(`${base}/#gestures`);
  await page.locator('[aria-label="执行 右手张开测试"]').waitFor();
  assert.equal(shared.gestures.records.length, 2); assert.equal(shared.tasks.tasks[0].id, 'migrated-task');
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('rh56-task-library-v1')).version), 1);
  console.log('PASS old gesture/task libraries migrate together and local backups remain unchanged');
  if (process.env.HAND_LIBRARY_ONLY === '1' || process.env.HAND_RUN_ONLY === '1') {
    shared.tasks.tasks.push({ id: 'shared-test', name: '双手任务测试', mode: 'parallel', nodes: [
      { id: 'shared-right', kind: 'gesture', gestureId: 'open-right', side: 'right' },
      { id: 'shared-left', kind: 'gesture', gestureId: 'close-left', side: 'left' }
    ] });
    shared.revision++;
  } else {
  assert.equal(await page.locator('[aria-label="执行 右手张开测试"]').isDisabled(), true);
  await page.waitForFunction(() => document.querySelector('#gesture-execution-status').textContent.includes('调试模式未开启'));
  state.locked = true;
  await page.waitForFunction(() => document.querySelector('#gesture-execution-status').textContent.includes('实际受力超过当前力限标度'));
  assert.equal(await page.locator('[aria-label="执行 右手张开测试"]').isDisabled(), true);
  await page.locator('#gesture-review').click();
  await page.locator('#control-review-panel').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#control-diagnostics').getAttribute('open'), '');
  assert.deepEqual(requests.map(request => request.path), ['/api/control/review']);
  assert.equal(executions().length, 0);
  state.locked = false; requests.length = 0;
  await page.locator('#tab-gestures').click();
  await page.waitForFunction(() => document.querySelector('#gesture-review').hidden);
  console.log('PASS visible disabled reasons and review shortcut without execute or recover');
  await page.locator('#control-debug-mode').check(); await ready('[aria-label="执行 右手张开测试"]');
  await page.locator('[aria-label="执行 右手张开测试"]').click();
  await page.waitForFunction(() => document.querySelector('#gesture-message').textContent.includes('执行完成'));
  assert.equal(executions().length, 1); assert.equal(previews()[0].body.kind, 'pose'); assert.equal(previews()[0].body.side, 'right');
  assert.deepEqual(previews()[0].body.angles, poses[0].samples[0].angles);
  console.log('PASS single saved gesture executes one six-channel pose');
  requests.length = 0;
  await page.locator('[aria-label="加入任务 右手张开测试"]').click();
  await page.locator('#tasks-panel').waitFor({ state: 'visible' });
  await page.locator('#task-mode').selectOption('serial');
  await page.locator('#task-wait-side').selectOption('right');
  await page.locator('#task-add-wait').click();
  await page.locator('[aria-label="右手节点 2 等待秒数"]').fill('0.1'); await page.locator('[aria-label="右手节点 2 等待秒数"]').press('Tab');
  await page.locator('#task-gesture').selectOption('close-left'); await page.locator('#task-add-gesture').click();
  const grip = await page.locator('#task-nodes-right .task-grip').nth(1).boundingBox();
  const first = await page.locator('#task-nodes-right .task-node').first().boundingBox();
  await page.mouse.move(grip.x + 15, grip.y + 15); await page.mouse.down();
  await page.mouse.move(first.x + 18, first.y + 20, { steps: 12 }); await page.mouse.up();
  assert.match(await page.locator('#task-nodes-right .task-node-content strong').first().textContent(), /等待/);
  await page.locator('[aria-label="后移右手节点 1"]').click();
  assert.match(await page.locator('#task-nodes-right .task-node-content strong').first().textContent(), /右手/);
  await page.locator('#task-name').fill('双手任务测试'); await page.locator('#task-save').click();
  await page.waitForFunction(() => document.querySelector('#task-save-state').textContent === '已保存');
  assert.equal(await page.locator('#task-save-state').textContent(), '已保存');
  await page.reload(); await page.locator('#task-select').selectOption({ label: '双手任务测试' });
  assert.equal(await page.locator('.task-node').count(), 3); assert.equal(await page.locator('#control-debug-mode').isChecked(), false);
  assert.equal(requests.length, 0, 'Editing, sorting and saving must not issue control requests');
  await page.locator('#control-debug-mode').check(); await ready('#task-run');
  await page.locator('#task-run').dblclick(); await waitRequests(2);
  assert.deepEqual(previews().map(item => item.body.side), ['right', 'left']);
  assert.equal(await page.locator('#task-progress').textContent(), '3 / 3');
  console.log('PASS pointer drag, keyboard move, persistence, sequential sides, wait and duplicate-click guard');

  await reset(); state.delayPreview = true;
  await page.locator('#task-run').click();
  await page.waitForFunction(() => document.querySelector('#task-stop').disabled === false);
  await until(() => previewRelease);
  await page.locator('#task-stop').click(); state.delayPreview = false; previewRelease();
  await ready('#task-run'); assert.equal(executions().length, 0);
  console.log('PASS stopping pending preview sends no angle');

  await reset(); state.delayExecute = true;
  await page.locator('#task-run').click();
  await until(() => executeRelease);
  await page.locator('#task-stop').click(); state.delayExecute = false; executeRelease();
  await ready('#task-run'); assert.equal(executions().length, 1); assert.equal(previews().length, 1);
  console.log('PASS stopping active command cancels remaining nodes');

  await reset(); state.reached = false; await page.locator('#task-run').click();
  await waitRequests(2);
  assert.equal(await page.locator('.task-node[data-phase=warning]').count(), 2);
  assert.equal(await page.locator('#task-progress').textContent(), '3 / 3');
  assert.match(await page.locator('#task-message').textContent(), /2 项有反馈偏差/);
  await ready('#task-run');
  console.log('PASS target deviation reports warnings and continues every remaining node without lock');

  await reset(); state.fail = true; await page.locator('#task-run').click();
  await page.waitForFunction(() => document.querySelector('#task-message').textContent.includes('模拟写后故障'));
  assert.equal(executions().length, 1); assert.equal(await page.locator('#task-run').isDisabled(), true);
  console.log('PASS uncertain write stops queue and blocks another execution');

  for (const cancel of ['tab', 'mode', 'token', 'offline', 'hidden']) {
    await reset(); state.delayPreview = true; await page.locator('#task-run').click();
    await until(() => previewRelease);
    if (cancel === 'tab') await page.locator('#tab-monitor').click();
    if (cancel === 'mode') await page.locator('#control-debug-mode').uncheck();
    if (cancel === 'token') { state.token = 'changed'; await page.waitForTimeout(400); }
    if (cancel === 'offline') { state.connected = false; await page.waitForTimeout(400); }
    if (cancel === 'hidden') await page.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); document.dispatchEvent(new Event('visibilitychange')); });
    state.delayPreview = false; previewRelease();
    await page.waitForFunction(() => document.querySelector('#task-stop').disabled);
    assert.equal(executions().length, 0);
  }
  console.log('PASS tab, mode, service token, disconnection and background cancel pending writes');

  await reset();
  await page.locator('[aria-label="前移右手节点 2"]').click();
  await page.locator('[aria-label="右手节点 1 等待秒数"]').fill('300'); await page.locator('[aria-label="右手节点 1 等待秒数"]').press('Tab');
  await page.locator('#task-save').click(); await page.locator('#task-run').click();
  await page.waitForFunction(() => document.querySelector('#task-message').textContent.includes('等待 300'));
  await page.locator('#task-stop').click(); await ready('#task-run'); assert.equal(executions().length, 0);
  await page.locator('[aria-label="右手节点 1 等待秒数"]').fill('0.1'); await page.locator('[aria-label="右手节点 1 等待秒数"]').press('Tab');
  await page.locator('[aria-label="后移右手节点 1"]').click(); await page.locator('#task-save').click();
  console.log('PASS stopping during a wait sends no subsequent gesture');

  await reset();
  await page.locator('#task-mode').selectOption('parallel');
  await page.locator('[aria-label="复制左手节点 1"]').click(); await page.locator('[aria-label="复制右手节点 1"]').click();
  await page.locator('#task-save').click();
  state.holdExecutions = true; await page.locator('#task-run').click();
  await until(() => executeReleases.size === 2);
  assert.equal(executions().length, 2, 'Both hands must begin before either completes');
  state.holdExecutions = false; executeReleases.get('left')();
  await until(() => previews().filter(request => request.body.side === 'left').length === 2);
  assert.equal(previews().filter(request => request.body.side === 'right').length, 1, 'Same hand cannot overlap');
  assert.equal(await page.locator('#task-run').isDisabled(), true, 'Other hand still owns execution');
  executeReleases.get('right')(); await waitRequests(4);
  assert.equal(await page.locator('#task-track-progress-left').textContent(), '2 / 2');
  assert.equal(await page.locator('#task-track-progress-right').textContent(), '3 / 3');
  console.log('PASS both hands start concurrently, independent progress and same-hand sequential execution');

  await reset(); await page.locator('#task-run-left').click(); await waitRequests(2);
  assert.ok(previews().every(request => request.body.side === 'left'));
  console.log('PASS single-track execution leaves the other hand untouched');

  await reset(); await page.locator('#task-wait-side').selectOption('left'); await page.locator('#task-add-wait').click();
  await page.locator('[aria-label="前移左手节点 3"]').click(); await page.locator('[aria-label="前移左手节点 2"]').click();
  await page.locator('[aria-label="左手节点 1 等待秒数"]').fill('300'); await page.locator('[aria-label="左手节点 1 等待秒数"]').press('Tab');
  await page.locator('#task-save').click(); await page.locator('#task-run').click();
  await page.waitForFunction(() => document.querySelector('#task-track-progress-right').textContent === '3 / 3');
  assert.ok(previews().every(request => request.body.side === 'right'));
  await page.locator('#task-stop-left').click(); await ready('#task-run');
  assert.equal(executions().length, 2);
  await page.locator('[aria-label="删除左手节点 1"]').click(); await page.locator('#task-save').click();
  console.log('PASS left wait does not delay right, and stopping left does not cancel right');

  await reset(); state.holdExecutions = true; await page.locator('#task-run').click(); await until(() => executeReleases.size === 2);
  await page.locator('#task-stop').click(); state.holdExecutions = false; executeReleases.get('left')();
  await page.waitForFunction(() => document.querySelector('#task-nodes-left [data-phase=done]'));
  assert.equal(await page.locator('#task-run').isDisabled(), true);
  executeReleases.get('right')(); await ready('#task-run'); assert.equal(executions().length, 2);
  console.log('PASS stop-all waits for both inflight commands and cancels all remaining nodes');

  await reset(); state.holdExecutions = true; state.failSide = 'left'; await page.locator('#task-run').click(); await until(() => executeReleases.size === 2);
  state.holdExecutions = false; executeReleases.get('left')();
  await page.waitForTimeout(100); assert.equal(await page.locator('#task-run').isDisabled(), true);
  executeReleases.get('right')(); await page.waitForFunction(() => document.querySelector('#task-stop').disabled);
  assert.equal(executions().length, 2); assert.equal(await page.locator('#task-run').isDisabled(), true);
  console.log('PASS one lane failure cancels both futures without releasing busy before peer completion');

  await reset();
  const saved = structuredClone(shared.tasks);
  {
    const old = { id: 'legacy', name: '旧任务', nodes: [
      { id: 'legacy-right', kind: 'gesture', gestureId: 'open-right' }, { id: 'legacy-wait', kind: 'wait', seconds: 0.1 },
      { id: 'legacy-left', kind: 'gesture', gestureId: 'close-left' }
    ] };
    shared.tasks = { version: 1, tasks: [old] }; shared.revision++;
  }
  await page.reload(); await page.locator('#task-select').selectOption('legacy');
  assert.equal(await page.locator('#task-mode').inputValue(), 'serial');
  assert.equal(await page.locator('#task-nodes-right .task-node').count(), 2);
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('rh56-task-library-v1')).version), 1, 'Migration must not overwrite on load');
  await page.locator('#control-debug-mode').check(); requests.length = 0; await ready('#task-run'); await page.locator('#task-run').click(); await waitRequests(2);
  assert.deepEqual(previews().map(request => request.body.side), ['right', 'left']);
  shared.tasks = saved; shared.revision++;
  console.log('PASS legacy tasks retain serial order and original storage until explicitly saved');
  }

  const settingsTask = shared.tasks.tasks.find(task => task.name === '双手任务测试');
  settingsTask.mode = 'parallel'; settingsTask.nodes = [
    { id: 'parameter-right', kind: 'gesture', gestureId: 'open-right', side: 'right' },
    { id: 'parameter-left', kind: 'gesture', gestureId: 'close-left', side: 'left' }
  ]; shared.revision++;
  await reset();
  await page.locator('#control-force').fill('750');
  assert.equal(await page.locator('[aria-label="右手节点 1 力限标度"]').getAttribute('placeholder'), '默认 750');
  await page.locator('#control-force').fill('700');
  await page.locator('[aria-label="右手节点 1 速度"]').fill('35'); await page.locator('[aria-label="右手节点 1 速度"]').press('Tab');
  await page.locator('[aria-label="右手节点 1 力限标度"]').fill('800'); await page.locator('[aria-label="右手节点 1 力限标度"]').press('Tab');
  await page.locator('[aria-label="右手节点 1 备注"]').fill('节点参数回归'); await page.locator('[aria-label="右手节点 1 备注"]').press('Tab');
  await page.locator('[aria-label="左手节点 1 速度"]').fill('20'); await page.locator('[aria-label="左手节点 1 速度"]').press('Tab');
  await page.locator('[aria-label="左手节点 1 力限标度"]').fill('550'); await page.locator('[aria-label="左手节点 1 力限标度"]').press('Tab');
  await page.locator('#task-save').click(); await page.waitForFunction(() => document.querySelector('#task-save-state').textContent === '已保存');
  await reset();
  assert.equal(await page.locator('[aria-label="右手节点 1 速度"]').inputValue(), '35');
  assert.equal(await page.locator('[aria-label="左手节点 1 力限标度"]').inputValue(), '550');
  const nodeCount = await page.locator('.task-node').count();
  await page.locator('#task-run').click();
  await page.waitForFunction(() => document.querySelector('#task-message').textContent.includes('任务完成'));
  assert.equal(previews().find(request => request.body.side === 'right').body.speed, 35);
  assert.equal(previews().find(request => request.body.side === 'right').body.force, 800);
  assert.equal(previews().find(request => request.body.side === 'left').body.speed, 20);
  assert.equal(previews().find(request => request.body.side === 'left').body.force, 550);
  const completedRun = [...runs.values()].at(-1);
  assert.equal(completedRun.status, 'completed'); assert.equal(completedRun.nodes.length, nodeCount);
  assert.ok(completedRun.nodes.some(node => node.note === '节点参数回归'));
  await page.locator('#run-history-refresh').click();
  await page.locator('#run-history-body a').first().waitFor();
  assert.ok((await page.locator('#run-history-body').textContent()).includes('命令完成'));
  const download = await page.locator('#run-history-body a').filter({ hasText: 'JSON' }).first().getAttribute('href');
  const downloaded = await page.evaluate(async path => (await fetch(path)).json(), download);
  assert.equal(downloaded.id, completedRun.id);
  await reset(); archiveUnavailable = true; await page.locator('#task-run').click();
  await page.waitForFunction(() => document.querySelector('#task-message').textContent.includes('模拟归档不可用'));
  assert.equal(executions().length, 0); assert.equal(previews().length, 0); archiveUnavailable = false;
  await reset(); state.fail = true; await page.locator('#task-run').click();
  await page.waitForFunction(() => document.querySelector('#task-message').textContent.includes('模拟写后故障'));
  assert.equal([...runs.values()].at(-1).status, 'failed');
  await reset(); state.delayPreview = true; await page.locator('#task-run').click(); await until(() => previewRelease);
  await page.locator('#task-stop').click(); state.delayPreview = false; previewRelease();
  await page.waitForFunction(() => document.querySelector('#task-stop').disabled);
  assert.equal(executions().length, 0); assert.equal([...runs.values()].at(-1).status, 'stopped');
  console.log('PASS node speed/force/notes persistence, per-command frozen parameters, history downloads, archive failure blocks writes, failure and cancellation archived');

  await reset();
  const otherContext = await browser.newContext();
  try {
    await otherContext.addInitScript(() => Object.defineProperty(crypto, 'randomUUID', { value: undefined }));
    await otherContext.route('**/api/**', route => {
      const path = new URL(route.request().url()).pathname;
      if (path.startsWith('/api/library')) return libraryRoute(route);
      if (path.startsWith('/api/runs')) return runRoute(route);
      if (path === '/api/state') return route.fulfill({ json: { feedbackReadOnly: true, controlToken: state.token, control: { busy: false, locked: false }, hands: [] } });
      throw new Error(`Second client must not access devices: ${path}`);
    });
    const other = await otherContext.newPage();
    other.on('pageerror', error => errors.push(error.message));
    await other.goto(`${base.replace('127.0.0.1', 'localhost')}/#tasks`);
    await other.locator('#task-select').selectOption({ label: '双手任务测试' });
    assert.equal(await other.locator('.task-node').count(), shared.tasks.tasks.find(task => task.name === '双手任务测试').nodes.length);
    assert.equal(await other.evaluate(() => localStorage.getItem('rh56-gesture-library-v1')), null);
    await other.locator('#task-new').click(); await other.locator('#task-add-wait').click();
    await other.locator('#task-name').fill('跨地址任务'); await other.locator('#task-save').click();
    await other.waitForFunction(() => document.querySelector('#task-save-state').textContent === '已保存');
    await page.bringToFront();
    await page.waitForFunction(() => [...document.querySelector('#task-select').options].some(option => option.text === '跨地址任务'));
    assert.ok(shared.tasks.tasks.find(task => task.name === '跨地址任务').nodes[0].id);
    await other.locator('#tab-gestures').click(); await other.locator('[aria-label="编辑 右手张开测试"]').click();
    await other.locator('#gesture-edit-note').fill('跨地址备注'); await other.locator('#gesture-edit-form button[type=submit]').click();
    await other.waitForFunction(() => !document.querySelector('#gesture-edit-dialog').open);
    await page.bringToFront(); await page.locator('#tab-gestures').click();
    await page.getByRole('cell', { name: '跨地址备注', exact: true }).waitFor();
    assert.equal(executions().length, 0);
    console.log('PASS independent origins share tasks/gestures and live updates; LAN-compatible IDs; no local library or device writes');
  } finally { await otherContext.close(); }
  await reset();
  const serverName = shared.tasks.tasks.find(task => task.name === '双手任务测试').name;
  await page.locator('#task-name').fill('冲突草稿'); rejectNextSave = true; await page.locator('#task-save').click();
  await page.waitForFunction(() => document.querySelector('#task-message').textContent.includes('草稿保留'));
  assert.equal(await page.locator('#task-name').inputValue(), '冲突草稿');
  assert.ok(shared.tasks.tasks.some(task => task.name === serverName));
  await page.evaluate(() => { window.onbeforeunload = null; });
  page.once('dialog', dialog => dialog.accept());
  await reset();
  console.log('PASS revision conflict preserves draft and existing shared data');

  await reset();
  await page.locator('#tab-connections').click(); await ready('#connection-test');
  assert.equal(await page.locator('#connection-left-address').inputValue(), '192.168.123.210');
  await page.locator('#connection-left-port').fill('0');
  await page.locator('#connection-save').click();
  assert.equal(configurationRequests.filter(path => path.endsWith('/save')).length, 0);
  await page.locator('#connection-left-port').fill('6000');
  await page.locator('#connection-test').click();
  await page.waitForFunction(() => document.querySelector('#connection-message').textContent.includes('检测完成'));
  assert.match(await page.locator('#connection-left-result').textContent(), /Modbus/);
  assert.match(await page.locator('#connection-right-result').textContent(), /模拟连接超时/);
  assert.equal(executions().length, 0);
  await page.locator('#connection-right-enabled').uncheck();
  await page.locator('#connection-save').click();
  await page.waitForFunction(() => document.querySelector('#connection-message').textContent.includes('已应用'));
  assert.equal(settings.right.enabled, false);
  assert.equal(await page.locator('#control-debug-mode').isChecked(), false);
  await page.locator('#connection-reload').click(); await ready('#connection-test');
  assert.equal(await page.locator('#connection-right-enabled').isChecked(), false);
  assert.equal(executions().length, 0);
  console.log('PASS connection configuration, HTML validation, read-only diagnosis, independent failures, save/reload, debug mode off; no device writes');
  const screenshots = join('artifacts', 'screenshots'); await mkdir(screenshots, { recursive: true });
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 1050 });
    for (const tab of ['monitor', 'control', 'experiments', 'gestures', 'tasks', 'connections']) {
      await page.locator(`#tab-${tab}`).click();
      assert.equal(await page.locator('[role=tabpanel]:visible').count(), 1);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `${width} ${tab} overflow`);
      if (tab === 'tasks') await page.screenshot({ path: join(screenshots, `task-archives-${width}.png`), fullPage: true });
    }
    await page.screenshot({ path: join(screenshots, `connections-${width}.png`), fullPage: true });
  }
  await page.locator('#tab-gestures').click();
  const gestureStorage = await page.evaluate(() => JSON.parse(localStorage.getItem('rh56-gesture-library-v1')));
  assert.equal(gestureStorage.records.length, 2);
  await page.locator('[aria-label="删除 右手张开测试"]').click(); await page.locator('#gesture-delete-confirm').click();
  await page.waitForFunction(() => !document.querySelector('#gesture-delete-dialog').open);
  await page.reload();
  await page.locator('#tab-tasks').click(); await page.locator('#task-select').selectOption({ label: '双手任务测试' });
  await page.locator('#tab-tasks').click();
  assert.match(await page.locator('#task-nodes-right .task-node-content strong').first().textContent(), /缺失/);
  assert.equal(await page.locator('#task-run').isDisabled(), true);
  assert.equal(shared.gestures.records.some(record => record.id === 'open-right'), false, 'Legacy migration must not resurrect a deleted record');
  libraryOffline = true; await page.reload();
  await page.waitForFunction(() => document.querySelector('#task-message').textContent.includes('模拟共享库不可用'));
  assert.equal(await page.locator('#task-save').isDisabled(), true);
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('rh56-gesture-library-v1')).records.length), 2);
  console.log('PASS deleted records stay deleted after reload; unavailable server never overwrites legacy backups');
  assert.deepEqual(errors, []);
  console.log(`PASS six tabs, 390/1440 layouts, missing gesture blocks run; screenshots: ${screenshots}`);
  console.log('ALL PASS. All control requests intercepted; isolated browser storage discarded.');
} catch (error) {
  console.log(`FAIL: ${error.stack}`); process.exitCode = 1;
} finally { await context.close(); await browser.close(); await new Promise(resolve => staticServer.close(resolve)); }