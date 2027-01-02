/**
 * Zero-build, dependency-free assets for the local Swarm Issue UI.
 *
 * Security contract:
 * - The client script builds every DOM node with document.createElement,
 *   textContent, setAttribute and replaceChildren. It never uses HTML string
 *   sinks, inline handlers, browser dialogs, client persistence, or dynamic code.
 * - The CSRF token lives only in an in-memory closure variable; it is lost on
 *   logout or page reload and is never persisted in the browser.
 * - Styles are a self-contained dark GitHub-Issues-inspired stylesheet.
 */

export function renderAppHtml(nonce) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<title>Swarm Issues</title>
<link rel="stylesheet" href="/styles.css">
</head>
<body>
<div id="app"></div>
<noscript><p class="noscript">Swarm Issues needs JavaScript enabled.</p></noscript>
<script src="/app.js" defer nonce="${nonce}"></script>
</body>
</html>
`;
}

export const STYLES_CSS = `:root {
  color-scheme: dark;
  --bg: #0d1117;
  --bg-elevated: #161b22;
  --bg-inset: #010409;
  --border: #30363d;
  --border-muted: #21262d;
  --text: #e6edf3;
  --text-muted: #8b949e;
  --accent: #2f81f7;
  --accent-strong: #1f6feb;
  --success: #238636;
  --success-text: #3fb950;
  --danger: #da3633;
  --danger-text: #f85149;
  --warning: #d29922;
  --purple: #a371f7;
  --radius: 6px;
  --font-sans: -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans", Helvetica, Arial, sans-serif;
  --font-mono: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace;
}

* {
  box-sizing: border-box;
}

html,
body {
  margin: 0;
  padding: 0;
  background: var(--bg);
  color: var(--text);
  font-family: var(--font-sans);
  font-size: 14px;
  line-height: 1.5;
  min-height: 100%;
}

button,
input,
select,
textarea {
  font: inherit;
  color: inherit;
}

button {
  cursor: pointer;
}

a {
  color: var(--accent);
}

.noscript {
  padding: 24px;
  color: var(--text-muted);
}

.app-shell {
  min-height: 100vh;
  display: flex;
  flex-direction: column;
}

.app-header {
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 12px 20px;
  background: var(--bg-elevated);
  border-bottom: 1px solid var(--border);
  flex-wrap: wrap;
}

.app-brand {
  display: flex;
  align-items: center;
  gap: 10px;
  font-weight: 700;
  font-size: 16px;
  letter-spacing: 0.2px;
}

.brand-mark {
  width: 26px;
  height: 26px;
  border-radius: 50%;
  border: 2px solid var(--accent);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--accent);
  font-size: 12px;
  font-weight: 700;
}

.header-spacer {
  flex: 1;
}

.header-controls {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.space-select {
  background: var(--bg-inset);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 6px 10px;
  min-width: 180px;
}

.nav-tabs {
  display: inline-flex;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  overflow: hidden;
  background: var(--bg-inset);
}

.nav-tab {
  background: transparent;
  border: 0;
  padding: 6px 12px;
  color: var(--text-muted);
}

.nav-tab.is-active {
  background: var(--bg-elevated);
  color: var(--text);
  font-weight: 600;
}

.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 6px 12px;
  border-radius: var(--radius);
  border: 1px solid var(--border);
  background: var(--bg-elevated);
  color: var(--text);
  font-weight: 500;
  text-decoration: none;
}

.btn:hover {
  background: #21262d;
}

.btn:disabled {
  opacity: 0.55;
  cursor: default;
}

.btn-primary {
  background: var(--success);
  border-color: rgba(240, 246, 252, 0.1);
  color: #ffffff;
}

.btn-primary:hover {
  background: var(--success-text);
}

.btn-danger {
  background: var(--danger);
  border-color: rgba(240, 246, 252, 0.1);
  color: #ffffff;
}

.btn-danger:hover {
  background: var(--danger-text);
}

.btn-ghost {
  background: transparent;
}

.btn-small {
  padding: 3px 8px;
  font-size: 12px;
}

.btn-link {
  background: transparent;
  border: 0;
  padding: 0;
  color: var(--accent);
  font-weight: 500;
}

.app-main {
  flex: 1;
  width: 100%;
  max-width: 1280px;
  margin: 0 auto;
  padding: 20px;
}

.login-panel,
.empty-panel {
  max-width: 420px;
  margin: 48px auto;
  background: var(--bg-elevated);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 24px;
}

.login-panel h1,
.empty-panel h1 {
  margin: 0 0 8px;
  font-size: 20px;
}

.muted {
  color: var(--text-muted);
}

.small {
  font-size: 12px;
}

.notice {
  max-width: 1280px;
  margin: 12px auto 0;
  padding: 10px 14px;
  border-radius: var(--radius);
  border: 1px solid var(--border);
  background: var(--bg-elevated);
}

.notice-error {
  border-color: var(--danger);
  color: var(--danger-text);
}

.notice-success {
  border-color: var(--success);
  color: var(--success-text);
}

.field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-bottom: 12px;
}

.field label {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-muted);
}

.input,
.textarea,
.select {
  width: 100%;
  background: var(--bg-inset);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 8px 10px;
  color: var(--text);
}

.input:focus,
.textarea:focus,
.select:focus {
  outline: 2px solid var(--accent);
  outline-offset: -1px;
}

.textarea {
  min-height: 84px;
  resize: vertical;
}

.checkbox-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 12px;
}

.workspace-grid {
  display: grid;
  grid-template-columns: 240px minmax(0, 1fr);
  gap: 20px;
  align-items: start;
}

.sidebar {
  background: var(--bg-elevated);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 16px;
  position: sticky;
  top: 20px;
}

.sidebar h2 {
  margin: 0 0 12px;
  font-size: 13px;
  text-transform: uppercase;
  letter-spacing: 0.5px;
  color: var(--text-muted);
}

