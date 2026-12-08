// cnb2api console — no framework, no dependencies.
// All management calls go to /v1/admin/*; the session lives in an HttpOnly
// cookie set by /v1/admin/login, so JavaScript never touches the admin key.
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const loginView = $('login-view');
  const appView = $('app-view');
  const overlay = $('confirm-overlay');

  let pendingAction = null; // { kind: 'delete' | 'disable', id, prefix }
  let lastCreatedKey = '';

  function showError(el, message) {
    el.textContent = message || '';
    el.hidden = !message;
  }

  async function api(path, options = {}) {
    const res = await fetch(`/v1/admin${path}`, {
      credentials: 'same-origin',
      headers: options.body ? { 'Content-Type': 'application/json' } : {},
      ...options,
    });
    let body = null;
    try { body = await res.json(); } catch { /* non-JSON error body */ }
    if (!res.ok) {
      const message = body?.error?.message || `Request failed (HTTP ${res.status})`;
      const err = new Error(message);
      err.status = res.status;
      throw err;
    }
    return body;
  }

  function formatNumber(n) {
    return typeof n === 'number' ? n.toLocaleString('en-US') : '—';
  }

  function animateRail() {
    const fill = $('rail-fill');
    fill.style.width = '0%';
    requestAnimationFrame(() => { fill.style.width = '100%'; });
    setTimeout(() => { fill.style.width = '0%'; }, 900);
  }

  // --- Session ----------------------------------------------------------

  async function checkSession() {
    try {
      const { authenticated } = await api('/session');
      if (authenticated) {
        await enterApp();
      } else {
        loginView.hidden = false;
        appView.hidden = true;
        $('admin-secret').focus();
      }
    } catch (e) {
      loginView.hidden = false;
      appView.hidden = true;
      showError($('login-error'), e.message);
    }
  }

  async function enterApp() {
    loginView.hidden = true;
    appView.hidden = false;
    showError($('login-error'), '');
    await loadAll();
  }

  $('login-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const secret = $('admin-secret').value;
    showError($('login-error'), '');
    if (!secret) {
      showError($('login-error'), 'Enter the admin key to continue.');
      return;
    }
    const submit = $('login-submit');
    submit.disabled = true;
    try {
      await api('/login', {
        method: 'POST',
        body: JSON.stringify({ secret }),
      });
      $('admin-secret').value = '';
      await enterApp();
    } catch (e) {
      showError($('login-error'), e.message);
    } finally {
      submit.disabled = false;
    }
  });

  $('signout-btn').addEventListener('click', async () => {
    try { await api('/logout', { method: 'POST' }); } catch { /* sign out locally anyway */ }
    appView.hidden = true;
    loginView.hidden = false;
    $('admin-secret').value = '';
    $('admin-secret').focus();
  });

  // --- Data loading -----------------------------------------------------

  async function loadAll() {
    showError($('app-error'), '');
    try {
      await Promise.all([loadStats(), loadKeys()]);
      animateRail();
      const now = new Date();
      $('updated-at').textContent = `Updated ${now.toLocaleTimeString('en-US', { hour12: false })}`;
    } catch (e) {
      if (e.status === 401) {
        appView.hidden = true;
        loginView.hidden = false;
        showError($('login-error'), 'Session expired. Sign in again.');
      } else {
        showError($('app-error'), e.message);
      }
    }
  }

  async function loadStats() {
    const s = await api('/stats');
    const total = (s.keys || []).reduce((acc, k) => {
      acc.requests += k.stats.requests || 0;
      acc.prompt += k.stats.prompt_tokens || 0;
      acc.completion += k.stats.completion_tokens || 0;
      acc.errors += k.stats.errors || 0;
      return acc;
    }, { requests: 0, prompt: 0, completion: 0, errors: 0 });

    $('stat-requests').textContent = formatNumber(total.requests);
    $('stat-prompt').textContent = formatNumber(total.prompt);
    $('stat-completion').textContent = formatNumber(total.completion);
    $('stat-errors').textContent = formatNumber(total.errors);
  }

  function actionButton(label, disabled = false) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-quiet btn-small';
    btn.textContent = label;
    btn.disabled = disabled;
    return btn;
  }

  async function loadKeys() {
    const { data } = await api('/keys');
    const tbody = $('key-rows');
    tbody.replaceChildren();
    $('keys-empty').hidden = data.length > 0;

    for (const key of data) {
      const tr = document.createElement('tr');

      const keyCell = document.createElement('td');
      const code = document.createElement('code');
      code.textContent = key.prefix;
      keyCell.appendChild(code);

      const labelCell = document.createElement('td');
      labelCell.textContent = key.label || '—';

      const statusCell = document.createElement('td');
      const pill = document.createElement('span');
      pill.className = `pill ${key.enabled ? 'pill-active' : 'pill-disabled'}`;
      pill.textContent = key.enabled ? 'Active' : 'Disabled';
      statusCell.appendChild(pill);

      const values = [
        key.stats.requests,
        key.stats.prompt_tokens,
        key.stats.completion_tokens,
        key.stats.errors,
      ];
      const statCells = values.map((value) => {
        const td = document.createElement('td');
        td.className = 'num';
        td.textContent = formatNumber(value);
        return td;
      });

      const actionsCell = document.createElement('td');
      const actions = document.createElement('div');
      actions.className = 'row-actions';

      const toggle = actionButton(key.enabled ? 'Disable' : 'Enable');
      toggle.addEventListener('click', () => {
        // Disabling the built-in key can cut off every client using it, and the
        // full value lives in .cnb.yml rather than the console — confirm first.
        if (key.builtin && key.enabled) {
          openConfirm({
            kind: 'disable', id: key.id, prefix: key.prefix,
            title: 'Disable the built-in key?',
            body: `${key.prefix} is the PROXY_KEY from .cnb.yml. All clients using it will be rejected until it is enabled again. Enable it here at any time.`,
            actionLabel: 'Disable key',
          });
        } else {
          applyToggle(key.id, key.enabled);
        }
      });

      actions.appendChild(toggle);
      // The built-in PROXY_KEY cannot be deleted; don't offer the action.
      if (!key.builtin) {
        const del = actionButton('Delete');
        del.addEventListener('click', () => openConfirm({
          kind: 'delete', id: key.id, prefix: key.prefix,
          title: 'Delete this key?',
          body: `Clients using ${key.prefix} will lose access immediately. This cannot be undone.`,
          actionLabel: 'Delete key',
        }));
        actions.appendChild(del);
      }
      actionsCell.appendChild(actions);

      tr.append(keyCell, labelCell, statusCell, ...statCells, actionsCell);
      tbody.appendChild(tr);
    }
  }

  // --- Create -----------------------------------------------------------

  $('create-key-btn').addEventListener('click', () => {
    $('new-key-panel').hidden = false;
    $('new-key-label').value = '';
    $('new-key-label').focus();
  });

  $('cancel-create-btn').addEventListener('click', () => {
    $('new-key-panel').hidden = true;
  });

  $('confirm-create-btn').addEventListener('click', async () => {
    const label = $('new-key-label').value.trim();
    const btn = $('confirm-create-btn');
    btn.disabled = true;
    try {
      const created = await api('/keys', {
        method: 'POST',
        body: JSON.stringify({ label }),
      });
      lastCreatedKey = created.key;
      $('created-key-value').textContent = created.key;
      $('created-key-banner').hidden = false;
      $('new-key-panel').hidden = true;
      $('copy-key-btn').textContent = 'Copy';
      await loadAll();
    } catch (e) {
      showError($('app-error'), e.message);
    } finally {
      btn.disabled = false;
    }
  });

  $('copy-key-btn').addEventListener('click', async () => {
    if (!lastCreatedKey) return;
    try {
      await navigator.clipboard.writeText(lastCreatedKey);
      $('copy-key-btn').textContent = 'Copied';
    } catch {
      $('copy-key-btn').textContent = 'Select and copy manually';
    }
  });

  // --- Confirmation dialog (delete / disable built-in) ------------------

  async function applyToggle(id, enabled) {
    try {
      await api(`/keys/${id}/${enabled ? 'disable' : 'enable'}`, { method: 'POST' });
      await loadAll();
    } catch (e) {
      showError($('app-error'), e.message);
    }
  }

  function openConfirm(action) {
    pendingAction = action;
    $('confirm-title').textContent = action.title;
    $('confirm-body').textContent = action.body;
    $('confirm-action-btn').textContent = action.actionLabel;
    overlay.hidden = false;
    $('confirm-cancel-btn').focus();
  }

  function closeConfirm() {
    overlay.hidden = true;
    pendingAction = null;
  }

  $('confirm-cancel-btn').addEventListener('click', closeConfirm);
  overlay.addEventListener('click', (event) => {
    if (event.target === overlay) closeConfirm();
  });
  // Keep keyboard focus inside the confirmation dialog while it is open.
  document.addEventListener('keydown', (event) => {
    if (overlay.hidden) return;
    if (event.key === 'Escape') { closeConfirm(); return; }
    if (event.key !== 'Tab') return;
    const focusable = [ $('confirm-cancel-btn'), $('confirm-action-btn') ];
    const current = focusable.indexOf(document.activeElement);
    if (event.shiftKey && current <= 0) {
      event.preventDefault();
      focusable[focusable.length - 1].focus();
    } else if (!event.shiftKey && current === focusable.length - 1) {
      event.preventDefault();
      focusable[0].focus();
    }
  });

  $('confirm-action-btn').addEventListener('click', async () => {
    if (!pendingAction) return;
    const action = pendingAction;
    const btn = $('confirm-action-btn');
    btn.disabled = true;
    try {
      if (action.kind === 'delete') {
        await api(`/keys/${action.id}`, { method: 'DELETE' });
        if (!$('created-key-banner').hidden) $('created-key-banner').hidden = true;
      } else if (action.kind === 'disable') {
        await api(`/keys/${action.id}/disable`, { method: 'POST' });
      }
      closeConfirm();
      await loadAll();
    } catch (e) {
      showError($('app-error'), e.message);
      closeConfirm();
    } finally {
      btn.disabled = false;
    }
  });

  // --- Refresh ----------------------------------------------------------

  $('refresh-btn').addEventListener('click', loadAll);

  // Start.
  checkSession();
})();
