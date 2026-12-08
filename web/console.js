// cnb2api 控制台 — 无框架、无依赖。
// 所有管理请求发往 /v1/admin/*；会话存放在 HttpOnly cookie 中，
// 页面脚本不会接触管理员密钥。
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const loginView = $('login-view');
  const appView = $('app-view');
  const createOverlay = $('create-overlay');
  const confirmOverlay = $('confirm-overlay');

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
    try { body = await res.json(); } catch { /* 非 JSON 错误体 */ }
    if (!res.ok) {
      const message = body?.error?.message || `请求失败（HTTP ${res.status}）`;
      const err = new Error(message);
      err.status = res.status;
      throw err;
    }
    return body;
  }

  function formatNumber(n) {
    return typeof n === 'number' ? n.toLocaleString('en-US') : '—';
  }

  // Token 数较大时按 M（百万）/B（十亿）缩写，保留 1 位小数；低于一百万仍显示完整数字。
  function formatTokens(n) {
    if (typeof n !== 'number') return '—';
    if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1)}B`;
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
    return n.toLocaleString('en-US');
  }

  function animateRail() {
    const fill = $('rail-fill');
    fill.style.width = '0%';
    requestAnimationFrame(() => { fill.style.width = '100%'; });
    setTimeout(() => { fill.style.width = '0%'; }, 900);
  }

  // --- 会话 -------------------------------------------------------------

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
      showError($('login-error'), '请输入管理员密钥。');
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
    try { await api('/logout', { method: 'POST' }); } catch { /* 仍在本地退出 */ }
    appView.hidden = true;
    loginView.hidden = false;
    $('admin-secret').value = '';
    $('admin-secret').focus();
  });

  // --- 数据加载 ---------------------------------------------------------

  async function loadAll() {
    showError($('app-error'), '');
    try {
      await Promise.all([loadStats(), loadKeys()]);
      animateRail();
      const now = new Date();
      $('updated-at').textContent = `更新于 ${now.toLocaleTimeString('zh-CN', { hour12: false })}`;
    } catch (e) {
      if (e.status === 401) {
        appView.hidden = true;
        loginView.hidden = false;
        showError($('login-error'), '会话已过期，请重新登录。');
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
    $('stat-prompt').textContent = formatTokens(total.prompt);
    $('stat-completion').textContent = formatTokens(total.completion);
    $('stat-errors').textContent = formatNumber(total.errors);
  }

  function actionButton(label) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-quiet btn-small';
    btn.textContent = label;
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
      pill.textContent = key.enabled ? '启用' : '已禁用';
      statusCell.appendChild(pill);

      const columns = [
        key.stats.requests,
        key.stats.prompt_tokens,
        key.stats.completion_tokens,
        key.stats.errors,
      ];
      const statCells = columns.map((value, index) => {
        const td = document.createElement('td');
        td.className = 'num';
        // 输入/输出列（索引 1、2）是 token 数，按 M/B 缩写；请求/错误保持千分位。
        td.textContent = (index === 1 || index === 2) ? formatTokens(value) : formatNumber(value);
        return td;
      });

      const actionsCell = document.createElement('td');
      const actions = document.createElement('div');
      actions.className = 'row-actions';

      const toggle = actionButton(key.enabled ? '禁用' : '启用');
      toggle.addEventListener('click', () => {
        // 禁用内置密钥会切断所有使用该密钥的客户端，且完整值在 .cnb.yml 中，
        // 控制台无法查看，因此先确认。
        if (key.builtin && key.enabled) {
          openConfirm({
            kind: 'disable', id: key.id, prefix: key.prefix,
            title: '禁用内置密钥？',
            body: `${key.prefix} 是 .cnb.yml 中配置的 PROXY_KEY。所有使用它的客户端都会被拒绝，直到在控制台重新启用。你可以随时在此重新启用。`,
            actionLabel: '禁用密钥',
          });
        } else {
          applyToggle(key.id, key.enabled);
        }
      });

      actions.appendChild(toggle);
      // 内置 PROXY_KEY 不可删除，不显示删除操作。
      if (!key.builtin) {
        const del = actionButton('删除');
        del.addEventListener('click', () => openConfirm({
          kind: 'delete', id: key.id, prefix: key.prefix,
          title: '删除此密钥？',
          body: `使用 ${key.prefix} 的客户端将立即失去访问权限。此操作无法撤销。`,
          actionLabel: '删除密钥',
        }));
        actions.appendChild(del);
      }
      actionsCell.appendChild(actions);

      tr.append(keyCell, labelCell, statusCell, ...statCells, actionsCell);
      tbody.appendChild(tr);
    }
  }

  // --- 创建密钥弹窗 -----------------------------------------------------

  $('create-key-btn').addEventListener('click', () => {
    $('new-key-label').value = '';
    createOverlay.hidden = false;
    $('new-key-label').focus();
  });

  $('cancel-create-btn').addEventListener('click', () => {
    createOverlay.hidden = true;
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
      createOverlay.hidden = true;
      $('copy-key-btn').textContent = '复制';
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
      $('copy-key-btn').textContent = '已复制';
    } catch {
      $('copy-key-btn').textContent = '请手动选择并复制';
    }
  });

  // --- 确认弹窗（删除 / 禁用内置）--------------------------------------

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
    confirmOverlay.hidden = false;
    $('confirm-cancel-btn').focus();
  }

  function closeConfirm() {
    confirmOverlay.hidden = true;
    pendingAction = null;
  }

  $('confirm-cancel-btn').addEventListener('click', closeConfirm);
  confirmOverlay.addEventListener('click', (event) => {
    if (event.target === confirmOverlay) closeConfirm();
  });
  createOverlay.addEventListener('click', (event) => {
    if (event.target === createOverlay) createOverlay.hidden = true;
  });

  // 弹窗打开时把键盘焦点约束在弹窗内；Escape 关闭当前弹窗。
  function activeOverlay() {
    if (!confirmOverlay.hidden) return confirmOverlay;
    if (!createOverlay.hidden) return createOverlay;
    return null;
  }

  document.addEventListener('keydown', (event) => {
    const overlay = activeOverlay();
    if (!overlay) return;
    if (event.key === 'Escape') {
      if (overlay === confirmOverlay) closeConfirm();
      else overlay.hidden = true;
      return;
    }
    if (event.key !== 'Tab') return;
    const focusable = [...overlay.querySelectorAll('button, input')].filter((el) => !el.disabled);
    if (!focusable.length) return;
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

  // --- 刷新 -------------------------------------------------------------

  $('refresh-btn').addEventListener('click', loadAll);

  // 启动。
  checkSession();
})();
