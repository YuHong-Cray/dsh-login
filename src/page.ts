/**
 * dsh-login — the login/register page and the administrator's account console.
 *
 * Single self-contained HTML documents (no external assets, no framework):
 * they are served by the gate before the user holds any session, so they must
 * not depend on the app bundle. The login page talks to the gate's own
 * endpoints (POST /dsh-login/login, /dsh-login/register, GET /dsh-login/state)
 * with fetch + JSON; a no-JS fallback keeps the plain forms working. The
 * account console is a plain form page, embedded same-origin by the app's
 * right-sidebar tab.
 */
import type { AccountRow } from './store.ts'
import type { DefaultModelSelection, ProviderSummary } from './model-config.ts'
import { KNOWN_APIS, listPresets } from './provider-presets.ts'
import { BRAND_MARK_SRC } from './brand.ts'

/** The product name shown on the login page. */
const BRAND_NAME = 'STP Harness'

function escapeHtml(value: unknown): string {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

function escapeJs(value: unknown): string {
  return String(value)
    .replaceAll('\\', '\\\\')
    .replaceAll("'", "\\'")
    .replaceAll('</', '<\\/')
    .replaceAll('\r', ' ')
    .replaceAll('\n', ' ')
}

/** The login/register page state. */
export interface LoginPageOptions {
  /** Error banner text. */
  readonly error?: string
  /** Notice banner text. */
  readonly notice?: string
  /** The tab that starts active. */
  readonly mode?: 'login' | 'register'
  /** Validated return path after a successful login. */
  readonly next?: string
  /** Whether the register tab is offered. */
  readonly registerOpen?: boolean
  /** The configured administrator name the first-run hint offers. */
  readonly adminName?: string
}

/**
 * Render the login/register page.
 * @param options - the page state: `error` and `notice` messages, the active
 *   `mode`, the validated `next` return path, whether the register tab shows,
 *   and the configured administrator name the first-run prompt offers.
 * @returns the page HTML.
 */
export function loginPage(options: LoginPageOptions = {}): string {
  const { error = '', notice = '', mode = 'login', next = '/', registerOpen = true, adminName = '' } = options
  const err = error ? `<div class="alert" role="alert" id="server-error">${escapeHtml(error)}</div>` : ''
  const noticeHtml = notice ? `<div class="alert ok" role="status" id="server-notice">${escapeHtml(notice)}</div>` : ''
  const nextAttr = escapeHtml(next)
  const initialMode = mode === 'register' && registerOpen ? 'register' : 'login'
  const registerTabs = registerOpen
    ? '<button type="button" class="tab" data-tab="register">注册</button>'
    : ''
  const registerForm = registerOpen
    ? `
  <form id="form-register" class="pane" ${initialMode === 'register' ? '' : 'hidden'} method="post" action="/dsh-login/register" novalidate>
    <h2>创建账号</h2>
    <p class="sub">空账号库的首个注册成为管理员并直接进入；其他账号写入本机账号库，需管理员审批后登录</p>
    ${inputRow('reg-username', 'username', '用户名', adminName === '' ? '2-32 位，支持中英文、数字、_ . -' : `2-32 位，支持中英文、数字、_ . -；管理员账号：${adminName}`, true, initialMode === 'register')}
    ${passwordRow('reg-password', '设置密码', 8)}
    ${passwordRow('reg-password2', '确认密码', 8)}
    <button class="primary" type="submit" id="btn-register">创建账号并登录</button>
    <input type="hidden" name="next" value="${nextAttr}" />
  </form>`
    : ''

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex" />
  <title>登录 · STP Harness</title>
  <style>
    :root{
      --bg:#0f1115; --card:#131722; --card2:#0e1119;
      --line:#232936; --line-strong:#2f3844;
      --text:#f9fafb; --muted:#cfd3d6; --faint:#adb2b8;
      --accent:#5686fe; --accent-strong:#3b82f6;
      --ok:#3ecf8e; --err-bg:#2a1518; --err-line:#5c2b30; --err-text:#ff9d94;
      --warn-bg:#2a2213; --warn-line:#57431d; --warn-text:#ffd97a;
    }
    *{box-sizing:border-box}
    html,body{margin:0;padding:0}
    body{
      min-height:100vh; display:flex; flex-direction:column; align-items:center; justify-content:center;
      background:var(--bg); color:var(--text);
      font:15px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei","Helvetica Neue",Helvetica,Arial,sans-serif;
      padding:24px 16px; position:relative; overflow-x:hidden;
    }
    body::before{
      content:""; position:fixed; inset:-40% -20% auto -20%; height:70vh; pointer-events:none;
      background:radial-gradient(60% 55% at 50% 35%, rgba(86,134,254,.22), transparent 70%);
      filter:blur(10px);
    }
    .card{
      position:relative; width:min(430px,100%);
      background:linear-gradient(180deg,var(--card),var(--card2));
      border:1px solid var(--line); border-radius:18px;
      padding:30px 28px 22px;
      box-shadow:0 24px 70px rgba(0,0,0,.55), 0 2px 8px rgba(0,0,0,.4);
    }
    .brand{display:flex; align-items:center; gap:12px; margin-bottom:22px}
    .brand .mark{flex:0 0 auto; display:flex}
    .brand .mark img{display:block; width:40px; height:40px; border-radius:9px}
    .brand .name{font-size:18px; font-weight:700; letter-spacing:.02em; color:var(--text)}
    .brand .name small{display:block; font-size:11px; font-weight:400; color:var(--faint); letter-spacing:.5px; margin-top:2px}
    .state-bar{
      display:none; align-items:center; justify-content:space-between; gap:10px;
      background:rgba(86,134,254,.10); border:1px solid rgba(86,134,254,.32); border-radius:10px;
      padding:8px 12px; margin-bottom:16px; font-size:13px; color:var(--muted);
    }
    .state-bar.show{display:flex}
    .state-bar a{color:var(--accent); text-decoration:none; font-weight:600}
    .state-bar a:hover{text-decoration:underline}
    .tabs{
      display:flex; gap:4px; background:var(--card2); border:1px solid var(--line);
      border-radius:11px; padding:4px; margin-bottom:20px;
    }
    .tab{
      flex:1; border:0; border-radius:8px; background:transparent; color:var(--muted);
      font-size:14px; font-weight:600; padding:8px 0; cursor:pointer; transition:all .15s ease;
    }
    .tab:hover{color:var(--text)}
    .tab.active{background:#1a2030; color:var(--text); box-shadow:inset 0 0 0 1px var(--line-strong)}
    h2{margin:0 0 4px; font-size:17px; font-weight:650}
    .sub{margin:0 0 18px; font-size:12.5px; color:var(--faint)}
    .sub code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:11.5px; color:var(--muted); background:var(--card2); border:1px solid var(--line); border-radius:5px; padding:1px 5px}
    .field{margin-bottom:14px}
    .field label{display:block; font-size:13px; color:var(--muted); margin-bottom:6px}
    .control{position:relative}
    .control input{
      width:100%; height:46px; border:1px solid var(--line-strong); border-radius:10px;
      background:var(--card2); color:var(--text); font-size:14.5px;
      padding:0 42px 0 14px; outline:none; transition:border-color .15s ease, box-shadow .15s ease;
    }
    .control input::placeholder{color:var(--faint)}
    .control input:focus{border-color:var(--accent); box-shadow:0 0 0 3px rgba(86,134,254,.20)}
    .eye{
      position:absolute; right:6px; top:50%; transform:translateY(-50%);
      width:32px; height:32px; border:0; border-radius:8px; background:transparent;
      color:var(--faint); cursor:pointer; display:flex; align-items:center; justify-content:center;
    }
    .eye:hover{color:var(--muted); background:rgba(255,255,255,.04)}
    .hint{font-size:11.5px; color:var(--faint); margin-top:5px; min-height:0}
    .alert{
      border-radius:10px; padding:9px 12px; font-size:13px; margin-bottom:14px; line-height:1.45;
    }
    .alert.error{background:var(--err-bg); border:1px solid var(--err-line); color:var(--err-text)}
    .alert.warn{background:var(--warn-bg); border:1px solid var(--warn-line); color:var(--warn-text)}
    .alert.ok{background:rgba(62,207,142,.10); border:1px solid rgba(62,207,142,.35); color:var(--ok)}
    .alert a{color:inherit; text-decoration:underline; word-break:break-all}
    .primary{
      width:100%; height:47px; margin-top:4px; border:0; border-radius:11px; cursor:pointer;
      background:linear-gradient(135deg,var(--accent) 0%,var(--accent-strong) 100%);
      color:#fff; font-size:15px; font-weight:650; letter-spacing:.3px;
      display:flex; align-items:center; justify-content:center; gap:8px;
      transition:filter .15s ease, transform .05s ease;
    }
    .primary:hover{filter:brightness(1.08)}
    .primary:active{transform:translateY(1px)}
    .primary:disabled{filter:grayscale(.4) brightness(.8); cursor:wait}
    .spinner{
      width:15px; height:15px; border-radius:50%; display:none;
      border:2px solid rgba(255,255,255,.35); border-top-color:#fff; animation:spin .7s linear infinite;
    }
    .primary.loading .spinner{display:inline-block}
    @keyframes spin{to{transform:rotate(360deg)}}
    .foot{margin-top:20px; text-align:center; font-size:11.5px; color:var(--faint); line-height:1.7}
    .foot .dot{margin:0 6px; opacity:.6}
    @media (max-width:480px){
      .card{padding:24px 20px 18px; border-radius:16px}
    }
  </style>
</head>
<body>
  <main class="card" aria-busy="false">
    <div class="brand">
      <span class="mark"><img src="${BRAND_MARK_SRC}" width="40" height="40" alt="" aria-hidden="true" /></span>
      <div class="name">${BRAND_NAME}<small>Web GUI · 统一登录</small></div>
    </div>

    <div class="state-bar" id="state-bar">
      <span id="state-text"></span>
      <span><a href="/" id="state-enter">进入应用</a> &nbsp;·&nbsp; <a href="/dsh-login/logout" id="state-logout">退出登录</a></span>
    </div>

    <div class="alert warn" id="db-warn" hidden>账号库暂不可用，登录与注册会失败。请稍后重试。</div>
    ${noticeHtml}
    ${err}

    <div class="tabs" role="tablist" id="tabs">
      <button type="button" class="tab${initialMode === 'login' ? ' active' : ''}" data-tab="login" role="tab">登录</button>
      ${registerTabs}
    </div>

    <form id="form-login" class="pane" ${initialMode === 'login' ? '' : 'hidden'} method="post" action="/dsh-login/login" novalidate>
      <h2>登录</h2>
      <p class="sub">使用已注册的账号登录 STP</p>
      ${inputRow('login-username', 'username', '用户名', '', false, initialMode === 'login')}
      ${passwordRow('login-password', '密码', 8)}
      <button class="primary" type="submit" id="btn-login">
        <span class="spinner" aria-hidden="true"></span><span class="label">登 录</span>
      </button>
      <input type="hidden" name="next" value="${nextAttr}" />
    </form>
    ${registerForm}
  </main>

  <footer class="foot">
    STP Harness<span class="dot">·</span>账号由 dsh-login 在本机账号库中校验
  </footer>

  <script>
  (() => {
    const NEXT = '${escapeJs(next)}';
    const REGISTER_OPEN = ${registerOpen ? 'true' : 'false'};
    const $ = (id) => document.getElementById(id);
    const tabs = $('tabs');

    function showAlert(kind, text) {
      document.querySelectorAll('.alert.error, .alert.ok').forEach((n) => n.remove());
      if (!text) return;
      const box = document.createElement('div');
      box.className = 'alert ' + kind;
      box.setAttribute('role', 'alert');
      box.textContent = text;
      const bar = $('state-bar');
      bar ? box.insertAdjacentElement('afterend', box) : document.querySelector('.card').prepend(box);
    }
    function setBusy(btn, busy) {
      btn.classList.toggle('loading', busy);
      btn.disabled = busy;
    }
    // A small branded "opening" screen for the pre-opened window.
    const OPENING_HTML =
      '<!doctype html><html><head><meta charset="utf-8"><title>正在打开…</title>' +
      '<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;' +
      'background:#0b0e14;color:#9aa4b8;font:14px system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif}' +
      '.w{display:flex;align-items:center;gap:10px}' +
      '.s{width:16px;height:16px;border:2px solid rgba(255,255,255,.18);border-top-color:#5b8cff;' +
      'border-radius:50%;animation:sp .7s linear infinite}' +
      '@keyframes sp{to{transform:rotate(360deg)}}</style></head>' +
      '<body><div class="w"><span class="s"></span>正在打开…</div></body></html>';
    // Pre-open a window DURING the user gesture and hand back a handle. The
    // cross-port handoff target is navigated there after the (possibly slow,
    // 30s~2min provisioning) fetch: a window.open() called after that await
    // would be rejected by the popup blocker.
    function openPlaceholder() {
      let pop = null;
      try { pop = window.open('', '_blank'); } catch (e) { pop = null; }
      if (pop) {
        try { pop.document.open(); pop.document.write(OPENING_HTML); pop.document.close(); } catch (e) {}
      }
      return pop;
    }
    async function post(form, btn, url) {
      const data = Object.fromEntries(new FormData(form).entries());
      setBusy(btn, true);
      const label = btn.querySelector('.label');
      const origLabel = label ? label.textContent : btn.textContent;
      const pop = openPlaceholder();
      const closePop = () => { try { if (pop) pop.close(); } catch (e) {} };
      // A regular user's first login blocks on server-side provisioning
      // (30s~2min). Say so after 8s so a slow answer is not silent.
      const waitHint = setTimeout(() => {
        if (label) label.textContent = '正在创建独立环境（约需 30 秒~2 分钟），请勿关闭页面…';
        else btn.textContent = '正在创建独立环境（约需 30 秒~2 分钟），请勿关闭页面…';
      }, 8000);
      try {
        // The hub answers this JSON protocol with { ok: true, target }: a JS
        // caller cannot read the Location of a redirect (a manual-redirect
        // response is opaque — status 0, unreadable headers), so the target
        // has to be delivered explicitly.
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-dsh-login-json': '1' },
          body: JSON.stringify(data),
        });
        let body = null;
        try { body = await res.json(); } catch (e) { /* non-JSON response */ }
        if (res.status === 200 && body !== null && body.ok === true && body.pending === true) {
          // Registration succeeded, but the account waits for an administrator:
          // no session was issued, so stay on the page and say so.
          closePop();
          showAlert('ok', typeof body.message === 'string' ? body.message : '注册成功，请等待管理员审批');
          activate('login');
          return;
        }
        if (res.status === 200 && body !== null && body.ok === true && typeof body.target === 'string') {
          const loc = body.target;
          let target = null;
          try { target = new URL(loc, window.location.href); } catch (e) {}
          const crossOrigin = target !== null &&
            (target.hostname !== window.location.hostname || target.port !== window.location.port);
          if (crossOrigin) {
            // A regular user lands on their own instance on another port:
            // send the pre-opened window there (a NEW WINDOW), keeping this
            // tab on the hub so the account can be switched back.
            if (pop) {
              try { pop.location.href = loc; }
              catch (e) { closePop(); window.location.replace(loc); return; }
              showAlert('ok', '已在新窗口打开独立环境。当前页面保留；需要时用「退出登录」切换账号。');
              return;
            }
            window.location.replace(loc); // placeholder blocked: same tab
            return;
          }
          closePop();
          window.location.replace(loc || (NEXT || '/'));
          return;
        }
        closePop();
        const msg = body !== null && typeof body.error === 'string'
          ? body.error
          : '请求失败（' + res.status + '）';
        showAlert('error', msg);
      } catch (e) {
        closePop();
        showAlert('error', '网络错误，请确认连接后重试。');
      } finally {
        clearTimeout(waitHint);
        if (label) label.textContent = origLabel;
        else if (btn.textContent !== origLabel) btn.textContent = origLabel;
        setBusy(btn, false);
      }
    }
    // Tab switching
    function activate(name) {
      document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
      $('form-login').hidden = name !== 'login';
      const reg = $('form-register');
      if (reg) reg.hidden = name !== 'register';
      const first = name === 'login' ? $('login-username') : $('reg-username');
      if (first && window.matchMedia('(max-width:480px)').matches) { try { first.focus() } catch (e) {} }
    }
    tabs.addEventListener('click', (ev) => {
      const t = ev.target.closest('.tab');
      if (t) activate(t.dataset.tab);
    });
    // Password visibility toggles
    document.querySelectorAll('.eye').forEach((btn) => {
      btn.addEventListener('click', () => {
        const input = document.getElementById(btn.dataset.target);
        if (!input) return;
        input.type = input.type === 'password' ? 'text' : 'password';
        btn.setAttribute('aria-label', input.type === 'password' ? '显示密码' : '隐藏密码');
      });
    });
    // Submit handlers (JSON fetch; the plain form fallback still works without JS)
    const fl = $('form-login');
    if (fl) fl.addEventListener('submit', (ev) => { ev.preventDefault(); post(fl, $('btn-login'), '/dsh-login/login'); });
    const fr = $('form-register');
    if (fr) fr.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const p1 = $('reg-password').value;
      const p2 = $('reg-password2').value;
      if (p1 !== p2) { showAlert('error', '两次输入的密码不一致。'); return; }
      post(fr, $('btn-register'), '/dsh-login/register');
    });
    // Session + database state on load
    (async () => {
      try {
        const res = await fetch('/dsh-login/state', { cache: 'no-store' });
        if (!res.ok) return;
        const st = await res.json();
        if (st.authenticated) {
          const bar = $('state-bar');
          $('state-text').textContent = '已登录：' + (st.username || '') + '（当前会话有效）';
          bar.classList.add('show');
          $('state-enter').href = NEXT || '/';
        }
        if (st.db !== 'up') $('db-warn').hidden = false;
      } catch (e) { /* state endpoint unavailable; page still works */ }
    })();
  })();
  </script>
