let current = null;
let queue = Promise.resolve();
let refreshing = false;
export function newId() {
  return crypto.randomUUID ? crypto.randomUUID() : Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
}
async function request(path, body) {
  let token;
  if (body) {
    const response = await fetch('/api/state', { signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error('无法获取共享库访问令牌');
    token = (await response.json()).controlToken;
  }
  const response = await fetch(path, { method: body ? 'POST' : 'GET',
    headers: body ? { 'Content-Type': 'application/json', 'X-Control-Token': token } : {},
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15000) });
  if (response.status === 404) throw new Error('服务尚未支持共享库，请重启服务后刷新原来保存数据的页面');
  if (response.status === 403) throw new Error('共享库访问状态已变化，请刷新页面');
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || '共享库请求失败');
  return result;
}
function apply(state, source) {
  if (!state || typeof state.storeId !== 'string' || !Number.isSafeInteger(state.revision) || !state.gestures || !state.tasks)
    throw new Error('共享库响应不完整');
  if (current && current.storeId !== state.storeId) throw new Error('服务器数据源已变化，请刷新页面');
  const changed = ['gestures', 'tasks'].filter(kind => !current || JSON.stringify(current[kind]) !== JSON.stringify(state[kind]));
  current = structuredClone(state);
  window.dispatchEvent(new CustomEvent('shared-library-change', { detail: { source, changed } }));
}
export function getLibrary() { return structuredClone(current); }
export const sharedLibraryReady = (async () => {
  let state = await request('/api/library');
  const key = `rh56-shared-migration-${state.storeId}`;
  const marker = JSON.parse(localStorage.getItem(key) || 'null');
  if (!marker?.done) {
    const gestures = JSON.parse(localStorage.getItem('rh56-gesture-library-v1') || '{"schema":"rh56-gestures","version":1,"records":[]}');
    const tasks = JSON.parse(localStorage.getItem('rh56-task-library-v1') || '{"version":2,"tasks":[]}');
    if (gestures.records?.length || tasks.tasks?.length) {
      const id = marker?.id || newId();
      localStorage.setItem(key, JSON.stringify({ id, done: false }));
      state = await request('/api/library/migrate', { id, gestures, tasks });
      localStorage.setItem(key, JSON.stringify({ id, done: true }));
    }
  }
  apply(state, 'initial');
})();
function enqueue(action) {
  const result = queue.then(action);
  queue = result.catch(() => {});
  return result;
}
export async function saveLibrary(kind, data) {
  await sharedLibraryReady;
  const revision = current.revision;
  return enqueue(async () => {
    const result = await request('/api/library/save', { revision, kind, data });
    apply(result, 'save');
    return result;
  });
}
async function refresh() {
  if (!current || refreshing || document.hidden) return;
  refreshing = true;
  try { await enqueue(async () => apply(await request('/api/library'), 'remote')); }
  catch (error) { window.dispatchEvent(new CustomEvent('shared-library-error', { detail: error.message })); }
  finally { refreshing = false; }
}
setInterval(refresh, 2000);
window.addEventListener('focus', refresh);