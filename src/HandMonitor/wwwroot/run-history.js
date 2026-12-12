const element = id => document.getElementById(id);
const statuses = { completed: '命令完成', warning: '完成，有偏差', failed: '失败', stopped: '已停止', unconfirmed: '进行中 / 未确认结束', unreadable: '档案读取异常' };
let loading = false;
async function load() {
  if (loading) return;
  loading = true; element('run-history-refresh').disabled = true;
  try {
    const response = await fetch('/api/runs', { signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error(response.status === 404 ? '请重启服务以启用运行归档' : '档案列表读取失败');
    const runs = await response.json();
    element('run-history-body').replaceChildren();
    for (const run of runs) {
      const row = document.createElement('tr');
      for (const value of [run.startedAt ? new Date(run.startedAt).toLocaleString('zh-CN') : '—', run.name, statuses[run.status] || run.status]) {
        const cell = document.createElement('td'); cell.textContent = value; row.append(cell);
      }
      const links = document.createElement('td');
      for (const [suffix, label] of [['report', 'Markdown'], ['download', 'JSON']]) {
        const link = document.createElement('a'); link.href = `/api/runs/${encodeURIComponent(run.id)}/${suffix}`; link.textContent = label; link.download = ''; links.append(link, document.createTextNode(' '));
      }
      row.append(links); element('run-history-body').append(row);
    }
    element('run-history-message').textContent = runs.length ? `最近 ${runs.length} 次运行` : '暂无运行档案';
    element('run-history-message').classList.remove('fault');
  } catch (error) { element('run-history-message').textContent = error.message; element('run-history-message').classList.add('fault'); }
  finally { loading = false; element('run-history-refresh').disabled = false; }
}
element('run-history-refresh').addEventListener('click', load);
window.addEventListener('workspace-tab-change', event => { if (event.detail.name === 'tasks') load(); });
window.addEventListener('run-archive-change', load);
if (location.hash === '#tasks') load();