</body>
</html>
`
}

/**
 * Render one labelled input row.
 * @param id - the input element id.
 * @param name - the form field name.
 * @param label - visible label text.
 * @param hint - optional help text below the input.
 * @param unused - reserved positional slot; the row reads `focus` instead.
 * @param focus - whether this row receives initial focus.
 * @returns the row markup.
 */
function inputRow(id: string, name: string, label: string, hint: string, unused: boolean, focus: boolean): string {
  void unused
  const attr = focus ? ' autofocus' : ''
  const hintHtml = hint ? `<div class="hint">${escapeHtml(hint)}</div>` : ''
  return `
  <div class="field">
    <label for="${id}">${escapeHtml(label)}</label>
    <div class="control">
      <input id="${id}" name="${name}" type="text" autocomplete="username" maxlength="64" required minlength="2"${attr} />
    </div>
    ${hintHtml}
  </div>`
}

/**
 * Render one password input row with its reveal button.
 * @param id - the input element id; the form field name follows from it.
 * @param label - visible label text.
 * @param minlength - the minimum accepted password length.
 * @returns the row markup.
 */
function passwordRow(id: string, label: string, minlength: number): string {
  return `
  <div class="field">
    <label for="${id}">${escapeHtml(label)}</label>
    <div class="control">
      <input id="${id}" name="${id.endsWith('2') ? 'password2' : 'password'}" type="password" autocomplete="current-password" maxlength="128" required minlength="${minlength}" />
      <button type="button" class="eye" data-target="${id}" aria-label="显示密码" tabindex="-1">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
      </button>
    </div>
  </div>`
}

/** The administrator's account console state. */
export interface UsersPageOptions {
  /** Every account in the store, in the store's own order. */
  readonly accounts: readonly AccountRow[]
  /** The signed-in administrator, whose own row offers no actions. */
  readonly viewer: string
  /** Result of the action that redirected here. */
  readonly notice?: string
  /** Failure the action reported. */
  readonly error?: string
}

/**
 * @param value - an ISO timestamp from the account store, or null.
 * @returns the server's local date and time, or an em dash.
 */
function formatWhen(value: string | null): string {
  if (value === null || value === '') return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return escapeHtml(value)
  return escapeHtml(date.toLocaleString('zh-CN', { hour12: false }))
}

/**
 * @param status - one account status.
 * @returns its label and the CSS modifier that colours it.
 */
function statusLabel(status: string): { label: string; tone: 'approved' | 'pending' | 'rejected' } {
  if (status === 'pending') return { label: '待审批', tone: 'pending' }
  if (status === 'rejected') return { label: '已拒绝', tone: 'rejected' }
  return { label: '已批准', tone: 'approved' }
}

/**
 * Render one action form: the console's POST endpoints answer with a redirect
 * back to the same page, so every action is a plain HTML form.
 * @param username - the account the action targets.
 * @param action - the operation the gate performs.
 * @param label - the button text.
 * @param tone - the button's CSS modifier.
 * @returns the form markup.
 */
function actionForm(
  username: string,
  action: 'approve' | 'reject' | 'delete' | 'allow-models' | 'deny-models',
  label: string,
  tone: 'ok' | 'no' | 'del',
): string {
  const confirm = action === 'delete'
    ? ' onsubmit="return confirm(\'确定删除该账号？其登录会话和独立环境也会被清除。\')"'
    : ''
  return `<form method="post" action="/dsh-login/users"${confirm}>`
    + `<input type="hidden" name="action" value="${action}" />`
    + `<input type="hidden" name="username" value="${escapeHtml(username)}" />`
    + `<button type="submit" class="${tone}">${label}</button></form>`
}

/** @param value - the raw `model_self_service` column. @returns whether it is an explicit allow. */
function allowsModels(value: unknown): boolean {
  return value === 1 || value === '1' || value === true
}

/**
 * @param account - one listed account.
 * @param viewer - the signed-in administrator.
 * @returns the self-service model column: the switch and the console link.
 */
function modelCell(account: AccountRow, viewer: string): string {
  if (account.username === viewer) return '<span class="self">当前账号</span>'
  const allow = allowsModels(account.model_self_service)
  const toggle = allow
    ? actionForm(account.username, 'deny-models', '禁止自行设置', 'no')
    : actionForm(account.username, 'allow-models', '允许自行设置', 'ok')
  const configure = `<a class="link" href="/dsh-login/users/models?user=${encodeURIComponent(account.username)}">配置模型</a>`
  return `<span class="tag ${allow ? 'allow' : 'deny'}">${allow ? '已允许' : '已禁止'}</span>`
    + `<div class="ops">${toggle}${configure}</div>`
}

/**
 * @param account - one listed account.
 * @param viewer - the signed-in administrator.
 * @returns the action forms valid for that account.
 */
function rowActions(account: AccountRow, viewer: string): string {
  if (account.username === viewer) return '<span class="self">当前账号</span>'
  const forms: string[] = []
  if (account.status !== 'approved') forms.push(actionForm(account.username, 'approve', '批准', 'ok'))
  if (account.status !== 'rejected') forms.push(actionForm(account.username, 'reject', '拒绝', 'no'))
  forms.push(actionForm(account.username, 'delete', '删除', 'del'))
  return forms.join('')
}

/**
 * Render the administrator's account console: every account, its approval
 * state, its self-service model switch, and the actions that change them.
 * @param options - the accounts, the viewer, and the previous action's result.
 * @returns the page HTML.
 */
export function usersPage(options: UsersPageOptions): string {
  const { accounts, viewer, notice = '', error = '' } = options
  const pending = accounts.filter(account => account.status === 'pending').length
  const rows = accounts.length === 0
    ? '<tr><td colspan="6" class="muted">还没有账号。</td></tr>'
    : accounts.map((account) => {
      const tone = statusLabel(account.status)
      return '<tr>'
        + `<td class="u">${escapeHtml(account.username)}</td>`
        + `<td><span class="tag ${tone.tone}">${tone.label}</span></td>`
        + `<td>${modelCell(account, viewer)}</td>`
        + `<td>${formatWhen(account.created_at)}</td>`
        + `<td>${formatWhen(account.last_login_at)}</td>`
        + `<td><div class="ops">${rowActions(account, viewer)}</div></td>`
        + '</tr>'
    }).join('')
  const banners = [
    notice === '' ? '' : `<div class="banner ok" role="status">${escapeHtml(notice)}</div>`,
    error === '' ? '' : `<div class="banner err" role="alert">${escapeHtml(error)}</div>`,
  ].join('')
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex" />
<title>用户管理 · STP Harness</title>
<style>
  :root{color-scheme:dark}
  *{box-sizing:border-box}
  html,body{margin:0}
  body{background:#0b0e14;color:#e8ebf2;padding:16px;
    font:14px/1.55 ui-sans-serif,system-ui,-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
  h1{margin:0 0 4px;font-size:16px;font-weight:650}
  .who{margin:0 0 12px;color:#8b94a7;font-size:12.5px}
  .who b{color:#e8ebf2;font-weight:600}
  .who a{color:#aab8ff;text-decoration:none}
  .who a:hover{text-decoration:underline}
  .dot{margin:0 6px;opacity:.6}
  .sum{margin:0 0 12px;color:#8b94a7;font-size:12.5px}
  .banner{border-radius:9px;padding:8px 11px;font-size:12.5px;margin:0 0 12px}
  .banner.ok{background:rgba(62,207,142,.10);border:1px solid rgba(62,207,142,.35);color:#3ecf8e}
  .banner.err{background:#2a1518;border:1px solid #5c2b30;color:#ff9d94}
  .table-wrap{overflow-x:auto;border:1px solid #232936;border-radius:12px}
  table{border-collapse:collapse;width:100%;min-width:600px}
  th,td{padding:9px 12px;text-align:left;border-bottom:1px solid #1b2230;vertical-align:middle;white-space:nowrap}
  th{background:#0d1017;color:#8b94a7;font-size:11.5px;font-weight:600;letter-spacing:.4px}
  tr:last-child td{border-bottom:0}
  td.u{font-weight:600}
  .tag{display:inline-block;padding:1px 8px;border-radius:999px;font-size:11.5px;border:1px solid}
  .tag.approved{color:#3ecf8e;border-color:rgba(62,207,142,.4);background:rgba(62,207,142,.08)}
  .tag.allow{color:#3ecf8e;border-color:rgba(62,207,142,.4);background:rgba(62,207,142,.08)}
  .tag.deny{color:#8b94a7;border-color:#303949;background:#141a26}
  .tag.pending{color:#ffd97a;border-color:rgba(255,217,122,.4);background:rgba(255,217,122,.08)}
  .tag.rejected{color:#ff9d94;border-color:rgba(255,157,148,.4);background:rgba(255,157,148,.08)}
  .ops{display:flex;gap:6px;flex-wrap:wrap}
  .ops form{display:inline;margin:0}
  button{font:inherit;font-size:12px;padding:3px 9px;border-radius:7px;border:1px solid #303949;
    background:#1a2030;color:#c3cdf8;cursor:pointer}
  button:hover{background:#222a3d}
  button.ok{color:#3ecf8e;border-color:rgba(62,207,142,.45)}
  button.no{color:#ffd97a;border-color:rgba(255,217,122,.45)}
  button.del{color:#ff9d94;border-color:rgba(255,157,148,.45)}
  .self{color:#5b6478;font-size:12px}
  .link{color:#aab8ff;font-size:12px;text-decoration:none}
  .link:hover{text-decoration:underline}
  .muted{color:#5b6478}
  @media (max-width:520px){body{padding:12px}th,td{padding:8px 9px}}
</style></head>
<body><main>
  <h1>用户管理</h1>
  <p class="who">当前登录：<b>${escapeHtml(viewer)}</b>（管理员）<span class="dot">·</span><a href="/dsh-login/account">账户</a><span class="dot">·</span><a href="/dsh-login/logout">退出登录</a></p>
  ${banners}
  <p class="sum">共 ${String(accounts.length)} 个账号，其中 ${String(pending)} 个待审批。</p>
  <div class="table-wrap"><table>
    <thead><tr><th>用户名</th><th>状态</th><th>自行设置模型</th><th>注册时间</th><th>最近登录</th><th>操作</th></tr></thead>
    <tbody>${rows}</tbody>
  </table></div>
</main></body></html>
`
}

