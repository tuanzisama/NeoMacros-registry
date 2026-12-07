/**
 * Minimal protected admin console (RG-3-3, §8.4 / B-R12 "受保护的管理端点 +
 * 简单页面"). One self-contained HTML page: the operator pastes a Bearer API
 * key once (kept in localStorage), the page then drives the admin JSON
 * endpoints with fetch + Authorization header — no build step, no
 * dependencies, served only through RequireAdminGuard.
 */

const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>NeoMacros Registry — Admin Console</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  :root { color-scheme: light dark; }
  body { font: 14px/1.5 system-ui, sans-serif; margin: 24px auto; max-width: 980px; padding: 0 16px; }
  h1 { font-size: 20px; } h2 { font-size: 16px; margin-top: 28px; }
  table { border-collapse: collapse; width: 100%; margin-top: 8px; }
  th, td { border: 1px solid #8884; padding: 4px 8px; text-align: left; font-size: 13px; }
  button { cursor: pointer; margin: 2px; padding: 2px 10px; }
  input { padding: 4px 6px; }
  .row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  .muted { opacity: 0.65; }
  .err { color: #c0392b; white-space: pre-wrap; }
  select, input[type=text] { min-width: 90px; }
</style>
</head>
<body>
<h1>NeoMacros Registry — Admin Console</h1>
<p class="muted">Bearer API key only; every request is role-checked server-side and audited.</p>
<div class="row">
  <input id="token" type="password" placeholder="neom_… API key" size="42">
  <button onclick="saveToken()">Save key</button>
  <button onclick="loadAll()">Refresh all</button>
  <span id="status" class="muted"></span>
</div>
<pre id="error" class="err"></pre>

<h2>Users</h2>
<table id="users"><thead><tr><th>username</th><th>displayName</th><th>email</th><th>role</th><th>banned</th><th>createdAt</th><th></th></tr></thead><tbody></tbody></table>

<h2>Reports</h2>
<div class="row">
  <label>status filter <select id="reportFilter">
    <option value="">(all)</option><option>open</option><option>resolved</option><option>dismissed</option>
  </select></label>
  <button onclick="loadReports()">Apply</button>
</div>
<table id="reports"><thead><tr><th>id</th><th>package</th><th>reporter</th><th>reason</th><th>detail</th><th>status</th><th>createdAt</th><th></th></tr></thead><tbody></tbody></table>

<h2>Strong version delete (admin — no 72h window, depended_on still enforced)</h2>
<div class="row">
  <input id="delId" type="text" placeholder="author.name" size="28">
  <input id="delVer" type="text" placeholder="1.2.3" size="10">
  <button onclick="strongDelete()">Delete version</button>
  <span class="muted">DELETE /admin/packages/:id/versions/:version</span>
</div>

<h2>Audit log (latest 50)</h2>
<table id="audit"><thead><tr><th>at</th><th>actor</th><th>action</th><th>subject</th><th>detail</th></tr></thead><tbody></tbody></table>

<script>
const $ = (id) => document.getElementById(id);
const api = {
  token: () => localStorage.getItem('adminToken') || '',
  headers: () => ({ Authorization: 'Bearer ' + api.token(), 'Content-Type': 'application/json' }),
};
async function call(method, path, body) {
  const res = await fetch(path, { method, headers: api.headers(), body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) { throw new Error(res.status + ' ' + (data && data.error ? data.error.code + ': ' + data.error.message : text)); }
  return data;
}
function fail(e) { $('error').textContent = String(e.message || e); }
function saveToken() { localStorage.setItem('adminToken', $('token').value.trim()); loadAll(); }
function esc(s) { const d = document.createElement('div'); d.textContent = s == null ? '' : String(s); return d.innerHTML; }

async function loadUsers() {
  const page = await call('GET', '/admin/users?limit=100');
  const body = $('users').tBodies[0];
  body.innerHTML = page.users.map(u => '<tr>'
    + '<td>' + esc(u.username) + '</td><td>' + esc(u.displayName) + '</td><td>' + esc(u.email) + '</td>'
    + '<td>' + esc(u.role) + '</td><td>' + (u.banned ? 'banned' : 'ok') + '</td><td>' + esc(u.createdAt) + '</td>'
    + '<td>' + (u.banned
        ? '<button onclick="ban(\\'' + u.id + '\\', false)">unban</button>'
        : '<button onclick="ban(\\'' + u.id + '\\', true)">ban</button>')
    + '</td></tr>').join('');
}
async function ban(id, banned) { try { await call('POST', '/admin/users/' + id + '/ban', { banned }); loadUsers(); } catch (e) { fail(e); } }

async function loadReports() {
  const filter = $('reportFilter').value;
  const page = await call('GET', '/admin/reports?limit=100' + (filter ? '&status=' + filter : ''));
  const body = $('reports').tBodies[0];
  body.innerHTML = page.reports.map(r => '<tr>'
    + '<td class="muted">' + esc(r.id.slice(0, 8)) + '</td><td>' + esc(r.packageId) + '</td>'
    + '<td class="muted">' + esc(r.reporter ? r.reporter.slice(0, 8) : 'anonymous') + '</td>'
    + '<td>' + esc(r.reason) + '</td><td class="muted">' + esc(r.detail) + '</td>'
    + '<td>' + esc(r.status) + '</td><td class="muted">' + esc(r.createdAt) + '</td>'
    + '<td>'
    + (r.status !== 'resolved' ? '<button onclick="dispose(\\'' + r.id + '\\', \\'resolved\\')">resolve</button>' : '')
    + (r.status !== 'dismissed' ? '<button onclick="dispose(\\'' + r.id + '\\', \\'dismissed\\')">dismiss</button>' : '')
    + (r.status !== 'open' ? '<button onclick="dispose(\\'' + r.id + '\\', \\'open\\')">re-open</button>' : '')
    + '</td></tr>').join('');
}
async function dispose(id, status) { try { await call('POST', '/admin/reports/' + id + '/disposition', { status }); loadReports(); } catch (e) { fail(e); } }

async function strongDelete() {
  const id = $('delId').value.trim(), version = $('delVer').value.trim();
  if (!id || !version) { fail(new Error('package id and version required')); return; }
  try { const out = await call('DELETE', '/admin/packages/' + encodeURIComponent(id) + '/versions/' + encodeURIComponent(version)); $('status').textContent = 'deleted ' + out.id + '@' + out.version; loadAudit(); }
  catch (e) { fail(e); }
}

async function loadAudit() {
  const rows = await call('GET', '/admin/audit?limit=50');
  const body = $('audit').tBodies[0];
  body.innerHTML = rows.entries.map(a => '<tr>'
    + '<td class="muted">' + esc(a.at) + '</td><td class="muted">' + esc(a.actor.slice(0, 8)) + '</td>'
    + '<td>' + esc(a.action) + '</td><td>' + esc(a.subject) + '</td><td class="muted">' + esc(JSON.stringify(a.detail)) + '</td></tr>').join('');
}

async function loadAll() {
  $('error').textContent = '';
  $('token').value = api.token();
  try { await Promise.all([loadUsers(), loadReports(), loadAudit()]); $('status').textContent = 'loaded ' + new Date().toLocaleTimeString(); }
  catch (e) { fail(e); }
}
loadAll();
</script>
</body>
</html>`;

export function adminConsoleHtml(): string {
  return PAGE;
}
