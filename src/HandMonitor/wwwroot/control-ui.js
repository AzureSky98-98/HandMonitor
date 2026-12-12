import { newId } from './shared-library.js';

const element = id => document.getElementById(id);
const sideNames = { left: '左手', right: '右手' };
const channelNames = ['小拇指弯曲', '无名指弯曲', '中指弯曲', '食指弯曲', '拇指弯曲', '拇指旋转'];
let payload = null;
let plan = null;
let busy = false;
let uncertain = false;
let initialized = false;
let review = null;
let contextVersion = 0;
let wasLocked = false;
let taskSides = new Set();

function cancelPendingPreview() { contextVersion++; }

function controlBlockReason(hand, ownsOperation = false, settings = {}) {
  if (!ownsOperation && (busy || payload?.control?.busy)) return '正在执行或复核，暂不可再次提交';
  if (uncertain) return '上次执行结果待核查，尚不能继续试动';
  if (!payload?.control) return '控制服务不可用';
  if (payload.control.locked) return `异常锁定：${payload.control.incident?.reason || payload.control.reason || '尚未完成核查与恢复'}`;
  if (!fresh(hand)) return '当前手离线或反馈已过期';
  if (hand.faultBytes?.some(value => value !== 0)) return '当前手报告设备故障';
  if (!element('control-debug-mode').checked) return '调试模式未开启';
  const speed = settings.speed ?? Number(element('control-speed').value);
  const force = settings.force ?? Number(element('control-force').value);
  if (!Number.isInteger(speed) || speed < 10 || speed > 100) return '速度范围为 10–100';
  if (!Number.isInteger(force) || force < 50 || force > 1000) return '力限范围为 50–1000';
  return '';
}

function angleBlockReason(hand) {
  const reason = controlBlockReason(hand);
  if (reason) return reason;
  if (!element('angle-target').value || !element('angle-target').checkValidity()) return '目标必须是 0–1000 的整数';
  const difference = Number(element('angle-target').value) - hand.angles[Number(element('control-channel').value)];
  if (difference === 0) return '目标与当前反馈相同，没有新的位移';
  return '';
}