/** The shared model-management page state, used by the user page and the administrator page. */
export interface ModelsPageOptions {
  /** Page heading, e.g.「我的模型」or「<user> 的模型」. */
  readonly heading: string
  /** One-line explanation under the heading. */
  readonly lead: string
  /** Form target: `/dsh-login/models` or `/dsh-login/users/models?user=…`. */
  readonly action: string
  /** The provider directory read from the target instance. */
  readonly providers: readonly ProviderSummary[]
  /** The target instance's current default selection. */
  readonly defaultModel?: DefaultModelSelection
  /** Result of the action that redirected here. */
  readonly notice?: string
  /** Failure the action reported. */
  readonly error?: string
  /** Why the directory could not be read (the add form stays usable). */
  readonly readError?: string
  /** The previously submitted add-form values, kept so a failed save does not
   *  wipe what the administrator/user already typed. The API key is never
   *  echoed back. */
  readonly draft?: Record<string, unknown>
  /** Back link target. */
  readonly backHref: string
  /** Back link label. */
  readonly backLabel: string
}

/** @param value - a provider API key reference. @returns whether it is set. */
function hasKey(provider: ProviderSummary): boolean {
  return provider.keyConfigured === true
}

/**
 * @param providers - the configured providers.
 * @param defaultModel - the current default selection.
 * @param action - the form target.
 * @returns one table row per provider, with its default and delete forms.
 */
