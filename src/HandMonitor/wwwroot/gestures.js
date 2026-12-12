import { capturePose } from './analysis.js';
import { sharedLibraryReady, getLibrary, saveLibrary, newId } from './shared-library.js';
import { runGestureTasks, gestureBlockReason, controlIsBusy, controlNeedsReview } from './control-ui.js';

const element = id => document.getElementById(id);
const sideNames = { left: '左手', right: '右手' };
const tabs = ['monitor', 'control', 'experiments', 'gestures', 'tasks', 'connections'];
const tabTitles = { monitor: '实时监测', control: '角度控制', experiments: '通道实验与记录', gestures: '自定义手势库', tasks: '手势任务编排', connections: '连接配置' };
function tabFromHash() { const name = location.hash.slice(1); return tabs.includes(name) ? name : 'monitor'; }
let feedback = null;
let capture = null;
let draft = null;
let records = [];
let storageHealthy = false;
let saving = false;
let loaded = false;
let selectedId = null;
let editingId = null;
let deletingId = null;

function message(text, error = false) {
  element('gesture-message').textContent = text;
  element('gesture-message').classList.toggle('fault', error);
}
function hand() { return feedback?.hands?.find(item => item.id === element('gesture-side').value); }
function valid(sample) {
  return Boolean(sample?.connected && Date.now() - Date.parse(sample.sampledAt) < 2500 && Date.now() >= Date.parse(sample.sampledAt) - 1000 &&
    sample.angles?.length === 6 && sample.angles.every(value => Number.isInteger(value) && value >= 0 && value <= 1000) &&
    sample.forces?.length === 6 && sample.forces.every(Number.isFinite) && sample.currents?.length === 6 && sample.currents.every(Number.isFinite) &&
    sample.faultBytes?.length === 6 && sample.faultBytes.every(value => value === 0));
}
function cleanRecord(record) {
  if (!record || !['left', 'right'].includes(record.side) || typeof record.id !== 'string' || record.id.length > 80 || !record.id ||
      typeof record.name !== 'string' || !record.name.trim() || record.name.length > 60 || typeof record.note !== 'string' || record.note.length > 200 ||
      !Array.isArray(record.samples) || record.samples.length !== 10 || !Number.isFinite(Date.parse(record.createdAt))) throw new Error('手势文件格式不正确');
  const samples = record.samples.map(sample => {
    if (!Number.isSafeInteger(sample.sequence) || !Number.isFinite(Date.parse(sample.sampledAt)) ||
        !Array.isArray(sample.forces) || sample.forces.length !== 6 || !sample.forces.every(Number.isFinite) ||
        !Array.isArray(sample.currents) || sample.currents.length !== 6 || !sample.currents.every(Number.isFinite)) throw new Error('手势样本不完整');
    return { sequence: sample.sequence, sampledAt: sample.sampledAt, angles: sample.angles, forces: sample.forces, currents: sample.currents, faultBytes: sample.faultBytes };
  });
  const pose = capturePose(samples);
  return { id: record.id, side: record.side, name: record.name.trim(), note: record.note, createdAt: record.createdAt,
    capturedAt: samples.at(-1).sampledAt, ...pose, samples, replayVerified: false };
}
function parseLibrary(text) {
  const library = JSON.parse(text);
  if (library.schema !== 'rh56-gestures' || library.version !== 1 || !Array.isArray(library.records) || library.records.length > 100)
    throw new Error('需要 RH56 手势库 v1 文件，最多 100 条');
  const clean = library.records.map(cleanRecord);
  if (new Set(clean.map(record => record.id)).size !== clean.length) throw new Error('手势 ID 重复');
  return clean;
}
function serialize(items) { return JSON.stringify({ schema: 'rh56-gestures', version: 1, records: items }, null, 2); }
export function getGestures() { return structuredClone(records); }
async function load() {
  try {
    await sharedLibraryReady;
    records = parseLibrary(JSON.stringify(getLibrary().gestures)); storageHealthy = true; loaded = true;
    message('共享手势库已同步，原浏览器数据保留为迁移备份');
  } catch (error) { storageHealthy = false; message(`共享库不可用，原有数据未删除：${error.message}`, true); }
  renderLibrary(); renderCapture(); window.dispatchEvent(new Event('gesture-library-change'));
}
async function persist(next) {
  if (!storageHealthy || saving) { message('共享库不可写或正在保存，请稍后重试。', true); return false; }
  saving = true; renderCapture();
  try {
    if (next.length > 100) throw new Error('最多保存 100 条，请先导出并删除不需要的记录');
    await saveLibrary('gestures', JSON.parse(serialize(next)));
    records = next; renderLibrary(); window.dispatchEvent(new Event('gesture-library-change')); return true;
  } catch (error) { storageHealthy = false; message(`保存失败，原数据和草稿保留：${error.message}`, true); return false; }
  finally { saving = false; renderCapture(); }
}
function selectTab(name, focus = false) {
  for (const tab of tabs) {
    const active = name === tab;
    element(`tab-${tab}`).setAttribute('aria-selected', String(active));
    element(`tab-${tab}`).tabIndex = active ? 0 : -1;
    element(`${tab}-panel`).hidden = !active;
  }
  if (name !== 'gestures' && capture) stopCapture('已离开手势库，采集中止。');
  element('execution-settings').hidden = !['control', 'gestures', 'tasks'].includes(name);
  element('workspace-heading').textContent = tabTitles[name];
  history.replaceState(null, '', `#${name}`);
  if (focus) element(`tab-${name}`).focus();
  window.dispatchEvent(new CustomEvent('workspace-tab-change', { detail: { name } }));
  window.dispatchEvent(new Event('resize'));
}
for (const tab of tabs) {
  element(`tab-${tab}`).addEventListener('click', () => selectTab(tab));
  element(`tab-${tab}`).addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 :
      (tabs.indexOf(tab) + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
    selectTab(tabs[next], true);
  });
}
function stopCapture(reason) { capture = null; message(reason, true); renderCapture(); }
function renderCapture() {
  const current = hand();
  const online = valid(current);
  const busy = controlIsBusy();
  element('gesture-connection').textContent = !online ? '离线、过期或故障' : busy ? '控制操作进行中' : `${sideNames[current.id]} · 在线反馈`;
  element('gesture-capture').disabled = Boolean(capture || !online || busy);
  element('gesture-cancel').disabled = !capture;
  element('gesture-side').disabled = Boolean(capture);
  element('gesture-progress').textContent = `${capture?.samples.length ?? (draft ? 10 : 0)} / 10`;
  element('gesture-ack').disabled = !draft || Boolean(capture);
  element('gesture-save').disabled = saving || !draft || Boolean(capture) || !element('gesture-ack').checked || !element('gesture-name').value.trim() || !storageHealthy || records.length >= 100;
  element('gesture-captured-at').textContent = draft ? `${sideNames[draft.side]} · ${new Date(draft.capturedAt).toLocaleString('zh-CN')} · 快照，不随当前姿态更新` : '尚未采集';
  const body = element('gesture-feedback-body');
  body.replaceChildren();
  for (let channel = 0; channel < 6; channel++) {
    const row = document.createElement('tr');
    for (const value of [`CH${channel}`, online ? current.angles[channel] : '—', draft?.angles[channel] ?? '—', draft?.noise[channel] ?? '—']) {
      const cell = document.createElement('td'); cell.textContent = value; row.append(cell);
    }
    body.append(row);
  }
}
element('gesture-capture').addEventListener('click', () => {
  if (!valid(hand()) || controlIsBusy() || capture) return;
  draft = null;
  element('gesture-ack').checked = false;
  capture = { side: hand().id, lastSequence: hand().sequence, startedAt: Date.now(), samples: [] };
  message('正在采集新反馈样本，未发送设备命令。'); renderCapture();
});
element('gesture-cancel').addEventListener('click', () => stopCapture('姿态采集已取消，未发送设备命令。'));
element('gesture-side').addEventListener('change', () => { draft = null; element('gesture-ack').checked = false; renderCapture(); });
for (const id of ['gesture-name', 'gesture-ack']) element(id).addEventListener('input', renderCapture);
element('gesture-save-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (element('gesture-save').disabled || !draft) return;
  let record;
  try { record = cleanRecord({ ...draft, id: newId(), name: element('gesture-name').value.trim(), note: element('gesture-note').value, createdAt: new Date().toISOString() }); }
  catch (error) { message(`不能保存：${error.message}`, true); return; }
  if (!await persist([record, ...records])) return;
  selectedId = record.id; draft = null; element('gesture-ack').checked = false;
  message(`已保存“${record.name}”，未写入设备，尚未验证回放。`); renderCapture(); renderLibrary();
});
window.addEventListener('hand-feedback', event => {
  const previousToken = feedback?.controlToken;
  feedback = event.detail;
  if (capture) {
    const current = hand();
    if (!valid(current) || feedback?.control?.busy || (previousToken && previousToken !== feedback?.controlToken)) stopCapture('连接、故障或控制状态改变，采集中止。');
    else if (current.sequence < capture.lastSequence) stopCapture('服务采样序号重置，采集中止。');
    else if (current.sequence > capture.lastSequence) {
      capture.lastSequence = current.sequence;
      capture.samples.push(structuredClone({ sequence: current.sequence, sampledAt: current.sampledAt, angles: current.angles, forces: current.forces, currents: current.currents, faultBytes: current.faultBytes }));
      if (capture.samples.length === 10) {
        try {
          draft = { side: capture.side, ...capturePose(capture.samples), samples: capture.samples, capturedAt: current.sampledAt };
          message('快照采集完成，待目视核对并保存。未发送设备命令。');
        } catch (error) { message(error.message, true); }
        capture = null;
      }
    }
  }
  renderCapture();
});
setInterval(() => {
  if (capture && (!valid(hand()) || Date.now() - capture.startedAt > 10000)) stopCapture('反馈失效或采集超时，未保存不完整姿态。');
  renderCapture();
}, 500);

