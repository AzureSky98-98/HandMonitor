import { makeBaseline, summarize, csvCell } from './analysis.js';

const colors = ['#087e69', '#db7444', '#327dcc', '#a463a2', '#9b7b09', '#547782'];
const names = ['小拇指', '无名指', '中指', '食指', '拇指弯曲', '拇指旋转'];
const sides = ['left', 'right'];
const sideNames = { left: '左手', right: '右手' };
const byId = id => document.getElementById(id);
const storageKey = 'rh56-mapping-experiments-v1';
const state = { hands: {}, histories: { left: [], right: [] }, baselines: {}, selected: 'left', baselineCapture: null, active: null, completed: null, records: [], lastSequences: {}, online: false };
const icons = () => window.lucide?.createIcons();
const formatTime = timestamp => new Date(timestamp).toLocaleTimeString('zh-CN', { hour12: false });
const fresh = hand => Boolean(state.online && hand?.connected && hand.angles?.length === 6 && Date.now() - Date.parse(hand.sampledAt) < 2500);
const emptyAnalysis = () => ({ peaks: Array(6).fill(0), limits: Array(6).fill(Number(byId('threshold').value)), candidates: [], label: '尚无实验数据' });

for (const side of sides) {
  const container = byId(`hand-${side}`).querySelector('[data-channels]');
  for (let channel = 0; channel < 6; channel++) {
    const row = document.createElement('div');
    row.className = 'channel-row';
    row.innerHTML = `<span class="channel-name"><span class="swatch" style="background:${colors[channel]}"></span><strong>CH${channel}</strong><small>${names[channel]}</small></span><span class="value" data-angle>—</span><span class="delta" data-delta>—</span><span data-force>—</span><span data-current>—</span>`;
    container.append(row);
  }
}
byId('peaks').innerHTML = colors.map((color, channel) => `<div class="peak-item"><div class="peak-label"><span>CH${channel}</span><strong class="peak-number">0</strong></div><div class="peak-track"><div class="peak-fill" style="background:${color}"></div></div><div class="peak-threshold">阈值 10</div></div>`).join('');

function chart(side) {
  const canvas = byId(`hand-${side}`).querySelector('canvas');
  const bounds = canvas.getBoundingClientRect();
  const ratio = window.devicePixelRatio || 1;
  if (canvas.width !== Math.round(bounds.width * ratio) || canvas.height !== Math.round(bounds.height * ratio)) {
    canvas.width = Math.round(bounds.width * ratio);
    canvas.height = Math.round(bounds.height * ratio);
  }
  const context = canvas.getContext('2d');
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  const width = bounds.width;
  const height = bounds.height;
  context.clearRect(0, 0, width, height);
  context.font = '10px Bahnschrift, sans-serif';
  for (const value of [0, 500, 1000]) {
    const vertical = 30 + (1 - value / 1000) * (height - 47);
    context.strokeStyle = '#dce5de';
    context.beginPath(); context.moveTo(30, vertical); context.lineTo(width - 6, vertical); context.stroke();
    context.fillStyle = '#839087'; context.fillText(String(value), 0, vertical + 3);
  }
  const now = Date.now();
  const history = state.histories[side];
  for (let channel = 0; channel < 6; channel++) {
    context.beginPath(); context.strokeStyle = colors[channel]; context.lineWidth = 1.7;
    let previous = null;
    for (const sample of history) {
      const horizontal = 30 + ((sample.time - (now - 30000)) / 30000) * (width - 36);
      const vertical = 30 + (1 - sample.angles[channel] / 1000) * (height - 47);
      if (horizontal < 30) { previous = null; continue; }
      if (previous === null || sample.time - previous > 2000) context.moveTo(horizontal, vertical);
      else context.lineTo(horizontal, vertical);
      previous = sample.time;
    }
    context.stroke();
  }
}