function selectedHand() { return payload?.hands?.find(hand => hand.id === element('control-side').value); }
function fresh(hand) { return hand?.connected && hand.angles?.length === 6 && Date.now() - Date.parse(hand.sampledAt) < 2500; }
function report(message, error = false) {
  element('control-message').textContent = message;
  element('control-message').classList.toggle('fault', error);
}
function syncTarget() {
  const hand = selectedHand();
  if (!fresh(hand)) return;
  const value = hand.angles[Number(element('control-channel').value)];
  element('angle-target').value = value;
  element('angle-range').value = value;
  render();
}
function render() {
  const hand = selectedHand();
  const current = fresh(hand);
  const channel = Number(element('control-channel').value);
  const target = Number(element('angle-target').value);
  const difference = current ? target - hand.angles[channel] : null;
  element('control-current').textContent = current ? hand.angles[channel] : '—';
  element('control-delta').textContent = difference === null ? '尚无有效反馈' : `拟定变化 ${difference > 0 ? '+' : ''}${difference}`;
  const incident = payload?.control?.incident;
  const locked = Boolean(payload?.control?.locked);
  if (locked && !wasLocked) element('control-diagnostics').open = true;
  wasLocked = locked;
  const reviewSide = incident?.side || element('control-side').value;
  element('control-review').disabled = busy || !payload?.control || Boolean(payload.control.busy);
  element('control-review').title = `只读核查${sideNames[reviewSide]}，不写设备`;
  element('control-incident').textContent = payload?.control?.locked ? `${sideNames[incident?.side] || '手部待核实'}：${payload.control.reason}` : '';
  element('control-evidence').hidden = !incident;
  if (incident) {
    const values = array => array?.map(value => value === 65535 ? '-1' : value).join(', ') || '未记录';
    element('control-evidence').textContent = `异常时间：${new Date(incident.at).toLocaleString('zh-CN')}\n最近尝试写入地址：${incident.write?.address ?? '未记录'}\n执行前反馈：${values(incident.before?.angles)}\n执行前设备目标：${values(incident.before?.targets)}\n最近拟写值：${values(incident.write?.values)}\n最后成功读取：${values(incident.lastRead?.angles)}${incident.lastReadAt ? `（${new Date(incident.lastReadAt).toLocaleTimeString('zh-CN')}）` : '（旧日志可能未保存失败采样，请只读核查当前状态）'}`;
  }
  for (const id of ['angle-range', 'angle-target']) element(id).disabled = busy;
  element('angle-sync').disabled = busy || !current;
  const settingsReason = controlBlockReason(hand);
  element('limits-preview').disabled = Boolean(settingsReason);
  element('limits-preview').title = settingsReason || '应用当前速度和力限';
  element('control-debug-state').textContent = element('control-debug-mode').checked ? '已开启' : '未开启';
  const reason = angleBlockReason(hand);
  element('angle-preview').disabled = Boolean(reason);
  element('angle-preview').title = reason || '向当前选中通道提交一次命令';
  element('angle-preview').setAttribute('aria-describedby', 'angle-availability');
  element('angle-availability').textContent = reason ? `暂不可执行：${reason}` : `${sideNames[hand.id]} CH${channel} · ${hand.angles[channel]} → ${target}`;
  element('control-status').textContent = reason || '就绪';
  for (const id of ['control-side', 'control-channel', 'control-speed', 'control-force']) element(id).disabled = busy || Boolean(plan);
  element('control-targets').replaceChildren();
  for (let index = 0; index < 6; index++) {
    const cell = document.createElement('div');
    cell.className = index === channel ? 'selected-target' : '';
    const name = document.createElement('span'); name.textContent = `CH${index} · ${channelNames[index]}`;
    const value = document.createElement('strong'); value.textContent = current ? hand.angles[index] : '—';
    cell.append(name, value); element('control-targets').append(cell);
  }
  updateReview();
  window.dispatchEvent(new Event('control-ui-change'));
}
export function gestureBlockReason(side, settings = {}) {
  return controlBlockReason(payload?.hands?.find(hand => hand.id === side), false, settings);
}
export function controlIsBusy() { return busy || Boolean(payload?.control?.busy); }
export function controlNeedsReview() { return uncertain || Boolean(payload?.control?.locked); }
export async function runGestureTasks(nodes, { signal, onProgress = () => {}, parallel = false, laneSignals = {}, name = '单次手势', libraryRevision = null } = {}) {
  if (!Array.isArray(nodes) || !nodes.length || nodes.length > 100) throw new Error('任务需要 1–100 个节点');
  const snapshot = structuredClone(nodes).map(node => ({ ...node, id: node.id || newId(),
    side: node.kind === 'gesture' ? node.gesture?.side : node.side || element('control-side').value,
    ...(node.kind === 'gesture' ? { speed: node.speed ?? Number(element('control-speed').value), force: node.force ?? Number(element('control-force').value) } : {}) }));
  for (const node of snapshot) {
    if (node.kind === 'wait') {
      if (!Number.isFinite(node.seconds) || node.seconds < 0.1 || node.seconds > 300) throw new Error('等待时间范围为 0.1–300 秒');
      if (parallel && !['left', 'right'].includes(node.side)) throw new Error('等待节点必须指定左手或右手轨道');
    } else if (node.kind !== 'gesture' || !['left', 'right'].includes(node.gesture?.side) ||
        !Array.isArray(node.gesture.angles) || node.gesture.angles.length !== 6 ||
        !node.gesture.angles.every(value => Number.isInteger(value) && value >= 0 && value <= 1000)) throw new Error('手势缺失或角度数据无效');
  }
  const side = snapshot.find(node => node.kind === 'gesture')?.gesture.side || element('control-side').value;
  const sides = new Set(snapshot.map(node => node.kind === 'gesture' ? node.gesture.side : node.side || side));
  for (const node of snapshot) {
    const reason = gestureBlockReason(node.side, node);
    if (reason) throw new Error(`${sideNames[node.side]}：${reason}`);
  }
  const version = contextVersion;
  const token = payload.controlToken;
  const runId = newId();
  let archived = false;
  let warning = false;
  let failure = null;
  let status = 'failed';
  let finishMessage = '';
  let halted = false;
  taskSides = sides; busy = true; render();
  function guard(handSide, node) {
    if (halted || signal?.aborted || laneSignals[handSide]?.aborted || contextVersion !== version || payload?.controlToken !== token || document.hidden)
      throw new Error('剩余任务已停止；已发出的动作不会被撤销');
    const issue = controlBlockReason(payload?.hands?.find(hand => hand.id === handSide), true, node);
    if (issue) throw new Error(issue);
  }
  const indexed = snapshot.map((node, index) => ({ node, index, side: node.kind === 'gesture' ? node.gesture.side : node.side || side }));
  const lanes = parallel ? [...sides].map(handSide => indexed.filter(item => item.side === handSide)) : [indexed];
  async function runLane(items) {
    let handSide = items[0].side;
    try {
    for (const { index, node, side: currentSide } of items) {
      handSide = currentSide;
      guard(handSide, node);
      let completionPhase = 'done';
      let completionMessage = '已完成';
      onProgress(index, 'running', node.kind === 'wait' ? `等待 ${node.seconds} 秒` : `正在执行 ${node.gesture.name}`);
      await post(`/api/runs/${runId}/events`, { nodeId: node.id, phase: 'running' });
      guard(handSide, node);
      if (node.kind === 'wait') {
        const until = Date.now() + node.seconds * 1000;
        while (Date.now() < until) { guard(handSide, node); await new Promise(resolve => setTimeout(resolve, Math.min(100, until - Date.now()))); }
      } else {
        const prepared = await post('/api/control/preview', { side: handSide, kind: 'pose', angles: node.gesture.angles, speed: node.speed, force: node.force, runId, nodeId: node.id });
        guard(handSide, node);
        let result;
        try { result = await post('/api/control/execute', { id: prepared.id, confirmed: true }); }
        catch (error) {
          uncertain = uncertain || error.mayHaveWritten !== false;
          if (uncertain) element('control-diagnostics').open = true;
          throw error;
        }
        if (result.reached !== true || result.settled === false) {
          warning = true;
          completionPhase = 'warning';
          completionMessage = result.message || '命令已写入，反馈有偏差；继续后续任务';
        }
      }
      await post(`/api/runs/${runId}/events`, { nodeId: node.id, phase: completionPhase, message: completionMessage });
      onProgress(index, completionPhase, completionMessage);
      guard(handSide, node);
    }
    } catch (error) {
      if (!laneSignals[handSide]?.aborted) halted = true;
      throw new Error(`${sideNames[handSide]}：${error.message}`);
    }
  }
  try {
    await post('/api/runs/start', { id: runId, name, mode: parallel ? 'parallel' : 'serial', nodes: snapshot, libraryRevision });
    archived = true;
    window.dispatchEvent(new Event('run-archive-change'));
    const results = await Promise.allSettled(lanes.map(runLane));
    const rejected = results.find(result => result.status === 'rejected');
    if (rejected) throw rejected.reason;
    status = warning ? 'warning' : 'completed'; finishMessage = warning ? '任务结束，存在反馈偏差' : '任务执行完成；未判定抓取成功';
  } catch (error) {
    failure = error; finishMessage = error.message;
    if (!uncertain && (signal?.aborted || Object.values(laneSignals).some(lane => lane.aborted) || contextVersion !== version || document.hidden)) status = 'stopped';
  } finally {
    if (archived) {
      try { await post(`/api/runs/${runId}/finish`, { status, message: finishMessage.slice(0, 4000) }); }
      catch (error) { failure = new Error(`${finishMessage}；结束归档未确认：${error.message}。已写入的服务端记录仍保留，运行 ID ${runId}`); }
    }
    taskSides = new Set(); busy = false; render(); window.dispatchEvent(new Event('run-archive-change'));
  }
  if (failure) throw failure;
}
function updateReview() {
  element('control-review-panel').hidden = !review;
  element('control-recovery-actions').hidden = !review || !payload?.control?.locked;
  const expired = !review || Date.parse(review.expiresAt) <= Date.now();
  element('control-recovery-ack').disabled = busy || expired || !review?.canRecover || !payload?.control?.locked;
  element('control-recover').disabled = element('control-recovery-ack').disabled || !element('control-recovery-ack').checked || Boolean(payload?.control?.busy);
  if (review) element('control-review-result').textContent = review.issue || (expired ? '核查已过期，请重新只读核查。' : review.canRecover ?
    `10 次采样稳定，无设备故障；核查有效期剩余 ${Math.ceil((Date.parse(review.expiresAt) - Date.now()) / 1000)} 秒。软件条件通过不代表机械安全。` : '只读核查完成，当前没有可恢复的锁定。');
}
function renderReview() {
  if (!review) return;
  element('control-review-title').textContent = `${sideNames[review.side]} · ${review.samples} 次只读核查快照`;
  element('control-review-body').replaceChildren();
  const snapshot = review.snapshot;
  for (let channel = 0; channel < 6; channel++) {
    const target = snapshot.targets?.[channel];
    const ignored = target === 65535 || target === -1;
    const values = [`CH${channel}`, snapshot.angles[channel], ignored ? '-1 忽略' : target ?? '未知',
      ignored || target == null ? '—' : snapshot.angles[channel] - target, review.spread[channel], snapshot.speeds[channel],
      snapshot.limits[channel], snapshot.forces[channel], snapshot.temperatures[channel]];
    const row = document.createElement('tr');
    for (const value of values) { const cell = document.createElement('td'); cell.textContent = value; row.append(cell); }
    element('control-review-body').append(row);
  }
  updateReview();
}
async function post(path, body) {
  const response = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Control-Token': payload?.controlToken || '' }, body: JSON.stringify(body), signal: AbortSignal.timeout(path === '/api/control/execute' ? 90000 : 30000) });
  const result = await response.json();
  if (!response.ok) {
    const error = new Error(result.error || `HTTP ${response.status}`);
    error.mayHaveWritten = result.mayHaveWritten;
    throw error;
  }
  return result;
}
async function preview(kind) {
  if (controlBlockReason(selectedHand()) || element('control-panel').hidden) return;
  if (kind !== 'limits' && element('angle-preview').disabled) return;
  if (!element('control-speed').reportValidity() || !element('control-force').reportValidity()) return;
  if ((kind === 'angle' || kind === 'single') && !element('angle-target').reportValidity()) return;
  const previewVersion = contextVersion;
  const previewToken = payload?.controlToken;
  busy = true; render();
  report(kind === 'limits' ? '正在准备参数设置。' : '正在准备角度命令。');
  try {
    plan = await post('/api/control/preview', { side: element('control-side').value, kind, channel: Number(element('control-channel').value), target: Number(element('angle-target').value), speed: Number(element('control-speed').value), force: Number(element('control-force').value) });
    if (!element('control-debug-mode').checked || contextVersion !== previewVersion || payload?.controlToken !== previewToken || document.hidden ||
        element('control-panel').hidden || !fresh(selectedHand()) || payload?.control?.locked ||
        selectedHand()?.faultBytes?.some(value => value !== 0)) {
      plan = null; report('模式、页面或连接状态已变化，本次未发送写入。', true); return;
    }
    await executePlan();
  } catch (error) { plan = null; report(`预览被拒绝：${error.message}`, true); }
  finally { busy = false; render(); }
}
element('angle-preview').addEventListener('click', () => preview('single'));
element('control-debug-mode').addEventListener('change', () => { cancelPendingPreview(); render(); });
element('control-review').addEventListener('click', async () => {
  if (element('control-review').disabled) return;
  const side = payload?.control?.incident?.side || element('control-side').value;
  review = null; plan = null;
  element('control-recovery-ack').checked = false;
  busy = true; report(`正在只读核查${sideNames[side]}，不会写设备或解除锁定。`); render();
  try { review = await post('/api/control/review', { side }); renderReview(); report('只读核查完成，未写设备。'); }
  catch (error) { report(`只读核查未完成：${error.message}。锁定未解除。`, true); }
  finally { busy = false; render(); }
});
element('control-recovery-ack').addEventListener('change', updateReview);
element('control-recover').addEventListener('click', async () => {
  if (element('control-recover').disabled || !review) return;
  const id = review.id;
  busy = true; render();
  try {
    const result = await post('/api/control/recover', { id, confirmed: true });
    uncertain = false; plan = null; review = null;
    payload.control = result.control || { ...payload.control, locked: false, reason: null, incident: null, busy: false };
    element('control-side').value = result.side;
    syncTarget();
    element('control-diagnostics').open = Boolean(payload.control.locked);
    report(result.message);
  } catch (error) {
    review = null;
    report(`恢复未完成或响应丢失：${error.message}。请核对服务状态并重新只读核查；不会重发动作。`, true);
  } finally { busy = false; render(); }
});
element('limits-preview').addEventListener('click', () => preview('limits'));
for (const id of ['control-speed', 'control-force']) element(id).addEventListener('input', render);
element('angle-sync').addEventListener('click', syncTarget);
element('angle-range').addEventListener('input', event => { element('angle-target').value = event.target.value; render(); });
element('angle-target').addEventListener('input', event => { element('angle-range').value = event.target.value; render(); });
for (const id of ['control-side', 'control-channel']) element(id).addEventListener('change', syncTarget);
element('control-side').addEventListener('change', cancelPendingPreview);
async function executePlan() {
  if (!plan) return;
  const id = plan.id;
  plan = null;
  busy = true;
  render();
  try {
    const result = await post('/api/control/execute', { id, confirmed: true });
    report(`${sideNames[result.side]}：${result.message}。实际角度 ${result.angles.join(', ')}`);
  } catch (error) {
    uncertain = error.mayHaveWritten !== false;
    if (uncertain) {
      element('control-diagnostics').open = true;
      report(`未能确认执行结果：${error.message}。不要重试；核查现场及操作日志，异常时立即断电。`, true);
    } else report(`未发送写入：${error.message}。修正后可再次操作。`, true);
  } finally {
    busy = false; render();
  }
}
window.addEventListener('hand-feedback', event => {
  const previousToken = payload?.controlToken;
  payload = event.detail;
  if (previousToken && payload && previousToken !== payload.controlToken) element('control-debug-mode').checked = false;
  for (const hand of payload?.hands || []) {
    const option = element('control-side').querySelector(`option[value="${hand.id}"]`);
    if (option) option.textContent = `${sideNames[hand.id]} · ${hand.address}`;
  }
  if (!payload || (previousToken && previousToken !== payload.controlToken) ||
      (review && review.incidentId !== (payload?.control?.incident?.id ?? null))) {
    review = null; element('control-recovery-ack').checked = false;
  }
  const activeHands = taskSides.size ? [...taskSides].map(side => payload?.hands?.find(hand => hand.id === side)) : [selectedHand()];
  if (activeHands.some(hand => !fresh(hand) || hand?.faultBytes?.some(value => value !== 0)) || payload?.control?.locked ||
      (previousToken && previousToken !== payload?.controlToken)) {
    cancelPendingPreview();
  }
  if (plan && (!payload || (previousToken && previousToken !== payload.controlToken))) {
    plan = null; report('连接或服务已变化，旧预览作废。', true);
  }
  if (!initialized && fresh(selectedHand())) { initialized = true; syncTarget(); }
  render();
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) cancelPendingPreview();
});
window.addEventListener('workspace-tab-change', cancelPendingPreview);
window.addEventListener('beforeunload', event => { if (busy) { event.preventDefault(); event.returnValue = ''; } });
setInterval(updateReview, 250);
window.lucide?.createIcons();
render();