.content-panel {
  min-width: 0;
  background: var(--bg-elevated);
  border: 1px solid var(--border);
  border-radius: 10px;
  overflow: hidden;
}

.content-header {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 14px 16px;
  border-bottom: 1px solid var(--border);
  flex-wrap: wrap;
}

.content-header h2 {
  margin: 0;
  font-size: 16px;
}

.summary-row {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  padding: 10px 16px;
  border-bottom: 1px solid var(--border-muted);
}

.count-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--bg-inset);
  border: 1px solid var(--border-muted);
  font-size: 12px;
  color: var(--text-muted);
}

.count-pill strong {
  color: var(--text);
}

.issue-list {
  list-style: none;
  margin: 0;
  padding: 0;
}

.issue-row {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  padding: 12px 16px;
  border-bottom: 1px solid var(--border-muted);
  width: 100%;
  background: transparent;
  border-left: 0;
  border-right: 0;
  border-top: 0;
  text-align: left;
}

.issue-row:hover {
  background: #1c2128;
}

.issue-row:last-child {
  border-bottom: 0;
}

.issue-main {
  flex: 1;
  min-width: 0;
}

.issue-title-line {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.issue-number {
  color: var(--text-muted);
  font-family: var(--font-mono);
  font-size: 12px;
}

.issue-title {
  font-weight: 600;
  font-size: 14px;
  overflow-wrap: anywhere;
}

.issue-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 6px;
  color: var(--text-muted);
  font-size: 12px;
}

.badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  text-transform: lowercase;
  border: 1px solid var(--border);
  color: var(--text-muted);
  background: var(--bg-inset);
}

.badge-draft {
  color: var(--text-muted);
}

.badge-pending {
  color: var(--warning);
  border-color: rgba(210, 153, 34, 0.45);
}

.badge-ready {
  color: var(--success-text);
  border-color: rgba(63, 185, 80, 0.45);
}

.badge-in_progress {
  color: var(--accent);
  border-color: rgba(47, 129, 247, 0.45);
}

.badge-review {
  color: var(--purple);
  border-color: rgba(163, 113, 247, 0.45);
}

.badge-completed {
  color: var(--success-text);
  border-color: rgba(63, 185, 80, 0.45);
}

.badge-failed,
.badge-cancelled {
  color: var(--danger-text);
  border-color: rgba(248, 81, 73, 0.45);
}

.label-chip {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: 999px;
  background: rgba(47, 129, 247, 0.15);
  color: var(--accent);
  font-size: 11px;
  font-weight: 500;
}

.empty-state {
  padding: 32px 16px;
  text-align: center;
  color: var(--text-muted);
}

.board-list {
  list-style: none;
  margin: 0;
  padding: 0;
}

.board-message {
  padding: 12px 16px;
  border-bottom: 1px solid var(--border-muted);
}

.board-message:last-child {
  border-bottom: 0;
}

.board-message-header {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  color: var(--text-muted);
  margin-bottom: 4px;
}

.board-author {
  font-weight: 600;
  color: var(--text);
}

.board-text {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.board-composer {
  padding: 16px;
  border-top: 1px solid var(--border);
  background: var(--bg-inset);
}

.modal-overlay {
  position: fixed;
  inset: 0;
  background: rgba(1, 4, 9, 0.75);
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding: 48px 16px;
  overflow-y: auto;
  z-index: 100;
}

.modal-dialog {
  width: 100%;
  max-width: 640px;
  background: var(--bg-elevated);
  border: 1px solid var(--border);
  border-radius: 10px;
  box-shadow: 0 16px 40px rgba(0, 0, 0, 0.55);
  overflow: hidden;
}

.modal-header {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 14px 16px;
  border-bottom: 1px solid var(--border);
}

.modal-header h2 {
  margin: 0;
  font-size: 16px;
  flex: 1;
  overflow-wrap: anywhere;
}

.modal-body {
  padding: 16px;
  max-height: 70vh;
  overflow-y: auto;
}

.modal-footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding: 12px 16px;
  border-top: 1px solid var(--border);
  background: var(--bg-inset);
  flex-wrap: wrap;
}

.detail-grid {
  display: grid;
  grid-template-columns: 120px minmax(0, 1fr);
  gap: 6px 12px;
  margin-bottom: 16px;
}

.detail-key {
  color: var(--text-muted);
  font-size: 12px;
}

.detail-value {
  overflow-wrap: anywhere;
}

.detail-section {
  margin-top: 16px;
}

.detail-section h3 {
  margin: 0 0 8px;
  font-size: 13px;
  text-transform: uppercase;
  letter-spacing: 0.4px;
  color: var(--text-muted);
}

.pre-block {
  margin: 0;
  padding: 10px;
  background: var(--bg-inset);
  border: 1px solid var(--border-muted);
  border-radius: var(--radius);
  font-family: var(--font-mono);
  font-size: 12px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.timeline {
  list-style: none;
  margin: 0;
  padding: 0;
  border-left: 2px solid var(--border);
  margin-left: 6px;
}

.timeline-item {
  position: relative;
  padding: 4px 0 10px 14px;
}

.timeline-item::before {
  content: "";
  position: absolute;
  left: -5px;
  top: 10px;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--border);
}

.actions-row {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 12px;
}

.inspect-box {
  margin-top: 12px;
  padding: 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg-inset);
}

.error-text {
  color: var(--danger-text);
}

@media (max-width: 820px) {
  .workspace-grid {
    grid-template-columns: minmax(0, 1fr);
  }

  .sidebar {
    position: static;
  }

  .detail-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}