function renderHands() {
  for (const side of sides) {
    const panel = byId(`hand-${side}`);
    const hand = state.hands[side];
    panel.querySelector('.hand-heading code').textContent = hand?.address || '未配置';
    const valid = fresh(hand);
    const badge = panel.querySelector('[data-state]');
    badge.textContent = valid ? '在线' : '数据失效';
    badge.className = `state-badge ${valid ? 'online' : 'offline'}`;
    panel.classList.toggle('stale', !valid);
    panel.querySelector('[data-sample]').textContent = hand?.sampledAt ? `最近成功 ${formatTime(hand.sampledAt)} · #${hand.sequence}` : '尚无有效样本';
    const fault = panel.querySelector('[data-fault]');
    const hasFault = valid && hand.faultBytes?.some(value => value !== 0);
    fault.textContent = valid ? (hasFault ? `故障线序 ${hand.faultBytes.join(' / ')}` : '故障字节全零') : '故障状态未知';
    fault.classList.toggle('fault', Boolean(hasFault));
    panel.querySelector('[data-error]').textContent = !valid ? (hand?.error || '服务不可用或数据已过期') : '';
    const baseline = state.baselines[side];
    panel.querySelectorAll('[data-channels] .channel-row').forEach((row, channel) => {
      row.querySelector('[data-angle]').textContent = valid ? hand.angles[channel] : '—';
      row.querySelector('[data-force]').textContent = valid ? hand.forces[channel] : '—';
      row.querySelector('[data-current]').textContent = valid ? hand.currents[channel] : '—';
      const difference = valid && baseline ? hand.angles[channel] - baseline.angles[channel] : null;
      const delta = row.querySelector('[data-delta]');
      delta.textContent = difference === null ? '—' : `${difference > 0 ? '+' : ''}${difference}`;
      delta.classList.toggle('changed', difference !== null && Math.abs(difference) >= Math.max(Number(byId('threshold').value), baseline.noise[channel] * 3 + 2));
    });
    chart(side);
  }
}

function renderExperiment() {
  const busy = Boolean(state.active || state.baselineCapture);
  const valid = fresh(state.hands[state.selected]);
  const baseline = state.baselines[state.selected];
  const hasFault = state.hands[state.selected]?.faultBytes?.some(value => value !== 0);
  byId('baseline').disabled = busy || !valid || hasFault;
  byId('record').disabled = busy || !valid || hasFault || !baseline || Date.now() - baseline.createdAt > 60000 || !byId('threshold').checkValidity();
  byId('stop').disabled = !busy;
  byId('finger').disabled = busy;
  byId('threshold').disabled = busy;
  document.querySelectorAll('input[name="side"]').forEach(input => { input.disabled = busy; });
  byId('save').disabled = !state.completed || state.completed.saved;
  const experiment = state.active || state.completed;
  const analysis = experiment ? summarize(experiment.samples, experiment.baseline, experiment.threshold) : emptyAnalysis();
  byId('candidate').textContent = analysis.label;
  const elapsed = experiment ? (experiment.endedAt || Date.now()) - experiment.startedAt : 0;
  byId('duration').textContent = `${String(Math.floor(elapsed / 60000)).padStart(2, '0')}:${String(Math.floor(elapsed / 1000) % 60).padStart(2, '0')}`;
  byId('sample-count').textContent = experiment?.samples.length || 0;
  byId('noise').textContent = baseline ? Math.max(...baseline.noise) : '—';
  byId('result-detail').textContent = experiment ? `连续 3 个有效样本超过阈值 · ${experiment.outcome || '记录中'} · ${sideNames[experiment.side]} / ${experiment.finger}` : baseline ? '基线已采集 · 尚无实验数据' : '等待基线';
  document.querySelectorAll('.peak-item').forEach((item, channel) => {
    item.querySelector('.peak-number').textContent = analysis.peaks[channel];
    item.querySelector('.peak-fill').style.width = `${Math.min(100, analysis.peaks[channel] / 200 * 100)}%`;
    item.querySelector('.peak-threshold').textContent = `阈值 ${analysis.limits[channel]}`;
  });
}

function setExperimentStatus(text, active = false) {
  byId('experiment-status').textContent = text;
  byId('experiment-status').classList.toggle('recording', active);
}

function finish(reason) {
  if (state.active) {
    state.active.endedAt = Date.now();
    state.active.outcome = reason;
    state.completed = state.active;
    state.active = null;
    setExperimentStatus(reason);
  }
  if (state.baselineCapture) {
    state.baselineCapture = null;
    setExperimentStatus(`基线采集中止：${reason}`);
  }
  renderExperiment();
}

