const element = id => document.getElementById(id);
let payload = null;
let loaded = false;
let busy = false;
let adapters = [];

function message(text, error = false) {
  element('connection-message').textContent = text;
  element('connection-message').classList.toggle('fault', error);
}
function render() {
  element('connection-fields').disabled = busy || !loaded || Boolean(payload?.control?.busy);
  for (const id of ['connection-save', 'connection-test'])
    element(id).disabled = busy || !loaded || !payload?.controlToken || Boolean(payload?.control?.busy);
  element('connection-reload').disabled = busy;
}
function updateAdapter() {
  const option = element('connection-source').selectedOptions[0];
  const adapter = adapters.find(item => item.id === option?.dataset.adapter && item.address === option.value);
  element('connection-adapter').textContent = adapter ? `${adapter.description} · ${adapter.mask} · ${adapter.up ? '已连接' : '未连接'}` : '当前电脑未找到此 IPv4，请先设置网卡静态地址';
}
function show(settings) {
  const select = element('connection-source');
  select.replaceChildren();
  for (const adapter of adapters) {
    const option = new Option(`${adapter.name} · ${adapter.address}${adapter.up ? '' : '（未连接）'}`, adapter.address);
    option.dataset.adapter = adapter.id;
    select.add(option);
  }
  let chosen = [...select.options].find(option => option.value === settings.sourceAddress && (!settings.adapterId || option.dataset.adapter === settings.adapterId));
  if (!chosen) {
    chosen = new Option(`${settings.sourceAddress}（当前不可用）`, settings.sourceAddress);
    chosen.dataset.adapter = settings.adapterId;
    select.add(chosen);
  }
  chosen.selected = true;
  updateAdapter();
  for (const side of ['left', 'right']) {
    element(`connection-${side}-enabled`).checked = settings[side].enabled;
    element(`connection-${side}-address`).value = settings[side].address;
    element(`connection-${side}-port`).value = settings[side].port;
    element(`connection-${side}-unit`).value = settings[side].unitId;
    element(`connection-${side}-result`).textContent = '尚未检测';
    element(`connection-${side}-result`).classList.remove('fault');
  }
}
function draft() {
  const selected = element('connection-source').selectedOptions[0];
  const endpoint = side => ({ enabled: element(`connection-${side}-enabled`).checked,
    address: element(`connection-${side}-address`).value.trim(), port: Number(element(`connection-${side}-port`).value),
    unitId: Number(element(`connection-${side}-unit`).value) });
  return { sourceAddress: selected?.value || '', adapterId: selected?.dataset.adapter || '', left: endpoint('left'), right: endpoint('right') };
}
async function request(path, body) {
  const response = await fetch(path, { method: body ? 'POST' : 'GET',
    headers: body ? { 'Content-Type': 'application/json', 'X-Control-Token': payload?.controlToken || '' } : {},
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15000) });
  if (response.status === 403) throw new Error('服务状态已变化，请刷新页面后重试');
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`);
  return result;
}
async function load() {
  if (busy) return;
  busy = true; render();
  try {
    const result = await request('/api/connections');
    adapters = result.adapters; show(result.settings); loaded = true;
    message(result.error || '已读取本机连接配置', Boolean(result.error));
  } catch (error) { message(error.message, true); }
  finally { busy = false; render(); }
}
element('connection-source').addEventListener('change', updateAdapter);
element('connection-reload').addEventListener('click', load);
element('connection-form').addEventListener('input', () => {
  for (const side of ['left', 'right']) {
    element(`connection-${side}-result`).textContent = '配置已修改，尚未检测';
    element(`connection-${side}-result`).classList.remove('fault');
  }
  message('有未保存的修改');
});
element('connection-test').addEventListener('click', async () => {
  if (busy || !element('connection-form').reportValidity()) return;
  const settings = draft(); busy = true; render(); message('正在只读检测');
  try {
    const result = await request('/api/connections/test', settings);
    for (const item of result.results) {
      const output = element(`connection-${item.side}-result`);
      output.textContent = `${item.message}${item.ok ? ` · 角度 ${item.angles.join(' / ')}${item.hasDeviceFault ? ' · 设备故障：' + item.faults.join(' / ') : ' · 无故障字节'}` : ''}`;
      output.classList.toggle('fault', !item.ok && item.stage !== 'disabled' || Boolean(item.hasDeviceFault));
    }
    message('检测完成 · 未写入设备，未保存配置');
  } catch (error) { message(error.message, true); }
  finally { busy = false; render(); }
});
element('connection-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (busy) return;
  const settings = draft(); busy = true; render();
  try {
    const result = await request('/api/connections/save', settings);
    element('control-debug-mode').checked = false;
    element('control-debug-mode').dispatchEvent(new Event('change'));
    message(result.message);
  } catch (error) { message(`${error.message}；保存结果不确定时，请重新读取配置确认`, true); }
  finally { busy = false; render(); }
});
window.addEventListener('hand-feedback', event => { payload = event.detail; render(); });
window.addEventListener('workspace-tab-change', event => { if (event.detail.name === 'connections' && !loaded) load(); });
if (location.hash === '#connections') load();