function providerRows(providers: readonly ProviderSummary[], defaultModel: DefaultModelSelection | undefined, action: string): string {
  if (providers.length === 0) return '<tr><td colspan="6" class="muted">还没有配置任何模型提供方。</td></tr>'
  return providers.map((provider) => {
    const selectedModel = defaultModel !== undefined && defaultModel.provider === provider.id
      ? defaultModel.model
      : undefined
    const defaultBadge = selectedModel !== undefined ? '<span class="tag approved">当前默认</span>' : '—'
    const models = provider.models.length === 0
      ? '<span class="muted">目录默认</span>'
      : provider.models.map(model => `<code>${escapeHtml(model)}</code>`).join(' ')
    const defaultForm = provider.models.length === 0
      ? ''
      : `<form method="post" action="${escapeHtml(action)}" class="inline">`
        + '<input type="hidden" name="action" value="default" />'
        + `<input type="hidden" name="providerId" value="${escapeHtml(provider.id)}" />`
        + `<select name="model">${provider.models.map(model => `<option value="${escapeHtml(model)}"${selectedModel === model ? ' selected' : ''}>${escapeHtml(model)}</option>`).join('')}</select>`
        + '<button type="submit">设为默认</button></form>'
    const deleteForm = `<form method="post" action="${escapeHtml(action)}" class="inline" onsubmit="return confirm('确定删除该模型提供方？已保存的 API 密钥也会被清除。')">`
      + '<input type="hidden" name="action" value="delete" />'
      + `<input type="hidden" name="providerId" value="${escapeHtml(provider.id)}" />`
      + '<button type="submit" class="del">删除</button></form>'
    return '<tr>'
      + `<td class="u">${escapeHtml(provider.id)}</td>`
      + `<td><div class="muted">${escapeHtml(provider.api)}</div><div class="muted">${escapeHtml(provider.baseURL)}</div></td>`
      + `<td>${models}</td>`
      + `<td>${provider.apiKeyEnv === '' ? '<span class="muted">无</span>' : (hasKey(provider) ? `<span class="tag approved">已保存</span><div class="muted">${escapeHtml(provider.apiKeyEnv)}</div>` : `<span class="tag deny">未保存</span><div class="muted">${escapeHtml(provider.apiKeyEnv)}</div>`)}</td>`
      + `<td>${defaultBadge}</td>`
      + `<td><div class="ops">${defaultForm}${deleteForm}</div></td>`
      + '</tr>'
  }).join('')
}

