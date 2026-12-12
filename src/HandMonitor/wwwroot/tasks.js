import { getGestures, gesturesReady } from './gestures.js';
import { sharedLibraryReady, getLibrary, saveLibrary, newId } from './shared-library.js';
import { runGestureTasks, gestureBlockReason, controlIsBusy } from './control-ui.js';
import './run-history.js';

const element = id => document.getElementById(id);
const sideNames = { left: '左手', right: '右手' };
const phaseNames = { pending: '待执行', running: '执行中', done: '已完成', warning: '有偏差', failed: '已停止' };
let library = [];
let draft = { id: '', name: '新任务', mode: 'parallel', nodes: [] };
let dirty = false;
let healthy = false;
let saving = false;
let loaded = false;
let controller = null;
let laneControllers = {};
let runningSides = new Set();
let completed = 0;
let drag = null;
const phases = new Map();

function message(text, error = false) {
  element('task-message').textContent = text;
  element('task-message').classList.toggle('fault', error);
}
function validateTask(task) {
  if (!task || typeof task.id !== 'string' || !task.id || task.id.length > 80 || typeof task.name !== 'string' ||
      !task.name.trim() || task.name.length > 60 || !Array.isArray(task.nodes) || task.nodes.length > 100) throw new Error('任务格式错误');
  const ids = new Set();
  if (task.mode !== undefined && !['parallel', 'serial'].includes(task.mode)) throw new Error('任务执行模式无效');
  for (const node of task.nodes) {
    if (!node || typeof node.id !== 'string' || !node.id || node.id.length > 80 || ids.has(node.id)) throw new Error('节点 ID 无效');
    ids.add(node.id);
    if (node.side !== undefined && !['left', 'right'].includes(node.side)) throw new Error('节点轨道无效');
    if (node.kind === 'gesture') {
      if (typeof node.gestureId !== 'string' || !node.gestureId || node.gestureId.length > 80) throw new Error('手势引用无效');
      if (node.speed !== undefined && (!Number.isInteger(node.speed) || node.speed < 10 || node.speed > 100)) throw new Error('节点速度范围为 10–100');
      if (node.force !== undefined && (!Number.isInteger(node.force) || node.force < 50 || node.force > 1000)) throw new Error('节点力限标度范围为 50–1000');
    } else if (node.kind !== 'wait' || !Number.isFinite(node.seconds) || node.seconds < 0.1 || node.seconds > 300) throw new Error('等待时间范围为 0.1–300 秒');
    if (node.note !== undefined && (typeof node.note !== 'string' || node.note.length > 300)) throw new Error('节点备注不能超过 300 字');
  }
  const clean = structuredClone(task);
  clean.mode ||= 'serial';
  let previousSide = 'left';
  for (const node of clean.nodes) {
    if (node.kind === 'gesture') {
      const gesture = getGestures().find(item => item.id === node.gestureId);
      if (gesture && node.side && gesture.side !== node.side) throw new Error('手势与轨道左右手不一致');
      node.side ||= gesture?.side || previousSide;
    } else node.side ||= previousSide;
    previousSide = node.side;
  }
  return clean;
}
function parseTasks(data) {
  if (![1, 2].includes(data.version) || !Array.isArray(data.tasks) || data.tasks.length > 30) throw new Error('任务库格式错误');
  const result = data.tasks.map(validateTask);
  if (new Set(result.map(task => task.id)).size !== result.length) throw new Error('任务 ID 重复');
  return result;
}
async function load() {
  try {
    await sharedLibraryReady; await gesturesReady;
    library = parseTasks(getLibrary().tasks); healthy = true; loaded = true;
  } catch (error) { healthy = false; message(`读取失败，禁止覆盖：${error.message}`, true); }
  updateLibraryControls(); render();
}
async function persist(next) {
  if (!healthy || saving) return false;
  saving = true; updateControls();
  try {
    if (next.length > 30) throw new Error('最多保存 30 个任务');
    await saveLibrary('tasks', { version: 2, tasks: next });
    library = next; return true;
  } catch (error) { healthy = false; message(`保存失败，草稿保留：${error.message}`, true); return false; }
  finally { saving = false; updateControls(); }
}
function changed() { dirty = true; phases.clear(); completed = 0; render(); }
function editable() { return loaded && !saving && !controller && !controlIsBusy(); }
function button(icon, label, action) {
  const result = document.createElement('button'); result.type = 'button'; result.className = 'icon-button'; result.title = label; result.setAttribute('aria-label', label);
  const symbol = document.createElement('i'); symbol.dataset.lucide = icon; result.append(symbol); result.addEventListener('click', action); return result;
}
function move(id, index) {
  if (!editable()) return;
  const before = draft.nodes.findIndex(node => node.id === id);
  if (before < 0 || !Number.isInteger(index) || index < 0 || index >= draft.nodes.length || before === index) return;
  if (draft.nodes[before].side !== draft.nodes[index].side) return;
  const [node] = draft.nodes.splice(before, 1); draft.nodes.splice(index, 0, node); changed();
  element('task-nodes').querySelector(`[data-node-id="${CSS.escape(id)}"] .task-grip`)?.focus();
}
function addGesture(id) {
  if (!editable() || draft.nodes.length >= 100 || !getGestures().some(gesture => gesture.id === id)) return;
  draft.nodes.push({ id: newId(), kind: 'gesture', gestureId: id, side: getGestures().find(gesture => gesture.id === id).side,
    speed: Number(element('control-speed').value), force: Number(element('control-force').value) }); changed();
}
function updateLibraryControls() {
  const select = element('task-select'); select.replaceChildren(new Option('新任务', ''));
  for (const task of library) select.append(new Option(task.name, task.id));
  select.value = draft.id;
  const picker = element('task-gesture'); const previous = picker.value;
  const gestures = getGestures(); picker.replaceChildren(new Option(gestures.length ? '选择手势' : '暂无手势', ''));
  for (const gesture of gestures) picker.append(new Option(`${sideNames[gesture.side]} · ${gesture.name}`, gesture.id));
  if (gestures.some(gesture => gesture.id === previous)) picker.value = previous;
}
function updateControls() {
  const blocked = !editable();
  for (const id of ['task-select', 'task-name', 'task-new', 'task-gesture', 'task-mode', 'task-wait-side']) element(id).disabled = blocked;
  element('task-save').disabled = blocked || !healthy || !dirty || !draft.name.trim();
  element('task-delete').disabled = blocked || !healthy || !draft.id;
  element('task-add-gesture').disabled = blocked || !element('task-gesture').value || draft.nodes.length >= 100;
  element('task-add-wait').disabled = blocked || draft.nodes.length >= 100;
  for (const control of element('task-nodes').querySelectorAll('button,input')) control.disabled = blocked || control.dataset.edge === 'true';
  for (const input of element('task-nodes').querySelectorAll('[data-parameter]')) input.placeholder = `默认 ${element(`control-${input.dataset.parameter}`).value}`;
  const gestures = getGestures();
  const missing = draft.nodes.some(node => node.kind === 'gesture' && !gestures.some(gesture => gesture.id === node.gestureId && gesture.side === node.side));
  const reason = controller ? '任务正在执行' : missing ? '任务中有已删除或缺失的手势' : !draft.nodes.length ? '暂无节点' :
    draft.nodes.map(node => gestureBlockReason(node.side, node)).find(Boolean);
  element('task-run').disabled = Boolean(reason);
  element('task-run').title = reason || '从第一个节点执行';
  element('task-stop').disabled = !controller || controller.signal.aborted;
  element('task-save-state').textContent = !healthy ? '存储异常' : dirty ? '有未保存更改' : draft.id ? '已保存' : '未保存';
  element('task-progress').textContent = `${completed} / ${draft.nodes.length}`;
  element('task-progress-bar').max = Math.max(1, draft.nodes.length);
  element('task-progress-bar').value = completed;
  for (const side of ['left', 'right']) {
    const nodes = draft.nodes.filter(node => node.side === side);
    const count = nodes.filter(node => ['done', 'warning'].includes(phases.get(node.id))).length;
    element(`task-track-progress-${side}`).textContent = `${count} / ${nodes.length}`;
    element(`task-track-empty-${side}`).hidden = nodes.length > 0;
    const laneMissing = nodes.some(node => node.kind === 'gesture' && !gestures.some(gesture => gesture.id === node.gestureId && gesture.side === side));
    const issue = controller ? '任务正在执行' : !nodes.length ? '暂无节点' : laneMissing ? '手势缺失或左右手不一致' : nodes.map(node => gestureBlockReason(side, node)).find(Boolean);
    element(`task-run-${side}`).disabled = Boolean(issue);
    element(`task-run-${side}`).title = issue || `执行${sideNames[side]}轨道`;
    element(`task-stop-${side}`).disabled = !controller || !runningSides.has(side) || laneControllers[side]?.signal.aborted || draft.mode !== 'parallel';
  }
}
function render() {
  for (const side of ['left', 'right']) element(`task-nodes-${side}`).replaceChildren();
  const gestures = getGestures();
  for (const [index, node] of draft.nodes.entries()) {
    const list = element(`task-nodes-${node.side}`);
    const indices = draft.nodes.flatMap((item, position) => item.side === node.side ? [position] : []);
    const laneIndex = indices.indexOf(index);
    const nodeLabel = `${sideNames[node.side]}节点 ${laneIndex + 1}`;
    const row = document.createElement('li'); row.dataset.nodeId = node.id; row.className = 'task-node';
    const phase = phases.get(node.id) || 'pending'; row.dataset.phase = phase;
    const grip = button('grip-vertical', `拖动${nodeLabel}`, () => {}); grip.classList.add('task-grip');
    grip.addEventListener('pointerdown', event => {
      if (!editable() || event.button !== 0) return;
      drag = { id: node.id, index, pointerId: event.pointerId }; grip.setPointerCapture(event.pointerId); row.classList.add('dragging');
    });
    grip.addEventListener('pointermove', event => {
      if (!drag || drag.pointerId !== event.pointerId) return;
      const candidate = document.elementFromPoint(event.clientX, event.clientY)?.closest('[data-node-id]');
      const over = candidate?.parentElement === list ? candidate : null;
      for (const item of list.children) item.classList.toggle('drop-target', item === over);
      if (over) drag.index = draft.nodes.findIndex(item => item.id === over.dataset.nodeId);
      if (event.clientY < 70) window.scrollBy(0, -12);
      if (event.clientY > innerHeight - 70) window.scrollBy(0, 12);
      const bounds = list.getBoundingClientRect();
      if (event.clientX < bounds.left + 40) list.scrollBy(-16, 0);
      if (event.clientX > bounds.right - 40) list.scrollBy(16, 0);
    });
    grip.addEventListener('pointerup', event => {
      if (!drag || drag.pointerId !== event.pointerId) return;
      const final = drag; drag = null; grip.releasePointerCapture(event.pointerId);
      row.classList.remove('dragging'); for (const item of list.children) item.classList.remove('drop-target'); move(final.id, final.index);
    });
    grip.addEventListener('pointercancel', () => { drag = null; row.classList.remove('dragging'); for (const item of list.children) item.classList.remove('drop-target'); });
    const ordinal = document.createElement('span'); ordinal.className = 'task-ordinal'; ordinal.textContent = String(draft.mode === 'serial' ? index + 1 : laneIndex + 1).padStart(2, '0');
    const content = document.createElement('div'); content.className = 'task-node-content';
    const title = document.createElement('strong'); const detail = document.createElement('span'); detail.className = 'gesture-meta';
    if (node.kind === 'gesture') {
      const gesture = gestures.find(item => item.id === node.gestureId);
      title.textContent = gesture ? `${sideNames[gesture.side]} · ${gesture.name}` : '手势已删除或缺失';
      detail.textContent = gesture ? gesture.angles.map((angle, channel) => `CH${channel} ${angle}`).join(' · ') : node.gestureId;
      content.append(title, detail);
      const parameters = document.createElement('div'); parameters.className = 'task-node-parameters';
      for (const [key, text, minimum, maximum] of [['speed', '速度', 10, 100], ['force', '力限标度', 50, 1000]]) {
        const label = document.createElement('label'); label.textContent = text;
        const input = document.createElement('input'); input.type = 'number'; input.min = minimum; input.max = maximum; input.step = '1';
        input.dataset.parameter = key;
        input.value = node[key] ?? ''; input.placeholder = `默认 ${element(`control-${key}`).value}`; input.setAttribute('aria-label', `${nodeLabel} ${text}`);
        input.addEventListener('change', () => {
          if (!editable()) return;
          if (!input.checkValidity()) { input.reportValidity(); input.value = node[key] ?? ''; return; }
          if (input.value === '') delete node[key]; else node[key] = Number(input.value);
          changed();
        });
        label.append(input); parameters.append(label);
      }
      content.append(parameters);
    } else {
      title.textContent = '等待'; const label = document.createElement('label'); label.className = 'task-wait-label'; label.textContent = '秒';
      const input = document.createElement('input'); input.type = 'number'; input.min = '0.1'; input.max = '300'; input.step = '0.1'; input.value = node.seconds; input.setAttribute('aria-label', `${nodeLabel} 等待秒数`);
      input.addEventListener('change', () => { if (!editable()) return; if (!input.value || !input.reportValidity()) { input.value = node.seconds; return; } node.seconds = Number(input.value); changed(); });
      label.prepend(input); content.append(title, label);
    }
    const note = document.createElement('input'); note.type = 'text'; note.maxLength = 300; note.value = node.note || ''; note.placeholder = '节点备注'; note.className = 'task-node-note'; note.setAttribute('aria-label', `${nodeLabel} 备注`);
    note.addEventListener('change', () => { if (editable()) { node.note = note.value; changed(); } }); content.append(note);
    const status = document.createElement('span'); status.className = 'task-node-status'; status.textContent = phaseNames[phase];
    const actions = document.createElement('div'); actions.className = 'actions';
    const up = button('arrow-left', `前移${nodeLabel}`, () => move(node.id, indices[laneIndex - 1])); up.dataset.edge = String(laneIndex === 0);
    const down = button('arrow-right', `后移${nodeLabel}`, () => move(node.id, indices[laneIndex + 1])); down.dataset.edge = String(laneIndex === indices.length - 1);
    const copy = button('copy', `复制${nodeLabel}`, () => { if (editable() && draft.nodes.length < 100) { draft.nodes.splice(index + 1, 0, { ...node, id: newId() }); changed(); } });
    const remove = button('trash-2', `删除${nodeLabel}`, () => { if (editable()) { draft.nodes.splice(index, 1); changed(); } });
    actions.append(up, down, copy, remove); row.append(grip, ordinal, content, status, actions); list.append(row);
  }
  element('task-empty').hidden = draft.nodes.length > 0;
  updateControls(); window.lucide?.createIcons();
}
element('task-name').addEventListener('input', event => { draft.name = event.target.value; dirty = true; updateControls(); });
element('task-gesture').addEventListener('change', updateControls);
element('task-mode').addEventListener('change', event => { draft.mode = event.target.value; changed(); });
element('task-add-gesture').addEventListener('click', () => addGesture(element('task-gesture').value));
element('task-add-wait').addEventListener('click', () => { if (editable() && draft.nodes.length < 100) { draft.nodes.push({ id: newId(), kind: 'wait', seconds: 1, side: element('task-wait-side').value }); changed(); } });
window.addEventListener('task-add-gesture', event => { addGesture(event.detail.id); location.hash = 'tasks'; });
element('task-save').addEventListener('click', async () => {
  if (element('task-save').disabled) return;
  try {
    const task = validateTask({ ...draft, id: draft.id || newId(), name: draft.name.trim() });
    const next = library.filter(item => item.id !== task.id); next.push(task);
    if (await persist(next)) { draft = structuredClone(task); dirty = false; updateLibraryControls(); render(); message('任务已保存到共享库'); }
  } catch (error) { message(error.message, true); }
});
function replaceDraft(next) {
  if (!editable()) return;
  if (dirty && !confirm('放弃当前未保存的任务更改？')) { element('task-select').value = draft.id; return; }
  draft = structuredClone(next); dirty = false; phases.clear(); completed = 0;
  element('task-name').value = draft.name; element('task-mode').value = draft.mode; updateLibraryControls(); render();
  message(draft.mode === 'serial' ? '串行任务：按原节点编号执行；未自动改为并行' : '尚未执行任务');
}
element('task-new').addEventListener('click', () => replaceDraft({ id: '', name: '新任务', mode: 'parallel', nodes: [] }));
element('task-select').addEventListener('change', event => replaceDraft(library.find(task => task.id === event.target.value) || { id: '', name: '新任务', mode: 'parallel', nodes: [] }));
element('task-delete').addEventListener('click', async () => {
  if (element('task-delete').disabled || !confirm(`删除任务“${draft.name}”？`)) return;
  if (await persist(library.filter(task => task.id !== draft.id))) { dirty = false; replaceDraft({ id: '', name: '新任务', mode: 'parallel', nodes: [] }); }
});
async function run(side = null) {
  if (element(side ? `task-run-${side}` : 'task-run').disabled) return;
  const gestures = getGestures();
  const selected = draft.nodes.filter(node => !side || node.side === side);
  const nodes = selected.map(node => node.kind === 'wait' ? { ...node } : { ...node, gesture: gestures.find(gesture => gesture.id === node.gestureId) });
  controller = new AbortController(); laneControllers = { left: new AbortController(), right: new AbortController() };
  runningSides = new Set(selected.map(node => node.side)); phases.clear(); completed = 0; render();
  try {
    await runGestureTasks(nodes, { signal: controller.signal, parallel: draft.mode === 'parallel', name: draft.name.trim() || '未命名任务', libraryRevision: getLibrary()?.revision,
      laneSignals: { left: laneControllers.left.signal, right: laneControllers.right.signal }, onProgress: (index, phase, text) => {
      phases.set(selected[index].id, phase); completed = [...phases.values()].filter(value => ['done', 'warning'].includes(value)).length;
      message(`${sideNames[selected[index].side]} · ${text}`); render();
    } });
    const warnings = [...phases.values()].filter(value => value === 'warning').length;
    message(`任务完成 · ${completed} / ${nodes.length}${warnings ? ` · ${warnings} 项有反馈偏差（未中断）` : ''}`);
  } catch (error) {
    for (const [id, phase] of phases) if (phase === 'running') phases.set(id, 'failed');
    message(error.message, true);
  } finally { controller = null; laneControllers = {}; runningSides.clear(); render(); }
}
element('task-run').addEventListener('click', () => run());
for (const side of ['left', 'right']) {
  element(`task-run-${side}`).addEventListener('click', () => run(side));
  element(`task-stop-${side}`).addEventListener('click', () => { laneControllers[side]?.abort(); message(`已停止${sideNames[side]}后续节点；当前动作不会被撤销`); updateControls(); });
}
element('task-stop').addEventListener('click', () => { controller?.abort(); message('已请求停止后续任务；当前已发送的动作不会被撤销'); updateControls(); });
window.addEventListener('control-ui-change', updateControls);
window.addEventListener('gesture-library-change', () => { updateLibraryControls(); render(); });
window.addEventListener('shared-library-change', event => {
  if (!loaded || !event.detail.changed.includes('tasks')) return;
  if (event.detail.source === 'remote' && (dirty || controller)) {
    healthy = false; message('共享任务已在其他页面变化，当前草稿保留；请刷新后重新核对再保存。', true); updateControls(); return;
  }
  try {
    library = parseTasks(getLibrary().tasks);
    if (!dirty && !controller && !saving && draft.id) {
      draft = structuredClone(library.find(task => task.id === draft.id) || { id: '', name: '新任务', mode: 'parallel', nodes: [] });
      element('task-name').value = draft.name; element('task-mode').value = draft.mode;
    }
    updateLibraryControls(); render();
  } catch (error) { healthy = false; message(error.message, true); updateControls(); }
});
window.addEventListener('shared-library-error', event => { healthy = false; message(`共享库同步失败，请刷新后再保存：${event.detail}`, true); updateControls(); });
window.addEventListener('beforeunload', event => { if (dirty) { event.preventDefault(); event.returnValue = ''; } });
load(); updateLibraryControls(); render();