function actionButton(icon, label, action) {
  const button = document.createElement('button'); button.type = 'button'; button.className = 'icon-button'; button.title = label; button.setAttribute('aria-label', label);
  const symbol = document.createElement('i'); symbol.dataset.lucide = icon; button.append(symbol); button.addEventListener('click', action); return button;
}
function renderLibrary() {
  element('gesture-count').textContent = `${records.length} / 100`;
  element('gesture-export').disabled = !records.length;
  element('gesture-import').disabled = !storageHealthy;
  const query = element('gesture-search').value.trim().toLocaleLowerCase();
  const side = element('gesture-filter-side').value;
  const visible = records.filter(record => (side === 'all' || record.side === side) && `${record.name} ${record.note}`.toLocaleLowerCase().includes(query));
  element('gesture-empty').hidden = visible.length > 0;
  element('gesture-empty').querySelector('span').textContent = records.length ? '没有匹配的手势' : '暂无手势';
  element('gesture-list-body').replaceChildren();
  for (const record of visible) {
    const row = document.createElement('tr');
    if (record.id === selectedId) row.className = 'gesture-selected';
    for (const value of [record.name, sideNames[record.side], new Date(record.capturedAt).toLocaleString('zh-CN'), record.note || '—']) {
      const cell = document.createElement('td'); cell.textContent = value; row.append(cell);
    }
    const actions = document.createElement('td');
    actions.className = 'gesture-row-actions';
    const execute = actionButton('play', `执行 ${record.name}`, async () => {
      try {
        if (capture) stopCapture('执行手势，姿态采集已取消。');
        let warning = '';
        await runGestureTasks([{ kind: 'gesture', gesture: record }], { onProgress: (_, phase, text) => {
          if (phase === 'warning') warning = text;
          message(`${sideNames[record.side]} · ${record.name}：${text}`);
        } });
        message(`${sideNames[record.side]} · ${record.name}：执行完成。${warning}`);
      } catch (error) { message(error.message, true); }
    });
    execute.dataset.executeSide = record.side;
    actions.append(execute);
    const add = actionButton('list-plus', `加入任务 ${record.name}`, () => window.dispatchEvent(new CustomEvent('task-add-gesture', { detail: { id: record.id } })));
    add.dataset.taskAdd = 'true'; actions.append(add);
    actions.append(actionButton('eye', `查看 ${record.name}`, () => { selectedId = record.id; renderLibrary(); }));
    actions.append(actionButton('pencil', `编辑 ${record.name}`, () => {
      editingId = record.id; element('gesture-edit-name').value = record.name; element('gesture-edit-note').value = record.note; element('gesture-edit-dialog').showModal();
    }));
    actions.append(actionButton('trash-2', `删除 ${record.name}`, () => {
      deletingId = record.id; element('gesture-delete-name').textContent = `${sideNames[record.side]} · ${record.name}`; element('gesture-delete-dialog').showModal();
    }));
    row.append(actions); element('gesture-list-body').append(row);
  }
  const selected = records.find(record => record.id === selectedId);
  element('gesture-detail').hidden = !selected;
  if (selected) {
    element('gesture-detail-title').textContent = selected.name;
    element('gesture-detail-meta').textContent = `${sideNames[selected.side]} · 六通道归一化姿态 · 最大偏差 ${Math.max(...selected.noise)} · 未验证回放`;
    element('gesture-detail-values').replaceChildren();
    selected.angles.forEach((angle, channel) => {
      const cell = document.createElement('div'); const label = document.createElement('span'); label.textContent = `CH${channel}`;
      const value = document.createElement('strong'); value.textContent = angle; cell.append(label, value); element('gesture-detail-values').append(cell);
    });
  }
  window.lucide?.createIcons(); renderCapture(); updateExecutionButtons();
}
function updateExecutionButtons() {
  const reasons = new Map();
  for (const button of document.querySelectorAll('[data-execute-side]')) {
    const reason = gestureBlockReason(button.dataset.executeSide);
    reasons.set(button.dataset.executeSide, reason);
    button.disabled = Boolean(reason);
    button.title = reason || button.getAttribute('aria-label');
    button.setAttribute('aria-describedby', 'gesture-execution-status');
  }
  const unique = new Set(reasons.values());
  element('gesture-execution-status').textContent = reasons.size === 0 ? '暂无可执行手势' :
    unique.size === 1 ? ([...unique][0] ? `暂不可执行：${[...unique][0]}` : '手势执行就绪') :
      [...reasons].map(([side, reason]) => `${sideNames[side]}：${reason || '可执行'}`).join('；');
  element('gesture-execution-status').classList.toggle('fault', controlNeedsReview());
  element('gesture-review').hidden = !controlNeedsReview();
  element('gesture-review').disabled = controlIsBusy();
  for (const button of document.querySelectorAll('[data-task-add]')) button.disabled = controlIsBusy();
}
element('gesture-review').addEventListener('click', () => {
  selectTab('control');
  element('control-diagnostics').open = true;
  element('control-review').scrollIntoView({ block: 'center' });
  element('control-review').focus();
  if (!element('control-review').disabled) element('control-review').click();
});
window.addEventListener('control-ui-change', () => { updateExecutionButtons(); renderCapture(); });
for (const id of ['gesture-search', 'gesture-filter-side']) element(id).addEventListener('input', renderLibrary);
element('gesture-edit-cancel').addEventListener('click', () => element('gesture-edit-dialog').close());
element('gesture-edit-form').addEventListener('submit', async event => {
  event.preventDefault();
  const name = element('gesture-edit-name').value.trim();
  if (!name) return;
  if (await persist(records.map(record => record.id === editingId ? { ...record, name, note: element('gesture-edit-note').value } : record))) {
    element('gesture-edit-dialog').close(); message('手势信息已更新，原始姿态未更改。');
  }
});
element('gesture-delete-cancel').addEventListener('click', () => element('gesture-delete-dialog').close());
element('gesture-delete-confirm').addEventListener('click', async () => {
  if (await persist(records.filter(record => record.id !== deletingId))) { element('gesture-delete-dialog').close(); message('手势已删除。'); }
});
element('gesture-export').addEventListener('click', () => {
  const url = URL.createObjectURL(new Blob([serialize(records)], { type: 'application/json' }));
  const link = document.createElement('a'); link.href = url; link.download = `rh56-gestures-${new Date().toISOString().slice(0, 10)}.json`; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
});
element('gesture-import').addEventListener('click', () => element('gesture-import-file').click());
element('gesture-import-file').addEventListener('change', async event => {
  const file = event.target.files[0];
  try {
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) throw new Error('文件不能超过 2 MB');
    const incoming = parseLibrary(await file.text());
    const existing = new Set(records.map(record => record.id));
    const additions = incoming.filter(record => !existing.has(record.id));
    if (await persist([...additions, ...records])) message(`已导入 ${additions.length} 条到共享库；同 ID 的已有记录保持不变，全部仍为未验证回放。`);
  } catch (error) { message(`导入失败，原有记录未更改：${error.message}`, true); }
  finally { event.target.value = ''; }
});
window.addEventListener('shared-library-change', event => {
  if (!loaded || !event.detail.changed.includes('gestures')) return;
  if (event.detail.source === 'remote' && (element('gesture-edit-dialog').open || element('gesture-delete-dialog').open)) {
    storageHealthy = false; message('手势已在其他页面变化，编辑内容保留；请刷新后重新核对再保存。', true); renderCapture(); return;
  }
  try { records = parseLibrary(JSON.stringify(getLibrary().gestures)); renderLibrary(); window.dispatchEvent(new Event('gesture-library-change')); }
  catch (error) { storageHealthy = false; message(error.message, true); renderCapture(); }
});
window.addEventListener('shared-library-error', event => { storageHealthy = false; message(`共享库同步失败，请刷新后再保存：${event.detail}`, true); renderCapture(); });
window.addEventListener('hashchange', () => selectTab(tabFromHash()));
selectTab(tabFromHash());
export const gesturesReady = load();
renderLibrary(); renderCapture();