/**
 * @param action - the form target.
 * @returns the add-provider form (preset and custom fields in one form).
 */
function addProviderForm(action: string, draft: Record<string, unknown> | undefined): string {
  const presets = listPresets()
  const presetOptions = presets
    .map(preset => `<option value="${escapeHtml(preset.id)}"${(draft?.['presetId'] ?? '') === preset.id ? ' selected' : ''}>${escapeHtml(preset.name)}（${escapeHtml(preset.id)}）</option>`)
    .join('')
  const apiOptions = KNOWN_APIS.map(api => `<option value="${escapeHtml(api)}"${(draft?.['api'] ?? '') === api ? ' selected' : ''}>${escapeHtml(api)}</option>`).join('')
  const draftKind = draft?.['kind'] === 'custom' ? 'custom' : 'preset'
  const draftSetDefault = draft?.['setDefault'] === true || draft?.['setDefault'] === 'true' || draft?.['setDefault'] === 'on'
  const rawModels = draft?.['models']
  const modelsText = Array.isArray(rawModels) ? rawModels.join('\n') : String(rawModels ?? '')
  const field = (key: string): string => escapeHtml(String(draft?.[key] ?? ''))
  return `<form method="post" action="${escapeHtml(action)}" class="add" id="add-provider-form">
  <input type="hidden" name="action" value="add" />
  <h2>添加模型提供方</h2>
  <p class="sub">内置模型公司只需粘贴官方 API 密钥；其他服务使用「自定义」，填写协议、地址和模型 ID。填写后可点「自动获取模型列表」直接拉取模型。</p>
  <div class="radios">
    <label><input type="radio" name="kind" value="preset"${draftKind === 'preset' ? ' checked' : ''} /> 内置模型公司</label>
    <label><input type="radio" name="kind" value="custom"${draftKind === 'custom' ? ' checked' : ''} /> 自定义</label>
  </div>
  <div class="field"><label for="presetId">模型公司</label><select id="presetId" name="presetId">${presetOptions}</select></div>
  <div class="field"><label for="apiKey">API 密钥（内置模型公司必填；自定义可留空沿用已保存密钥；为安全起见失败后不回显）</label>
    <input id="apiKey" name="apiKey" type="password" autocomplete="new-password" placeholder="粘贴官网签发的原始密钥" /></div>
  <fieldset>
    <legend>自定义提供方（仅「自定义」时使用）</legend>
    <div class="field"><label for="providerId">提供方标识（2-32 位小写字母/数字/连字符）</label><input id="providerId" name="providerId" type="text" autocomplete="off" value="${field('providerId')}" /></div>
    <div class="field"><label for="displayName">显示名（可选）</label><input id="displayName" name="displayName" type="text" autocomplete="off" value="${field('displayName')}" /></div>
    <div class="field"><label for="api">协议</label><select id="api" name="api">${apiOptions}</select></div>
    <div class="field"><label for="baseURL">API 地址（http(s)://）</label><input id="baseURL" name="baseURL" type="text" autocomplete="off" placeholder="https://…/v1" value="${field('baseURL')}" /></div>
    <div class="field"><label for="models">模型 ID（可手填多个，或点「自动获取模型列表」从提供方拉取）</label>
      <textarea id="models" name="models" rows="3">${escapeHtml(modelsText)}</textarea>
      <button type="button" id="discover-models">自动获取模型列表</button></div>
  </fieldset>
  <div class="field"><label><input type="checkbox" name="setDefault" value="true"${draftSetDefault ? ' checked' : ''} /> 同时设为默认模型</label>
    <input name="defaultModel" id="defaultModel" type="text" autocomplete="off" placeholder="默认模型 ID（勾选时必填）" value="${field('defaultModel')}" /></div>
  <button class="primary" type="submit">保存</button>
</form>
<script>
(function () {
  const button = document.getElementById('discover-models')
  if (!button) return
  button.addEventListener('click', async function () {
    const form = document.getElementById('add-provider-form')
    if (!form) return
    const fd = new FormData(form)
    const body = {
      action: 'discover',
      kind: fd.get('kind') === 'custom' ? 'custom' : 'preset',
      presetId: String(fd.get('presetId') || ''),
      providerId: String(fd.get('providerId') || ''),
      api: String(fd.get('api') || ''),
      baseURL: String(fd.get('baseURL') || ''),
      apiKey: String(fd.get('apiKey') || ''),
    }
    const original = button.textContent
    button.disabled = true
    button.textContent = '获取中…'
    try {
      const response = await fetch(form.getAttribute('action'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      const data = await response.json().catch(() => ({}))
      if (!response.ok || !data || data.ok === false) {
        throw new Error((data && data.error) || ('HTTP ' + String(response.status)))
      }
      const models = Array.isArray(data.models) ? data.models.map((m) => (m && m.id ? m.id : m)) : []
      if (models.length === 0) throw new Error('该提供方未返回任何模型')
      document.getElementById('models').value = models.join('\\n')
      const dm = document.getElementById('defaultModel')
      if (dm && dm.value === '') dm.value = models[0]
      alert('已获取 ' + String(models.length) + ' 个模型，已填入「模型 ID」')
    } catch (error) {
      alert('获取模型列表失败：' + (error instanceof Error ? error.message : String(error)))
    } finally {
      button.disabled = false
      button.textContent = original
    }
  })
})()
</script>`
}