function accept(hand) {
  const prior = state.hands[hand.id];
  state.hands[hand.id] = hand;
  if (prior && (hand.sequence < prior.sequence || (!prior.connected && hand.connected))) {
    delete state.baselines[hand.id];
    if (state.selected === hand.id) finish('连接重建，需重新采集基线');
  }
  if (!fresh(hand)) {
    delete state.baselines[hand.id];
    if (state.selected === hand.id) finish('数据失效，记录已中止');
    return;
  }
  if (hand.faultBytes.some(value => value !== 0) && state.selected === hand.id) {
    finish('设备报告故障，记录已中止');
    delete state.baselines[hand.id];
  }
  const signature = `${hand.sequence}/${hand.sampledAt}`;
  if (state.lastSequences[hand.id] === signature) return;
  state.lastSequences[hand.id] = signature;
  const history = state.histories[hand.id];
  history.push({ time: Date.parse(hand.sampledAt), angles: hand.angles.slice() });
  while (history.length && history[0].time < Date.now() - 30000) history.shift();
  const sample = { time: hand.sampledAt, sequence: hand.sequence, angles: hand.angles.slice(), forces: hand.forces.slice(), currents: hand.currents.slice(), faultBytes: hand.faultBytes.slice() };
  const capture = state.baselineCapture;
  if (capture?.side === hand.id) {
    capture.samples.push(sample);
    setExperimentStatus(`采集静止基线 ${capture.samples.length} / 10`, true);
    if (capture.samples.length >= 10) {
      const baseline = makeBaseline(capture.samples);
      state.baselineCapture = null;
      if (Math.max(...baseline.noise) > 12) { setExperimentStatus('基线变化过大，请重新采集'); }
      else {
        state.baselines[hand.id] = { ...baseline, createdAt: Date.now(), samples: capture.samples };
        setExperimentStatus('基线就绪');
      }
    }
  }
  if (state.active?.side === hand.id) {
    state.active.samples.push(sample);
    if (Date.now() - state.active.startedAt >= 120000 || state.active.samples.length >= 480) finish('达到记录上限');
  }
}