`;

export const APP_JS = `(function () {
  'use strict';

  var csrfToken = null;
  var appRoot = document.getElementById('app');
  var state = {
    spaces: [],
    activeSpace: null,
    snapshot: null,
    tasks: [],
    taskSummary: null,
    board: { messages: [] },
    detail: null,
    events: [],
    inspect: null,
    filterStatus: '',
    filterOwner: '',
    filterLabel: '',
    view: 'issues',
    notice: null,
    busy: false,
    modal: null
  };

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function setAttr(node, name, value) {
    node.setAttribute(name, String(value));
    return node;
  }

  function setChildren(parent) {
    if (typeof parent.replaceChildren === 'function') {
      parent.replaceChildren();
      return;
    }
    while (parent.firstChild) parent.removeChild(parent.firstChild);
  }

  function appendAll(parent) {
    for (var i = 1; i < arguments.length; i += 1) {
      var child = arguments[i];
      if (child) parent.appendChild(child);
    }
    return parent;
  }

  function button(label, className, onClick) {
    var node = el('button', className, label);
    setAttr(node, 'type', 'button');
    node.addEventListener('click', onClick);
    return node;
  }

  function api(path, options) {
    var opts = options || {};
    var method = opts.method || 'GET';
    var headers = { 'Accept': 'application/json' };
    var init = {
      method: method,
      credentials: 'same-origin',
      headers: headers
    };
    if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }
    if (method === 'POST' && csrfToken) {
      headers['X-CSRF-Token'] = csrfToken;
    }
    return fetch(path, init).then(function (res) {
      return res.text().then(function (text) {
        var data = null;
        if (text) {
          try {
            data = JSON.parse(text);
          } catch (err) {
            data = null;
          }
        }
        if (!res.ok) {
          var message = (data && data.error) ? data.error : ('request failed (' + res.status + ')');
          var error = new Error(message);
          error.status = res.status;
          error.code = (data && data.code) ? data.code : '';
          throw error;
        }
        return data;
      });
    });
  }

  function handleError(err) {
    if (err && err.status === 401) {
      csrfToken = null;
      state.detail = null;
      state.events = [];
      state.inspect = null;
      state.notice = { kind: 'error', text: 'Session expired or unauthorized. Enter the access token to sign in.' };
      render();
      return;
    }
    var message = err && err.message ? err.message : 'request failed';
    if (err && err.code) message = message + ' (' + err.code + ')';
    state.notice = { kind: 'error', text: message };
    render();
  }

  function setNotice(kind, text) {
    state.notice = { kind: kind, text: text };
  }

  function spacePath(suffix) {
    return '/api/spaces/' + encodeURIComponent(state.activeSpace) + suffix;
  }

  function loadSpaces() {
    return api('/api/spaces').then(function (data) {
      state.spaces = (data && Array.isArray(data.spaces)) ? data.spaces : [];
      var preferred = data && data.activeProjectSpace ? data.activeProjectSpace : null;
      if (!preferred && state.spaces.length > 0) preferred = state.spaces[0].id;
      var exists = false;
      for (var i = 0; i < state.spaces.length; i += 1) {
        if (state.spaces[i].id === preferred) exists = true;
      }
      state.activeSpace = exists ? preferred : (state.spaces.length > 0 ? state.spaces[0].id : null);
      render();
      if (state.activeSpace) return loadSnapshot();
      return null;
    }).catch(handleError);
  }

  function loadSnapshot() {
    if (!state.activeSpace) return Promise.resolve();
    return api(spacePath('/snapshot')).then(function (data) {
      state.snapshot = data;
      state.board = (data && data.board) ? data.board : { messages: [] };
      state.taskSummary = data ? data.taskSummary : null;
      return loadTasks();
    }).catch(handleError);
  }

  function loadTasks() {
    if (!state.activeSpace) return Promise.resolve();
    var params = [];
    if (state.filterStatus) params.push('status=' + encodeURIComponent(state.filterStatus));
    if (state.filterOwner) params.push('owner=' + encodeURIComponent(state.filterOwner));
    if (state.filterLabel) params.push('label=' + encodeURIComponent(state.filterLabel));
    params.push('limit=100');
    return api(spacePath('/tasks?' + params.join('&'))).then(function (data) {
      state.tasks = (data && Array.isArray(data.tasks)) ? data.tasks : [];
      if (data && data.summary) state.taskSummary = data.summary;
      render();
      return data;
    }).catch(handleError);
  }

  function refreshAfterMutation() {
    state.notice = null;
    state.modal = null;
    return loadSnapshot();
  }

  function signIn(rawToken) {
    var input = rawToken;
    return api('/api/auth/session', { method: 'POST', body: { token: input } }).then(function (data) {
      csrfToken = data && data.csrfToken ? data.csrfToken : null;
      state.notice = null;
      state.spaces = [];
      state.activeSpace = null;
      state.tasks = [];
      state.snapshot = null;
      state.detail = null;
      state.events = [];
      state.inspect = null;
      return loadSpaces();
    }).catch(handleError);
  }

  function signOut() {
    return api('/api/auth/logout', { method: 'POST', body: {} }).then(function () {
      csrfToken = null;
      state.spaces = [];
      state.activeSpace = null;
      state.tasks = [];
      state.snapshot = null;
      state.taskSummary = null;
      state.board = { messages: [] };
      state.detail = null;
      state.events = [];
      state.inspect = null;
      state.modal = null;
      state.notice = { kind: 'success', text: 'Signed out.' };
      render();
    }).catch(function (err) {
      if (err && (err.status === 401 || err.status === 403)) {
        csrfToken = null;
      }
      handleError(err);
    });
  }

  function createProjectSpace(title) {
    var body = {};
    if (title && title.length > 0) body.title = title;
    return api('/api/spaces/project', { method: 'POST', body: body }).then(function (data) {
      state.notice = { kind: 'success', text: 'Project space ready.' };
      state.modal = null;
      if (data && data.spaceId) state.activeSpace = data.spaceId;
      return loadSpaces();
    }).catch(handleError);
  }

  function openTaskDetail(taskId) {
    state.detail = null;
    state.events = [];
    state.inspect = null;
    state.modal = { kind: 'detail', taskId: taskId };
    render();
    return api(spacePath('/tasks/' + encodeURIComponent(taskId))).then(function (data) {
      state.detail = data && data.task ? data.task : null;
      state.events = (data && Array.isArray(data.events)) ? data.events : [];
      render();
    }).catch(handleError);
  }

  function reloadTaskDetail(taskId) {
    return api(spacePath('/tasks/' + encodeURIComponent(taskId))).then(function (data) {
      state.detail = data && data.task ? data.task : null;
      state.events = (data && Array.isArray(data.events)) ? data.events : [];
      if (state.modal && state.modal.kind === 'detail') render();
      return loadSnapshot();
    }).catch(handleError);
  }

  function performAction(taskId, op, extra) {
    var body = { op: op };
    var extras = extra || {};
    var keys = ['reason', 'reopen_to', 'branch', 'name', 'base_head', 'expected_version'];
    for (var i = 0; i < keys.length; i += 1) {
      if (extras[keys[i]] !== undefined && extras[keys[i]] !== null && extras[keys[i]] !== '') {
        body[keys[i]] = extras[keys[i]];
      }
    }
    return api(spacePath('/tasks/' + encodeURIComponent(taskId) + '/action'), {
      method: 'POST',
      body: body
    }).then(function () {
      if (state.modal && state.modal.kind === 'detail') {
        state.modal = { kind: 'detail', taskId: taskId };
        return reloadTaskDetail(taskId);
      }
      return refreshAfterMutation();
    }).catch(handleError);
  }

  function inspectOwner() {
    if (!state.detail || !state.detail.owner) {
      setNotice('error', 'No owner is assigned to inspect.');
      render();
      return Promise.resolve();
    }
    var name = state.detail.owner;
    return api(spacePath('/inspect/' + encodeURIComponent(name))).then(function (data) {
      state.inspect = data;
      render();
    }).catch(handleError);
  }

  function createTask(payload) {
    return api(spacePath('/tasks'), { method: 'POST', body: payload }).then(function (data) {
      var id = data && data.task ? data.task.id : null;
      state.modal = null;
      return refreshAfterMutation().then(function () {
        if (id) return openTaskDetail(id);
        return null;
      });
    }).catch(handleError);
  }

  function postBoardMessage(text, channel) {
    var body = { text: text };
    if (channel) body.channel = channel;
    return api(spacePath('/board/post'), { method: 'POST', body: body }).then(function () {
      return refreshAfterMutation();
    }).catch(handleError);
  }

  function retryDeliveries() {
    return api(spacePath('/deliveries/retry'), { method: 'POST', body: {} }).then(function (data) {
      if (data && data.supported === false) {
        setNotice('error', 'This host does not expose dead-letter retry.');
      } else {
        setNotice('success', 'Dead letters retried.');
      }
      return loadSnapshot();
    }).catch(handleError);
  }

  function formatTime(value) {
    if (!value) return '';
    var date = new Date(Number(value));
    if (isNaN(date.getTime())) return '';
    return date.toISOString().replace('T', ' ').slice(0, 19);
  }

  function statusBadge(status) {
    return el('span', 'badge badge-' + (status || 'unknown'), status || 'unknown');
  }

  function closeModal() {
    state.modal = null;
    state.inspect = null;
    render();
  }

  function openActionModal(taskId, op, needsReason, needsReopen) {
    state.modal = {
      kind: 'action',
      taskId: taskId,
      op: op,
      needsReason: Boolean(needsReason),
      needsReopen: Boolean(needsReopen)
    };
    render();
  }

  function renderLogin() {
    var panel = el('div', 'login-panel');
    var title = el('h1', null, 'Swarm Issues');
    var subtitle = el('p', 'muted small', 'Loopback-only local UI. Enter the access token printed by the launcher.');
    var form = el('form');
    var field = el('div', 'field');
    var label = el('label', null, 'Access token');
    setAttr(label, 'for', 'swarm-token-input');
    var input = el('input', 'input');
    setAttr(input, 'id', 'swarm-token-input');
    setAttr(input, 'type', 'password');
    setAttr(input, 'autocomplete', 'off');
    setAttr(input, 'spellcheck', 'false');
    setAttr(input, 'placeholder', 'Paste the launcher token');
    field.appendChild(label);
    field.appendChild(input);
    var submit = button('Sign in', 'btn btn-primary', function () {
      var value = input.value.trim();
      if (!value) {
        setNotice('error', 'Enter the access token first.');
        render();
        return;
      }
      submit.disabled = true;
      signIn(value);
    });
    submit.disabled = false;
    form.appendChild(field);
    form.appendChild(submit);
    form.addEventListener('submit', function (event) {
      event.preventDefault();
      submit.click();
    });
    appendAll(panel, title, subtitle, form);
    return panel;
  }

  function renderOnboarding() {
    var panel = el('div', 'empty-panel');
    appendAll(
      panel,
      el('h1', null, 'No project space yet'),
      el('p', 'muted', 'Create the persistent project space for this repository to start triaging issues.')
    );
    var field = el('div', 'field');
    var label = el('label', null, 'Project title (optional)');
    setAttr(label, 'for', 'project-title-input');
    var input = el('input', 'input');
    setAttr(input, 'id', 'project-title-input');
    setAttr(input, 'type', 'text');
    setAttr(input, 'placeholder', 'Swarm project');
    field.appendChild(label);
    field.appendChild(input);
    var submit = button('Create project space', 'btn btn-primary', function () {
      submit.disabled = true;
      createProjectSpace(input.value.trim());
    });
    appendAll(panel, field, submit);
    return panel;
  }

  function renderHeader() {
    var header = el('header', 'app-header');
    var brand = el('div', 'app-brand');
    appendAll(brand, el('span', 'brand-mark', 'S'), el('span', null, 'Swarm Issues'));

    var controls = el('div', 'header-controls');
    if (csrfToken && state.spaces.length > 0) {
      var select = el('select', 'space-select');
      setAttr(select, 'aria-label', 'Active space');
      for (var i = 0; i < state.spaces.length; i += 1) {
        var record = state.spaces[i];
        var option = el('option', null, (record.title || record.id) + (record.state === 'closed' ? ' (closed)' : ''));
        setAttr(option, 'value', record.id);
        if (record.id === state.activeSpace) option.selected = true;
        select.appendChild(option);
      }
      select.addEventListener('change', function () {
        state.activeSpace = select.value;
        state.detail = null;
        state.events = [];
        state.inspect = null;
        loadSnapshot();
      });
      controls.appendChild(select);

      var tabs = el('div', 'nav-tabs');
      var issuesTab = button('Issues', 'nav-tab' + (state.view === 'issues' ? ' is-active' : ''), function () {
        state.view = 'issues';
        render();
      });
      var boardTab = button('Board', 'nav-tab' + (state.view === 'board' ? ' is-active' : ''), function () {
        state.view = 'board';
        render();
      });
      appendAll(tabs, issuesTab, boardTab);
      controls.appendChild(tabs);

      controls.appendChild(button('Refresh', 'btn btn-ghost btn-small', function () {
        loadSnapshot();
      }));
      controls.appendChild(button('Sign out', 'btn btn-ghost btn-small', function () {
        signOut();
      }));
    }

    appendAll(header, brand, el('div', 'header-spacer'), controls);
    return header;
  }

  function renderSidebar() {
    var sidebar = el('aside', 'sidebar');
    sidebar.appendChild(el('h2', null, 'Filters'));
    sidebar.appendChild(el('p', 'muted small', 'Status, owner, or label narrow the issue list.'));

    var statusField = el('div', 'field');
    var statusLabel = el('label', null, 'Status');
    setAttr(statusLabel, 'for', 'filter-status');
    var statusSelect = el('select', 'select');
    setAttr(statusSelect, 'id', 'filter-status');
    var statuses = ['', 'draft', 'pending', 'ready', 'in_progress', 'review', 'completed', 'failed', 'cancelled'];
    for (var i = 0; i < statuses.length; i += 1) {
      var statusOption = el('option', null, statuses[i] || 'all');
      setAttr(statusOption, 'value', statuses[i]);
      if (state.filterStatus === statuses[i]) statusOption.selected = true;
      statusSelect.appendChild(statusOption);
    }
    statusSelect.addEventListener('change', function () {
      state.filterStatus = statusSelect.value;
      loadTasks();
    });
    appendAll(statusField, statusLabel, statusSelect);
    sidebar.appendChild(statusField);

    var ownerField = el('div', 'field');
    var ownerLabel = el('label', null, 'Owner');
    setAttr(ownerLabel, 'for', 'filter-owner');
    var ownerInput = el('input', 'input');
    setAttr(ownerInput, 'id', 'filter-owner');
    setAttr(ownerInput, 'type', 'text');
    setAttr(ownerInput, 'placeholder', 'coordinator or peer name');
    ownerInput.value = state.filterOwner;
    ownerInput.addEventListener('change', function () {
      state.filterOwner = ownerInput.value.trim();
      loadTasks();
    });
    appendAll(ownerField, ownerLabel, ownerInput);
    sidebar.appendChild(ownerField);

    var labelField = el('div', 'field');
    var labelLabel = el('label', null, 'Label');
    setAttr(labelLabel, 'for', 'filter-label');
    var labelInput = el('input', 'input');
    setAttr(labelInput, 'id', 'filter-label');
    setAttr(labelInput, 'type', 'text');
    setAttr(labelInput, 'placeholder', 'backend');
    labelInput.value = state.filterLabel;
    labelInput.addEventListener('change', function () {
      state.filterLabel = labelInput.value.trim();
      loadTasks();
    });
    appendAll(labelField, labelLabel, labelInput);
    sidebar.appendChild(labelField);

    sidebar.appendChild(button('Clear filters', 'btn btn-ghost btn-small', function () {
      state.filterStatus = '';
      state.filterOwner = '';
      state.filterLabel = '';
      loadTasks();
    }));

    var deliveries = state.snapshot && state.snapshot.status ? state.snapshot.status.deliveries : null;
    if (deliveries && Number(deliveries.dead) > 0) {
      var retry = button('Retry ' + deliveries.dead + ' dead deliveries', 'btn btn-small', function () {
        retryDeliveries();
      });
      sidebar.appendChild(el('p', 'error-text small', 'Dead letters detected.'));
      sidebar.appendChild(retry);
    }

    return sidebar;
  }

  function renderIssueList() {
    var list = el('ul', 'issue-list');
    if (state.tasks.length === 0) {
      list.appendChild(el('li', 'empty-state', 'No issues match the current filters.'));
      return list;
    }
    for (var i = 0; i < state.tasks.length; i += 1) {
      (function (task) {
        var row = el('li');
        var item = el('button', 'issue-row');
        setAttr(item, 'type', 'button');
        var main = el('div', 'issue-main');
        var titleLine = el('div', 'issue-title-line');
        appendAll(
          titleLine,
          el('span', 'issue-number', '#' + (task.number !== undefined ? task.number : task.id)),
          el('span', 'issue-title', task.title || task.id),
          statusBadge(task.status)
        );
        var meta = el('div', 'issue-meta');
        if (task.priority) meta.appendChild(el('span', 'muted', 'priority: ' + task.priority));
        if (task.owner) meta.appendChild(el('span', 'muted', 'owner: ' + task.owner));
        if (task.blockedReason) meta.appendChild(el('span', 'error-text', task.blockedReason));
        if (Array.isArray(task.labels)) {
          for (var j = 0; j < task.labels.length; j += 1) {
            meta.appendChild(el('span', 'label-chip', task.labels[j]));
          }
        }
        appendAll(main, titleLine, meta);
        item.appendChild(main);
        item.addEventListener('click', function () {
          openTaskDetail(task.id);
        });
        row.appendChild(item);
        list.appendChild(row);
      })(state.tasks[i]);
    }
    return list;
  }

  function renderIssuesView() {
    var panel = el('section', 'content-panel');
    var header = el('div', 'content-header');
    appendAll(
      header,
      el('h2', null, 'Issues'),
      el('div', 'header-spacer'),
      button('New issue', 'btn btn-primary', function () {
        state.modal = { kind: 'create' };
        render();
      })
    );
    panel.appendChild(header);

    var summary = state.taskSummary;
    if (summary) {
      var row = el('div', 'summary-row');
      var keys = ['total', 'draft', 'pending', 'ready', 'inProgress', 'review', 'completed'];
      for (var i = 0; i < keys.length; i += 1) {
        var key = keys[i];
        if (summary[key] === undefined) continue;
        var pill = el('span', 'count-pill');
        var label = key === 'inProgress' ? 'in progress' : key;
        pill.appendChild(el('span', null, label));
        pill.appendChild(el('strong', null, summary[key]));
        row.appendChild(pill);
      }
      panel.appendChild(row);
    }

    panel.appendChild(renderIssueList());
    return panel;
  }

  function renderBoardView() {
    var panel = el('section', 'content-panel');
    var header = el('div', 'content-header');
    appendAll(header, el('h2', null, 'Board'));
    panel.appendChild(header);

    var messages = state.board && Array.isArray(state.board.messages) ? state.board.messages : [];
    var list = el('ul', 'board-list');
    if (messages.length === 0) {
      list.appendChild(el('li', 'empty-state', 'No board messages yet.'));
    } else {
      for (var i = 0; i < messages.length; i += 1) {
        var message = messages[i];
        var item = el('li', 'board-message');
        var meta = el('div', 'board-message-header');
        appendAll(
          meta,
          el('span', 'board-author', message.from || 'unknown'),
          el('span', null, '#' + message.seq),
          el('span', null, message.channel || 'main'),
          el('span', null, formatTime(message.time))
        );
        item.appendChild(meta);
        item.appendChild(el('div', 'board-text', message.text || ''));
        list.appendChild(item);
      }
    }
    panel.appendChild(list);

    var composer = el('form', 'board-composer');
    var textField = el('div', 'field');
    var textLabel = el('label', null, 'Post as coordinator');
    setAttr(textLabel, 'for', 'board-text-input');
    var textArea = el('textarea', 'textarea');
    setAttr(textArea, 'id', 'board-text-input');
    setAttr(textArea, 'placeholder', 'Write a board message');
    textField.appendChild(textLabel);
    textField.appendChild(textArea);
    var channelField = el('div', 'field');
    var channelLabel = el('label', null, 'Channel');
    setAttr(channelLabel, 'for', 'board-channel-input');
    var channelInput = el('input', 'input');
    setAttr(channelInput, 'id', 'board-channel-input');
    setAttr(channelInput, 'type', 'text');
    channelInput.value = 'main';
    channelField.appendChild(channelLabel);
    channelField.appendChild(channelInput);
    var submit = button('Post message', 'btn btn-primary', function () {
      var text = textArea.value.trim();
      if (!text) {
        setNotice('error', 'Message text is required.');
        render();
        return;
      }
      submit.disabled = true;
      postBoardMessage(text, channelInput.value.trim() || 'main');
    });
    composer.addEventListener('submit', function (event) {
      event.preventDefault();
      submit.click();
    });
    appendAll(composer, textField, channelField, submit);
    panel.appendChild(composer);
    return panel;
  }

  function renderDetailModal(modal) {
    var overlay = el('div', 'modal-overlay');
    overlay.addEventListener('click', function (event) {
      if (event.target === overlay) closeModal();
    });
    var dialog = el('div', 'modal-dialog');
    setAttr(dialog, 'role', 'dialog');
    setAttr(dialog, 'aria-modal', 'true');
    var header = el('div', 'modal-header');
    var task = state.detail;
    appendAll(
      header,
      el('h2', null, task ? ('#' + (task.number !== undefined ? task.number : task.id) + ' ' + task.title) : 'Loading issue...'),
      button('Close', 'btn btn-ghost btn-small', closeModal)
    );
    dialog.appendChild(header);

    var body = el('div', 'modal-body');
    if (!task) {
      body.appendChild(el('p', 'muted', 'Loading issue details...'));
    } else {
      var grid = el('div', 'detail-grid');
      function detailRow(key, valueNode) {
        grid.appendChild(el('div', 'detail-key', key));
        var value = el('div', 'detail-value');
        if (typeof valueNode === 'string') value.textContent = valueNode;
        else if (valueNode) value.appendChild(valueNode);
        grid.appendChild(value);
      }
      detailRow('Status', statusBadge(task.status));
      detailRow('Priority', String(task.priority || 'normal'));
      detailRow('Owner', task.owner || 'unassigned');
      detailRow('Created by', task.createdBy || 'unknown');
      detailRow('Version', String(task.version !== undefined ? task.version : 1));
      if (task.branch) detailRow('Branch', task.branch);
      if (task.commitSha) detailRow('Commit', task.commitSha);
      if (task.blockedReason) detailRow('Blocked', task.blockedReason);
      if (task.lastError) detailRow('Last error', task.lastError);
      if (Array.isArray(task.labels) && task.labels.length > 0) {
        var labelsWrap = el('div', 'issue-meta');
        for (var li = 0; li < task.labels.length; li += 1) {
          labelsWrap.appendChild(el('span', 'label-chip', task.labels[li]));
        }
        detailRow('Labels', labelsWrap);
      }
      if (Array.isArray(task.dependsOn) && task.dependsOn.length > 0) {
        detailRow('Depends on', task.dependsOn.join(', '));
      }
      body.appendChild(grid);

      if (task.description) {
        var descSection = el('div', 'detail-section');
        descSection.appendChild(el('h3', null, 'Description'));
        descSection.appendChild(el('pre', 'pre-block', task.description));
        body.appendChild(descSection);
      }
      if (task.acceptanceCriteria) {
        var criteriaSection = el('div', 'detail-section');
        criteriaSection.appendChild(el('h3', null, 'Acceptance criteria'));
        criteriaSection.appendChild(el('pre', 'pre-block', task.acceptanceCriteria));
        body.appendChild(criteriaSection);
      }
      if (task.result !== null && task.result !== undefined) {
        var resultSection = el('div', 'detail-section');
        resultSection.appendChild(el('h3', null, 'Result'));
        var resultText = typeof task.result === 'string' ? task.result : JSON.stringify(task.result, null, 2);
        resultSection.appendChild(el('pre', 'pre-block', resultText || ''));
        body.appendChild(resultSection);
      }

      var actions = el('div', 'actions-row');
      if (task.status === 'draft') {
        actions.appendChild(button('Accept', 'btn btn-primary btn-small', function () {
          performAction(task.id, 'accept', {});
        }));
      }
      if (task.status === 'review') {
        actions.appendChild(button('Approve', 'btn btn-primary btn-small', function () {
          performAction(task.id, 'approve', {});
        }));
        actions.appendChild(button('Reject', 'btn btn-danger btn-small', function () {
          openActionModal(task.id, 'reject', true, true);
        }));
      }
      if (task.status === 'in_progress') {
        actions.appendChild(button('Release', 'btn btn-small', function () {
          openActionModal(task.id, 'release', true, false);
        }));
      }
      if (task.status !== 'completed' && task.status !== 'cancelled') {
        actions.appendChild(button('Cancel issue', 'btn btn-danger btn-small', function () {
          openActionModal(task.id, 'cancel', true, false);
        }));
      }
      if (task.owner) {
        actions.appendChild(button('Inspect workspace', 'btn btn-small', function () {
          inspectOwner();
        }));
      }
      if (task.branch && (task.status === 'review' || task.status === 'completed')) {
        actions.appendChild(button('Land branch', 'btn btn-small', function () {
          performAction(task.id, 'land', { branch: task.branch });
        }));
      }
      if (actions.childNodes.length > 0) body.appendChild(actions);

      if (state.inspect) {
        var inspectBox = el('div', 'inspect-box');
        inspectBox.appendChild(el('h3', null, 'Workspace inspection'));
        var target = state.inspect.target || (Array.isArray(state.inspect.targets) ? state.inspect.targets[0] : null);
        if (target) {
          var inspectLines = [];
          inspectLines.push('ahead: ' + (target.aheadCount !== undefined ? target.aheadCount : 'n/a'));
          inspectLines.push('mergeable: ' + (target.mergeable === null || target.mergeable === undefined ? 'unknown' : String(target.mergeable)));
          inspectLines.push('diffStat: ' + (target.diffStat || ''));
          inspectLines.push('changedFiles: ' + (Array.isArray(target.changedFiles) ? target.changedFiles.join(', ') : ''));
          inspectLines.push('conflictFiles: ' + (Array.isArray(target.conflictFiles) ? target.conflictFiles.join(', ') : ''));
          inspectBox.appendChild(el('pre', 'pre-block', inspectLines.join('\\n')));
        } else {
          inspectBox.appendChild(el('p', 'muted', 'No inspection target returned.'));
        }
        body.appendChild(inspectBox);
      }

      var timelineSection = el('div', 'detail-section');
      timelineSection.appendChild(el('h3', null, 'Timeline'));
      var timeline = el('ul', 'timeline');
      if (state.events.length === 0) {
        timeline.appendChild(el('li', 'timeline-item muted', 'No events recorded.'));
      } else {
        for (var ei = 0; ei < state.events.length; ei += 1) {
          var event = state.events[ei];
          var item = el('li', 'timeline-item');
          var line = (event.eventType || 'event') + (event.actor ? ' by ' + event.actor : '') + (event.actorType ? ' [' + event.actorType + ']' : '');
          item.appendChild(el('div', null, line));
          item.appendChild(el('div', 'muted small', formatTime(event.createdAt)));
          timeline.appendChild(item);
        }
      }
      timelineSection.appendChild(timeline);
      body.appendChild(timelineSection);
    }
    dialog.appendChild(body);
    dialog.appendChild(el('div', 'modal-footer'));
    overlay.appendChild(dialog);
    return overlay;
  }

  function renderCreateModal() {
    var overlay = el('div', 'modal-overlay');
    overlay.addEventListener('click', function (event) {
      if (event.target === overlay) closeModal();
    });
    var dialog = el('div', 'modal-dialog');
    setAttr(dialog, 'role', 'dialog');
    setAttr(dialog, 'aria-modal', 'true');
    var header = el('div', 'modal-header');
    appendAll(header, el('h2', null, 'New issue'), button('Close', 'btn btn-ghost btn-small', closeModal));
    dialog.appendChild(header);

    var body = el('div', 'modal-body');
    function field(labelText, inputNode) {
      var wrap = el('div', 'field');
      var label = el('label', null, labelText);
      wrap.appendChild(label);
      wrap.appendChild(inputNode);
      return wrap;
    }

    var titleInput = el('input', 'input');
    setAttr(titleInput, 'type', 'text');
    setAttr(titleInput, 'placeholder', 'Short issue title');
    var descInput = el('textarea', 'textarea');
    var criteriaInput = el('textarea', 'textarea');
    var prioritySelect = el('select', 'select');
    var priorities = ['low', 'normal', 'high', 'critical'];
    for (var i = 0; i < priorities.length; i += 1) {
      var option = el('option', null, priorities[i]);
      setAttr(option, 'value', priorities[i]);
      if (priorities[i] === 'normal') option.selected = true;
      prioritySelect.appendChild(option);
    }
    var labelsInput = el('input', 'input');
    setAttr(labelsInput, 'type', 'text');
    setAttr(labelsInput, 'placeholder', 'backend, ui');
    var dependsInput = el('input', 'input');
    setAttr(dependsInput, 'type', 'text');
    setAttr(dependsInput, 'placeholder', 'T-1, T-2');

    var acceptRow = el('label', 'checkbox-row');
    var acceptInput = el('input');
    setAttr(acceptInput, 'type', 'checkbox');
    appendAll(acceptRow, acceptInput, el('span', null, 'Mark ready immediately (skip draft triage)'));

    appendAll(
      body,
      field('Title', titleInput),
      field('Description', descInput),
      field('Acceptance criteria', criteriaInput),
      field('Priority', prioritySelect),
      field('Labels', labelsInput),
      field('Depends on', dependsInput),
      acceptRow
    );
    dialog.appendChild(body);

    var footer = el('div', 'modal-footer');
    var createBtn = button('Create issue', 'btn btn-primary', function () {
      var title = titleInput.value.trim();
      if (!title) {
        setNotice('error', 'Title is required.');
        render();
        return;
      }
      function splitList(value) {
        var out = [];
        var parts = value.split(',');
        for (var p = 0; p < parts.length; p += 1) {
          var trimmed = parts[p].trim();
          if (trimmed) out.push(trimmed);
        }
        return out;
      }
      var payload = {
        title: title,
        description: descInput.value,
        acceptance_criteria: criteriaInput.value,
        priority: prioritySelect.value,
        labels: splitList(labelsInput.value),
        depends_on: splitList(dependsInput.value),
        accept: acceptInput.checked === true
      };
      createBtn.disabled = true;
      createTask(payload);
    });
    appendAll(footer, button('Cancel', 'btn btn-ghost', closeModal), createBtn);
    dialog.appendChild(footer);
    overlay.appendChild(dialog);
    return overlay;
  }

  function renderActionModal(modal) {
    var overlay = el('div', 'modal-overlay');
    overlay.addEventListener('click', function (event) {
      if (event.target === overlay) closeModal();
    });
    var dialog = el('div', 'modal-dialog');
    setAttr(dialog, 'role', 'dialog');
    setAttr(dialog, 'aria-modal', 'true');
    var titles = {
      reject: 'Reject issue',
      cancel: 'Cancel issue',
      release: 'Release issue'
    };
    var header = el('div', 'modal-header');
    appendAll(header, el('h2', null, titles[modal.op] || 'Issue action'), button('Close', 'btn btn-ghost btn-small', closeModal));
    dialog.appendChild(header);

    var body = el('div', 'modal-body');
    var reasonField = el('div', 'field');
    var reasonLabel = el('label', null, 'Reason');
    var reasonInput = el('textarea', 'textarea');
    setAttr(reasonInput, 'placeholder', 'Explain the action');
    reasonField.appendChild(reasonLabel);
    reasonField.appendChild(reasonInput);
    body.appendChild(reasonField);

    var reopenSelect = null;
    if (modal.needsReopen) {
      var reopenField = el('div', 'field');
      var reopenLabel = el('label', null, 'Reopen to');
      reopenSelect = el('select', 'select');
      var options = ['ready', 'in_progress'];
      for (var i = 0; i < options.length; i += 1) {
        var option = el('option', null, options[i]);
        setAttr(option, 'value', options[i]);
        reopenSelect.appendChild(option);
      }
      reopenField.appendChild(reopenLabel);
      reopenField.appendChild(reopenSelect);
      body.appendChild(reopenField);
    }
    dialog.appendChild(body);

    var footer = el('div', 'modal-footer');
    var submit = button('Apply', 'btn btn-danger', function () {
      var extra = {};
      var reason = reasonInput.value.trim();
      if (modal.needsReason && !reason) {
        setNotice('error', 'A reason is required.');
        render();
        return;
      }
      if (reason) extra.reason = reason;
      if (reopenSelect) extra.reopen_to = reopenSelect.value;
      submit.disabled = true;
      performAction(modal.taskId, modal.op, extra);
    });
    appendAll(footer, button('Close', 'btn btn-ghost', closeModal), submit);
    dialog.appendChild(footer);
    overlay.appendChild(dialog);
    return overlay;
  }

  function renderModal() {
    var modal = state.modal;
    if (!modal) return null;
    if (modal.kind === 'detail') return renderDetailModal(modal);
    if (modal.kind === 'create') return renderCreateModal();
    if (modal.kind === 'action') return renderActionModal(modal);
    return null;
  }

  function render() {
    setChildren(appRoot);

    var shell = el('div', 'app-shell');
    shell.appendChild(renderHeader());

    if (state.notice && state.notice.text) {
      shell.appendChild(el('div', 'notice notice-' + (state.notice.kind || 'error'), state.notice.text));
    }

    var main = el('main', 'app-main');
    if (!csrfToken) {
      main.appendChild(renderLogin());
    } else if (!state.activeSpace) {
      main.appendChild(renderOnboarding());
    } else {
      var grid = el('div', 'workspace-grid');
      grid.appendChild(renderSidebar());
      grid.appendChild(state.view === 'board' ? renderBoardView() : renderIssuesView());
      main.appendChild(grid);
    }
    shell.appendChild(main);
    appRoot.appendChild(shell);

    var modalNode = renderModal();
    if (modalNode) appRoot.appendChild(modalNode);
  }

  document.addEventListener('keydown', function (event) {
    if (event.key === 'Escape' && state.modal) {
      closeModal();
    }
  });

  render();
})();
`;