/**
 * Render the model-management page shared by「我的模型」and the administrator's
 * per-user model page.
 * @param options - the heading, target action, provider directory, and results.
 * @returns the page HTML.
 */
export function modelsPage(options: ModelsPageOptions): string {
  const { heading, lead, action, providers, defaultModel, notice = '', error = '', readError = '', draft, backHref, backLabel } = options
  const banners = [
    notice === '' ? '' : `<div class="banner ok" role="status">${escapeHtml(notice)}</div>`,
    error === '' ? '' : `<div class="banner err" role="alert">${escapeHtml(error)}</div>`,
    readError === '' ? '' : `<div class="banner warn" role="alert">${escapeHtml(readError)}</div>`,
  ].join('')
  const defaultText = defaultModel === undefined ? '未设置' : `${defaultModel.provider} / ${defaultModel.model}`
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex" />
<title>${escapeHtml(heading)} · STP Harness</title>
<style>
  :root{color-scheme:dark}
  *{box-sizing:border-box}
  html,body{margin:0}
  body{background:#0b0e14;color:#e8ebf2;padding:16px;
    font:14px/1.55 ui-sans-serif,system-ui,-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
  h1{margin:0 0 4px;font-size:16px;font-weight:650}
  h2{margin:0 0 4px;font-size:14px;font-weight:650}
  .lead{margin:0 0 12px;color:#8b94a7;font-size:12.5px}
  .back{margin:0 0 12px;font-size:12.5px}
  .back a{color:#aab8ff;text-decoration:none}
  .banner{border-radius:9px;padding:8px 11px;font-size:12.5px;margin:0 0 12px}
  .banner.ok{background:rgba(62,207,142,.10);border:1px solid rgba(62,207,142,.35);color:#3ecf8e}
  .banner.err{background:#2a1518;border:1px solid #5c2b30;color:#ff9d94}
  .banner.warn{background:#2a2213;border:1px solid #57431d;color:#ffd97a}
  .sum{margin:0 0 12px;color:#8b94a7;font-size:12.5px}
  .table-wrap{overflow-x:auto;border:1px solid #232936;border-radius:12px;margin-bottom:16px}
  table{border-collapse:collapse;width:100%;min-width:720px}
  th,td{padding:9px 12px;text-align:left;border-bottom:1px solid #1b2230;vertical-align:middle;white-space:nowrap}
  th{background:#0d1017;color:#8b94a7;font-size:11.5px;font-weight:600;letter-spacing:.4px}
  tr:last-child td{border-bottom:0}
  td.u{font-weight:600}
  code{background:#141a26;border:1px solid #232936;border-radius:5px;padding:1px 5px;font-size:11.5px}
  .tag{display:inline-block;padding:1px 8px;border-radius:999px;font-size:11.5px;border:1px solid}
  .tag.approved{color:#3ecf8e;border-color:rgba(62,207,142,.4);background:rgba(62,207,142,.08)}
  .tag.deny{color:#8b94a7;border-color:#303949;background:#141a26}
  .ops{display:flex;gap:6px;flex-wrap:wrap;align-items:center}
  .ops form,form.inline{display:inline-flex;gap:4px;margin:0;align-items:center}
  button{font:inherit;font-size:12px;padding:3px 9px;border-radius:7px;border:1px solid #303949;
    background:#1a2030;color:#c3cdf8;cursor:pointer}
  button:hover{background:#222a3d}
  button.del{color:#ff9d94;border-color:rgba(255,157,148,.45)}
  button.primary{width:100%;height:40px;margin-top:6px;border:0;border-radius:10px;color:#fff;
    background:linear-gradient(135deg,#5b7cfa,#4463ef);font-size:14px;font-weight:650}
  select,input[type=text],input[type=password],textarea{width:100%;background:#0d1017;color:#e8ebf2;
    border:1px solid #303949;border-radius:8px;padding:7px 9px;font:inherit;font-size:13px}
  table select{width:auto;min-width:140px}
  textarea{resize:vertical}
  .field{margin-bottom:10px}
  .field label{display:block;color:#8b94a7;font-size:12px;margin-bottom:4px}
  .field label input[type=checkbox]{width:auto;margin-right:6px}
  .radios{display:flex;gap:16px;margin-bottom:10px;font-size:13px;color:#c3cdf8}
  .radios input{width:auto;margin-right:4px}
  fieldset{border:1px solid #232936;border-radius:10px;padding:10px 12px;margin:0 0 10px}
  legend{color:#8b94a7;font-size:12px;padding:0 6px}
  .add{border:1px solid #232936;border-radius:12px;padding:14px;max-width:680px}
  .sub{margin:0 0 10px;color:#5b6478;font-size:12px}
  .muted{color:#5b6478;font-size:12px}
  @media (max-width:520px){body{padding:12px}th,td{padding:8px 9px}}
</style></head>
<body><main>
  <h1>${escapeHtml(heading)}</h1>
  <p class="lead">${escapeHtml(lead)}</p>
  <p class="back"><a href="${escapeHtml(backHref)}">← ${escapeHtml(backLabel)}</a></p>
  ${banners}
  <p class="sum">已配置 ${String(providers.length)} 个提供方；当前默认：<b>${escapeHtml(defaultText)}</b></p>
  <div class="table-wrap"><table>
    <thead><tr><th>提供方</th><th>协议 / 地址</th><th>模型</th><th>API 密钥</th><th>默认</th><th>操作</th></tr></thead>
    <tbody>${providerRows(providers, defaultModel, action)}</tbody>
  </table></div>
  ${addProviderForm(action, draft)}
</main></body></html>
`
}

/** The state of the「管理员已关闭」page a denied user sees. */
export interface ModelsClosedPageOptions {
  /** The instance port, or 0 when unknown. */
  readonly port: number
  /** Back link target. */
  readonly backHref: string
  /** Back link label. */
  readonly backLabel: string
}

/**
 * Render the page a regular user sees when the administrator has not allowed
 * self-service model configuration.
 * @param options - the port and back link.
 * @returns the page HTML.
 */
export function modelsClosedPage(options: ModelsClosedPageOptions): string {
  const port = options.port > 0 ? `端口 ${String(options.port)}` : '端口未知'
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex" /><title>模型设置已关闭 · STP Harness</title>
<style>
  :root{color-scheme:dark}html,body{margin:0}
  body{min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0b0e14;color:#e8ebf2;padding:24px;
    font:14px/1.6 ui-sans-serif,system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif}
  .c{width:min(460px,100%);background:#11141c;border:1px solid #232936;border-radius:14px;padding:20px}
  h1{margin:0 0 10px;font-size:16px}
  .warn{background:#2a2213;border:1px solid #57431d;color:#ffd97a;border-radius:9px;padding:10px 12px;font-size:13px}
  .muted{color:#8b94a7;font-size:12.5px;margin-top:10px}
  a{color:#aab8ff;text-decoration:none}
</style></head>
<body><main class="c">
  <h1>模型设置已关闭</h1>
  <div class="warn">管理员尚未允许你自行设置模型：当前环境（${escapeHtml(port)}）不能添加或更改模型提供方与 API 密钥。</div>
  <p class="muted">请联系管理员在「用户管理」中开启「允许自行设置模型」，或让管理员直接为你配置。</p>
  <p class="muted"><a href="${escapeHtml(options.backHref)}">← ${escapeHtml(options.backLabel)}</a></p>
</main></body></html>
`
}

/** The instance account centre state. */
export interface InstanceAccountPageOptions {
  /** The instance port, or 0 when unknown. */
  readonly port: number
  /** Whether the administrator allows self-service model configuration. */
  readonly allowSelfService: boolean
  /** The「我的模型」link target. */
  readonly modelsHref: string
  /** The logout link target. */
  readonly logoutHref: string
}

/**
 * Render a regular user's instance account centre: the environment, the
 * self-service model state, and the entry points.
 * @param options - the port, policy state, and links.
 * @returns the page HTML.
 */
export function instanceAccountPage(options: InstanceAccountPageOptions): string {
  const allow = options.allowSelfService
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex" /><title>账户 · STP Harness</title>
<style>
  :root{color-scheme:dark}html,body{margin:0}
  body{min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0b0e14;color:#e8ebf2;padding:24px;
    font:14px/1.6 ui-sans-serif,system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif}
  .c{width:min(460px,100%);background:#11141c;border:1px solid #232936;border-radius:14px;padding:22px}
  h1{margin:0 0 14px;font-size:17px}
  .row{display:flex;gap:10px;margin:9px 0;font-size:13.5px}
  .row b{min-width:96px;color:#8b94a7;font-weight:500}
  .tag{display:inline-block;padding:1px 8px;border-radius:999px;font-size:11.5px;border:1px solid}
  .tag.approved{color:#3ecf8e;border-color:rgba(62,207,142,.4);background:rgba(62,207,142,.08)}
  .tag.deny{color:#ffd97a;border-color:rgba(255,217,122,.4);background:rgba(255,217,122,.08)}
  .muted{color:#8b94a7;font-size:12.5px}
  a.btn{display:inline-block;margin-top:10px;margin-right:8px;padding:7px 13px;border-radius:9px;background:#4463ef;color:#fff;text-decoration:none;font-size:13px}
  a.alt{background:#1a2030;color:#aab8ff}
</style></head>
<body><main class="c">
  <h1>账户中心</h1>
  <div class="row"><b>当前环境</b><span>独立实例${options.port > 0 ? `（端口 ${String(options.port)}）` : ''}</span></div>
  <div class="row"><b>自行设置模型</b><span class="tag ${allow ? 'approved' : 'deny'}">${allow ? '已允许' : '已禁止'}</span></div>
  ${allow ? '<p class="muted">你可以自行添加或更改模型提供方与 API 密钥。</p>' : '<p class="muted">如需修改模型，请联系管理员在「用户管理」中开启，或让管理员代为配置。</p>'}
  ${allow ? `<a class="btn" href="${escapeHtml(options.modelsHref)}">我的模型</a>` : ''}
  <a class="btn alt" href="${escapeHtml(options.logoutHref)}">退出登录</a>
</main></body></html>
`
}