async function poll() {
  try {
    const response = await fetch('/api/state', { cache: 'no-store', signal: AbortSignal.timeout(1800) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const payload = await response.json();
    if ((payload.readOnly !== true && payload.feedbackReadOnly !== true) || !Array.isArray(payload.hands)) throw new Error('Unexpected server response');
    window.dispatchEvent(new CustomEvent('hand-feedback', { detail: payload }));
    state.online = true;
    for (const hand of payload.hands) if (sides.includes(hand.id)) accept(hand);
    const count = sides.filter(side => fresh(state.hands[side])).length;
    byId('server-status').textContent = `${count} / 2 在线`;
    byId('last-update').textContent = `最近刷新 ${formatTime(Date.now())}`;
  } catch {
    window.dispatchEvent(new CustomEvent('hand-feedback', { detail: null }));
    state.online = false;
    state.baselines = {};
    finish('服务连接中断，记录已中止');
    byId('server-status').textContent = '服务离线';
  }
  renderHands();
  renderExperiment();
  setTimeout(poll, 250);
}

function persist() {
  try { localStorage.setItem(storageKey, JSON.stringify(state.records)); byId('storage-status').textContent = ''; }
  catch { byId('storage-status').textContent = '本机存储失败，请立即导出 CSV；关闭页面可能丢失本次记录。'; }
}

function renderRecords() {
  const body = byId('records-body');
  body.replaceChildren();
  for (const record of state.records.slice().reverse()) {
    const row = document.createElement('tr');
    const analysis = summarize(record.samples, record.baseline, record.threshold);
    const values = [formatTime(record.startedAt), `${sideNames[record.side]} / ${record.finger}`, analysis.label, record.confirmed || '未确认', record.samples.length, `${record.outcome}${record.note ? ` / ${record.note}` : ''}`];
    for (const value of values) { const cell = document.createElement('td'); cell.textContent = value; row.append(cell); }
    const actionCell = document.createElement('td');
    const button = document.createElement('button');
    button.className = 'icon-button'; button.title = '导出该实验原始 CSV'; button.setAttribute('aria-label', '导出该实验原始 CSV');
    button.innerHTML = '<i data-lucide="download"></i>';
    button.addEventListener('click', () => exportRecords([record]));
    actionCell.append(button); row.append(actionCell); body.append(row);
  }
  byId('record-count').textContent = state.records.length;
  byId('empty-records').hidden = state.records.length > 0;
  byId('export').disabled = state.records.length === 0;
  byId('clear').disabled = state.records.length === 0;
  icons();
}

function exportRecords(records) {
  const header = ['experiment_id','side','address','observed_finger','manual_mapping','outcome','note','phase','sample_time','sequence','channel','angle','baseline','delta','force_g','current_ma','threshold','noise','fault_wire_bytes'];
  const rows = [header];
  for (const record of records) {
    for (const phase of ['baseline', 'experiment']) {
      const samples = phase === 'baseline' ? record.baseline.samples : record.samples;
      for (const sample of samples) for (let channel = 0; channel < 6; channel++) {
        rows.push([record.id,record.side,record.address,record.finger,record.confirmed,record.outcome,record.note,phase,sample.time,sample.sequence,`CH${channel}`,sample.angles[channel],record.baseline.angles[channel],sample.angles[channel]-record.baseline.angles[channel],sample.forces[channel],sample.currents[channel],Math.max(record.threshold,Math.ceil(record.baseline.noise[channel]*3+2)),record.baseline.noise[channel],sample.faultBytes.join(' ')]);
      }
    }
  }
  const blob = new Blob(['\uFEFF' + rows.map(row => row.map(csvCell).join(',')).join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a'); link.href = url; link.download = `rh56-experiments-${new Date().toISOString().replaceAll(':','-')}.csv`; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

byId('baseline').addEventListener('click', () => {
  if (!fresh(state.hands[state.selected]) || state.active) return;
  state.completed = null;
  delete state.baselines[state.selected];
  state.baselineCapture = { side: state.selected, samples: [] };
  setExperimentStatus('采集静止基线 0 / 10', true);
  renderExperiment();
});
byId('record').addEventListener('click', () => {
  const hand = state.hands[state.selected];
  const baseline = state.baselines[state.selected];
  if (!fresh(hand) || !baseline || !byId('threshold').checkValidity() || Date.now()-baseline.createdAt > 60000) return;
  state.completed = null;
  state.active = { id: crypto.randomUUID(), side: state.selected, address: hand.address, finger: byId('finger').value, threshold: Number(byId('threshold').value), baseline: structuredClone(baseline), startedAt: Date.now(), samples: [], confirmed: '', note: '' };
  byId('confirmed').value = ''; byId('note').value = '';
  setExperimentStatus('正在记录', true);
  renderExperiment();
});
byId('stop').addEventListener('click', () => finish('人工结束'));
document.querySelectorAll('input[name="side"]').forEach(input => input.addEventListener('change', () => {
  state.selected = input.value; state.completed = null;
  setExperimentStatus(state.baselines[input.value] ? '基线就绪' : '未采集基线'); renderExperiment();
}));
byId('threshold').addEventListener('input', renderExperiment);
byId('save').addEventListener('click', () => {
  if (!state.completed || state.completed.saved) return;
  if (state.records.length >= 20) { byId('storage-status').textContent = '已达到 20 条记录上限，请先导出并清空记录。'; return; }
  state.completed.confirmed = byId('confirmed').value;
  state.completed.note = byId('note').value.trim();
  state.completed.saved = true;
  state.records.push(structuredClone(state.completed));
  persist(); renderRecords(); renderExperiment(); setExperimentStatus('实验已保存');
});
byId('export').addEventListener('click', () => exportRecords(state.records));
byId('clear').addEventListener('click', () => byId('confirm-clear').showModal());
byId('confirm-clear').addEventListener('close', event => {
  if (event.target.returnValue === 'confirm') { state.records = []; persist(); renderRecords(); }
});
window.addEventListener('beforeunload', event => {
  if (state.active || (state.completed && !state.completed.saved)) { event.preventDefault(); event.returnValue = ''; }
});
try {
  const stored = JSON.parse(localStorage.getItem(storageKey) || '[]');
  if (Array.isArray(stored)) state.records = stored.filter(record => record?.baseline?.samples && Array.isArray(record.samples) && record.samples.length <= 480 && sides.includes(record.side)).slice(-20);
} catch { byId('storage-status').textContent = '本机历史记录无法读取。'; }
new ResizeObserver(() => sides.forEach(chart)).observe(document.querySelector('.hands'));
renderRecords(); renderExperiment(); icons(); poll();