/**
 * dsh-login — the hub login gate for the Web GUI.
 *
 * The plugin wraps the HTTP server the Web bundle already serves: every request
 * and socket upgrade passes the admission decision before reaching the app, and
 * the gate serves its own register/login surface under `/dsh-login`.
 *
 * Admission (per request):
 *   1. the peer must be a real socket address; forwarding-proxy headers are
 *      refused, so no spoofed client can claim to be someone else;
 *   2. a non-loopback peer must be IPv4 inside the configured CIDR allowlist;
 *   3. `/dsh-login/*` is the auth surface and always reaches the gate's routes;
 *   4. a valid gate session cookie passes everything else through;
 *   5. otherwise GET/HEAD is redirected to the login page and every other
 *      request (including `/api` and upgrades) gets a 401.
 *
 * After a verified login the response also mints the GUI's built-in
 * browser-session cookie (the same signed format the client connection uses and
 * the same signing secret from the credentials service), so an account is
 * enough to use the app — no launch-token URL needed.
 *
 * **Deployment on first run.** A missing `$DSH_HOME/dsh-login.json` is not an
 * error: the gate writes a default config whose account store is the built-in
 * SQLite file in the Harness home, creates it, and sends the first visitor to
 * the register page with a prompt to create the administrator account. The
 * first account registered there becomes the administrator: its name is
 * written to `adminUsers`, so every later sign-in takes the hub path instead
 * of a per-user instance. A store that already holds accounts but no
 * configured administrator adopts its earliest approved account at startup,
 * which restores a deployment that registered before the name was recorded.
 *
 * **Fallback.** When the administrator login cannot work — the account store
 * is unreachable, or no administrator account exists yet and nobody may create
 * one — the gate gives up and serves the app without itself, so a deployment is
 * never locked out by its own gate. `disableFallback: true` in the config turns
 * that off and keeps asking for a login.
 *
 * The config also carries the account store connection (`db`), the network
 * policy, the administrator names, and the per-user instance settings, which
 * hand a regular user off to a dedicated `dsh web` process.
 *
 * @module @deepseek-ai/dsh-login
 */
import { createHash } from 'node:crypto'
import type { IncomingMessage, RequestListener, Server, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-credentials'
import type {} from '@deepseek-ai/dsh-host-webserver'
import {
  COOKIE_NAME,
  LoginLimiter,
  SessionStore,
  clearCookieHeader,
  cookieHeader,
  hashPassword,
  originMatchesHost,
  parseCookies,
  requestHasProxyHeaders,
  verifyPassword,
} from './auth.ts'
import { type Cidr, ipv4InCidrs, isLoopbackPeer, normalizePeerIp, parseCidrList } from './cidr.ts'
import type { AccountRow, AccountStore } from './store.ts'
import {
  type ConfigLoad,
  type HubConfig,
  type InstanceConfig,
  isUsername,
  loadLoginConfig,
  recordAdministrator,
  USERNAME_PATTERN,
} from './config.ts'
import { deriveHubBase, InstanceManager, lanIp } from './instances.ts'
import {
  decodeInnerPayload,
  readInnerSecret,
  innerCookieHeader,
  innerCookieName,
  mintHandoffToken,
  mintInnerCookie,
  requestAuthority,
  verifyInnerCookie,
} from './inner.ts'
import { loginPage, modelsClosedPage, modelsPage, instanceAccountPage, usersPage } from './page.js'
import {
  applyMyModelDelete,
  applyMyModels,
  clearDefaultOps,
  isProviderId,
  setDefaultOps,
  summarizeModelConfig,
  validateMyModels,
  type DescribedModels,
  type ModelRpc,
  type ProviderSummary,
} from './model-config.ts'
import { policyFromColumn, readModelPolicy, writeModelPolicy } from './model-policy.ts'
import { resolveAdminState, selectStore } from './bootstrap.ts'

/**
 * The gate serves the app's own HTTP server, so it reads the webserver through
 * `ctx.get` as well as the declared injection; the declaration in `apply` is
 * what makes Cordis wait for the service.
 */
export const name = '@deepseek-ai/dsh-login'

/** The login gate wraps the served HTTP surface and mints GUI cookies. */
export const inject = ['webServer', 'credentials']

/** This row's Cordis configuration. */
export interface Config {
  /**
   * `true` disables the fallback that serves the app without the gate when the
   * administrator login cannot work. The deployment's `dsh-login.json` may also
   * set `disableFallback`.
   */
  disableFallback?: boolean
}

const AUTH_PREFIX = '/dsh-login/'
const LOGIN_PATH = '/dsh-login/login'
const REGISTER_PATH = '/dsh-login/register'
const LOGOUT_PATH = '/dsh-login/logout'
// Page served on logout: close the calling window when the browser permits it,
// otherwise fall back to the login page so the user can sign in again.
const LOGOUT_CLOSING_HTML =
  '<!doctype html><html><head><meta charset="utf-8"><title>已退出登录</title>' +
  '<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;'
  'background:#0b0e14;color:#9aa4b8;font:14px system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif}' +
  '.w{text-align:center}button{margin-top:16px;padding:8px 18px;border:none;border-radius:8px;'
  'background:#5b8cff;color:#fff;font:inherit;cursor:pointer}</style></head>' +
  '<body><div class="w"><div>已退出登录</div>' +
  '<button id="again" type="button">重新登录</button>' +
  '<script>(function(){try{window.close();}catch(e){}' +
  'setTimeout(function(){var b=document.getElementById("again");if(b)b.style.display=window.closed?"none":"inline-block";},350);' +
  'document.getElementById("again").onclick=function(){window.location.replace(' + JSON.stringify('/dsh-login/login') + ');};' +
  '})();</script></div></body></html>'
const STATE_PATH = '/dsh-login/state'
const HEALTH_PATH = '/dsh-login/health'
const ACCOUNT_PATH = '/dsh-login/account'
const USERS_PATH = '/dsh-login/users'
const USER_MODELS_PATH = '/dsh-login/users/models'
const MODELS_PATH = '/dsh-login/models'
const ENTER_PATH = '/dsh-login/enter'
const BODY_LIMIT = 64 * 1024
const INNER_MAX_AGE_DAYS = 30
const INNER_MAX_AGE_MS = INNER_MAX_AGE_DAYS * 24 * 60 * 60 * 1000
const HUB_HANDOFF_TTL_SEC = 600

const ERRORS = {
  badOrigin: '请求来源不合法',
  badBody: '请求体不是合法的 JSON',
  invalidUsername: '用户名格式不正确：2-32 位，支持中英文、数字、下划线、点和短横线',
  invalidPassword: '密码长度需为 8-128 位',
  passwordMismatch: '两次输入的密码不一致',
  badCredentials: '用户名或密码错误',
  exists: '该用户名已被占用',
  tooMany: '尝试次数过多，请 15 分钟后再试',
  dbDown: '账号库暂不可用，请稍后重试',
  registerDisabled: '注册功能已关闭',
  pendingApproval: '账号已注册，正在等待管理员审批；审批通过后即可登录',
  rejectedApproval: '账号未通过管理员审批，请联系管理员',
  registeredPending: '注册成功！请等待管理员审批，审批通过后即可登录',
  adminPersistFailed: '账号已创建，但无法保存管理员配置；请检查 DSH_HOME 的写入权限后重试',
  firstRun: '首次启动：本机账号库已自动创建。请先注册管理员账号，该账号注册后立即生效。',
  fallback: '登录服务暂不可用，已暂时跳过登录直接进入应用；修复管理员账号后刷新页面即可恢复登录。',
  administratorOnly: '仅管理员可访问用户管理',
  selfAction: '不能对当前登录的管理员账号执行该操作',
  unknownAction: '未知操作',
  adminNoInstance: '管理员直接使用 hub，没有独立环境，不能配置个人模型',
  modelsDisabled: '管理员尚未允许你自行设置模型参数',
  modelsReadFailed: '读取当前模型配置失败',
  modelsTargetMissing: '该账号不存在',
  logoutRedirect: LOGIN_PATH,
}

/** The Harness home directory of this process. */
function dshHomeOf(): string {
  return process.env['DSH_HOME'] ?? `${process.env['HOME'] ?? ''}/.dsh`
}

/** @param value - any JSON value. @returns whether it is a plain object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Call one Typert Remote on an instance over HTTP with a browser-session
 * cookie. The response envelope is `{result: {ok, value} | {ok: false, error}}`.
 * @param authority - the instance's `host:port`.
 * @param cookie - the `name=value` browser-session cookie for that authority.
 * @param method - Typert Remote method, e.g. `settings/describe`.
 * @param args - the method's single plain-object argument.
 * @returns the Remote's value.
 * @throws when HTTP fails or the instance refuses the call.
 */
async function callInstanceApi(
  authority: string,
  cookie: string,
  method: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const response = await fetch(`http://${authority}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({
      type: 'client-request',
      rpcId: `dsh-login-${String(Date.now())}`,
      method,
      payload: { args },
    }),
    signal: AbortSignal.timeout(20_000),
  })
  if (!response.ok) throw new Error(`实例接口返回 HTTP ${String(response.status)}`)
  const envelope: unknown = await response.json()
  const result = isRecord(envelope) ? envelope['result'] : undefined
  if (!isRecord(result) || result['ok'] !== true) {
    const error = isRecord(result) && isRecord(result['error']) && typeof result['error']['message'] === 'string'
      ? result['error']['message']
      : '实例拒绝了该操作'
    throw new Error(error)
  }
  return result['value']
}

/**
 * Read an instance's model directory: `settings/describe` plus the stored
 * state of every named credential reference.
 * @param authority - the instance's `host:port`.
 * @param cookie - the browser-session cookie for that authority.
 * @returns the providers, their key state, and the current default selection.
 * @throws when either read fails.
 */
async function describeModels(authority: string, cookie: string): Promise<DescribedModels> {
  const summary = summarizeModelConfig(await callInstanceApi(authority, cookie, 'settings/describe', {}))
  const named = summary.providers.filter(provider => provider.apiKeyEnv !== '')
  if (named.length === 0) return summary
  const credentials = await callInstanceApi(
    authority,
    cookie,
    'credentials/describe',
    { refs: named.map(provider => provider.apiKeyEnv) },
  )
  if (!isRecord(credentials)) return summary
  const providers: ProviderSummary[] = summary.providers.map((provider) => {
    const info = credentials[provider.apiKeyEnv]
    return isRecord(info) && typeof info['configured'] === 'boolean'
      ? { ...provider, keyConfigured: info['configured'] }
      : provider
  })
  return { ...summary, providers }
}

/** @param req - the request. @returns its pathname, or `/` when unparsable. */
function pathnameOf(req: IncomingMessage): string {
  try {
    return new URL(req.url ?? '/', 'http://x').pathname
  } catch {
    // A malformed request target is answered as the root path.
    return '/'
  }
}

/** @param res - the response. @param reason - diagnostic body. @param status - HTTP status. */
function deny(res: ServerResponse, reason: string, status = 403): void {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
  res.end(`forbidden: ${reason}\n`)
}

/** Send one JSON response. */
function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(`${JSON.stringify(body)}\n`)
}

/** Send one HTML response. */
function html(res: ServerResponse, status: number, body: string, extraHeaders: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...extraHeaders })
  res.end(body)
}

/** Read a request body up to `limit` bytes. */
function readBody(req: IncomingMessage, limit = BODY_LIMIT): Promise<string> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > limit) {
        rejectBody(new Error('body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => { resolveBody(Buffer.concat(chunks).toString('utf8')) })
    req.on('error', rejectBody)
  })
}

/** @param text - a form-encoded body. @returns its fields. */
function parseForm(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const part of text.split('&')) {
    if (part === '') continue
    const idx = part.indexOf('=')
    try {
      const key = decodeURIComponent((idx < 0 ? part : part.slice(0, idx)).replaceAll('+', ' '))
      out[key] = decodeURIComponent((idx < 0 ? '' : part.slice(idx + 1)).replaceAll('+', ' '))
    } catch {
      // A malformed percent sequence drops that field only.
    }
  }
  return out
}

/** Decode a POST body as JSON first, then form-urlencoded (the no-JS fallback). */
async function decodeBody(req: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  const raw = await readBody(req)
  const type = String(req.headers['content-type'] ?? '')
  if (type.includes('application/json')) {
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return undefined
    }
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined
  }
  return parseForm(raw)
}

/** @param value - a submitted username. @returns the trimmed name, or `undefined` when it breaks the rules. */
function cleanUsername(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  if (!isUsername(text)) return undefined
  if (/[\x00-\x1f\x7f]/u.test(text) || !USERNAME_PATTERN.test(text)) return undefined
  return text
}

/** @param value - a submitted password. @returns it, or `undefined` when outside 8-128 characters. */
function cleanPassword(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  return value.length < 8 || value.length > 128 ? undefined : value
}

/**
 * Validate a `next` redirect target: a same-origin absolute path, or — when
 * `allowAbsolute` accepts the URL — an absolute http(s) URL (a per-user
 * instance bounces unauthenticated users here with its own URL as `next`).
 * @param value - the submitted target.
 * @param fallback - the target used when the value is rejected.
 * @param allowAbsolute - absolute-URL predicate.
 * @returns a safe target.
 */
function safeNext(value: unknown, fallback = '/', allowAbsolute?: (url: URL) => boolean): string {
  if (typeof value !== 'string') return fallback
  const text = value.trim()
  if (text.length < 1 || text.length > 1024) return fallback
  if (/[\r\n\u0000]/u.test(text)) return fallback
  if (text.startsWith('/')) return text.startsWith('//') ? fallback : text
  if (allowAbsolute !== undefined) {
    try {
      const url = new URL(text)
      if ((url.protocol === 'http:' || url.protocol === 'https:') && allowAbsolute(url)) return url.toString()
    } catch {
      // Not a URL: the fallback below answers instead.
    }
  }
  return fallback
}

/**
 * The authority a handoff names: the address the instance binds, and its port.
 * @param host - the address the hub and its instances share.
 * @param port - the instance's port.
 * @returns `host:port`.
 */
export function instanceAuthority(host: string, port: number): string {
  return `${host}:${String(port)}`
}

/**
 * The page a handoff lands on.
 * @param authority - the instance's authority, from {@link instanceAuthority}.
 * @param next - the caller's return path, absolute or relative.
 * @returns the instance URL, or the caller's own absolute URL without its stale handoff token.
 */
export function handoffTarget(authority: string, next: string): string {
  if (!next.startsWith('http://') && !next.startsWith('https://')) return `http://${authority}${next === '' ? '/' : next}`
  try {
    const url = new URL(next)
    url.searchParams.delete('handoff')
    return url.toString()
  } catch {
    // An unparsable absolute target is kept as the caller wrote it.
    return next
  }
}

/** @param portBase - the instance port base. @returns the absolute-URL predicate for instance ports of this host. */
function absoluteNextAllowed(portBase: number, bindHost: string): (url: URL) => boolean {
  const hosts = new Set(['127.0.0.1', bindHost])
  const lan = lanIp()
  if (lan !== undefined) hosts.add(lan)
  return (url) => {
    if (!hosts.has(url.hostname)) return false
    const port = url.port === '' ? (url.protocol === 'https:' ? 443 : 80) : Number(url.port)
    return Number.isInteger(port) && port >= portBase && port <= portBase + 100_000
  }
}

/** @param req - the request. @returns the login page URL carrying this request as `next`. */
function loginRedirect(req: IncomingMessage): string {
  try {
    const url = new URL(req.url ?? '/', 'http://x')
    const next = `${url.pathname}${url.search}`
    if (!next.startsWith('/') || next.startsWith('//') || /[\r\n\u0000]/u.test(next) || next.length > 512) return LOGIN_PATH
    return `${LOGIN_PATH}?next=${encodeURIComponent(next)}`
  } catch {
    // The bare login page is always a safe target.
    return LOGIN_PATH
  }
}

/**
 * The hub's continue route for a signed-in regular user: it ensures that
 * user's instance and mints a fresh handoff, then redirects there. A bare
 * instance URL is not enough — the instance gate accepts only a handoff or an
 * inner cookie, so redirecting without one loops between the two gates.
 * @param req - the request that the user tried to reach.
 * @returns the enter URL carrying this request as `next`.
 */
export function enterRedirect(req: IncomingMessage): string {
  try {
    const url = new URL(req.url ?? '/', 'http://x')
    const next = `${url.pathname}${url.search}`
    if (!next.startsWith('/') || next.startsWith('//') || /[\r\n\u0000]/u.test(next) || next.length > 512) return ENTER_PATH
    return `${ENTER_PATH}?next=${encodeURIComponent(next)}`
  } catch {
    // The bare enter route always resolves to the instance root.
    return ENTER_PATH
  }
}

/** One admission verdict. */
interface Verdict {
  readonly ok: boolean
  readonly reason: string
  readonly status?: number
  readonly redirect?: string
}

/**
 * Admission decision for one request.
 * @param options - the request, config, allowlist, and session lookup.
 * @returns the verdict.
 */
function admit({ req, cfg, cidrs, sessionOk }: {
  req: IncomingMessage
  cfg: HubConfig
  cidrs: readonly Cidr[]
  sessionOk: boolean
}): Verdict {
  const peer = normalizePeerIp(req.socket?.remoteAddress)
  if (peer === undefined) return { ok: false, reason: 'no-peer', status: 403 }
  if (cfg.rejectProxyHeaders) {
    const bad = requestHasProxyHeaders(req.headers)
    if (bad.length > 0) return { ok: false, reason: `proxy-headers ${bad.join(',')}`, status: 403 }
  }
  const loopback = isLoopbackPeer(peer)
  if (!loopback && (peer.kind !== 'v4' || !ipv4InCidrs(peer.text, cidrs))) {
    return { ok: false, reason: `cidr ${peer.text}`, status: 403 }
  }
  const path = pathnameOf(req)
  if (path.startsWith(AUTH_PREFIX)) return { ok: true, reason: 'auth-path' }
  if (sessionOk) return { ok: true, reason: 'session' }
  if (req.method === 'GET' || req.method === 'HEAD') {
    return { ok: false, reason: 'auth', status: 401, redirect: loginRedirect(req) }
  }
  return { ok: false, reason: 'auth', status: 401 }
}

/**
 * Answer one denied request: a redirect for a page read, a JSON error for
 * `/api`, and the plain reason otherwise.
 * @param req - the request.
 * @param res - the response.
 * @param verdict - the denial.
 */
function respondDenial(req: IncomingMessage, res: ServerResponse, verdict: Verdict): void {
  const path = pathnameOf(req)
  if (verdict.redirect !== undefined && (req.method === 'GET' || req.method === 'HEAD') && !path.startsWith('/api/')) {
    res.writeHead(302, { location: verdict.redirect, 'cache-control': 'no-store' })
    res.end()
    return
  }
  if (path.startsWith('/api/')) json(res, verdict.status ?? 401, { error: 'unauthorized' })
  else deny(res, verdict.reason, verdict.status ?? 403)
}

/** @param listener - one entry of the server's listener table. */
function isRequestListener(listener: unknown): listener is RequestListener {
  return typeof listener === 'function'
}

/** @param listener - one entry of the server's listener table. */
function isUpgradeListener(listener: unknown): listener is UpgradeListener {
  return typeof listener === 'function'
}

/** The listener shape node hands an HTTP server's `upgrade` event. */
type UpgradeListener = (req: IncomingMessage, socket: Duplex, head: Buffer) => void

/**
 * Wrap the raw HTTP server so every request and upgrade is admitted first.
 * @param server - the served HTTP server.
 * @param decide - the admission function.
 * @param bridgeCookie - returns a Set-Cookie value to attach when the request passed on the gate session.
 * @returns the disposer that restores the original listeners.
 */
function installServerGate(
  server: Server,
  decide: (req: IncomingMessage) => Verdict,
  bridgeCookie: (req: IncomingMessage) => string | undefined,
  beforeDispatch?: (req: IncomingMessage, res: ServerResponse) => boolean,
): () => void {
  // The server's listener table is untyped at the call site: narrow once, here,
  // where the gate re-emits the same `request` event into the same signatures.
  const current = server.listeners('request').filter(isRequestListener)
  server.removeAllListeners('request')
  server.on('request', (req, res) => {
    const verdict = decide(req)
    if (verdict.ok && beforeDispatch?.(req, res) === true) return
    if (!verdict.ok) {
      const path = pathnameOf(req)
      if (verdict.redirect !== undefined && (req.method === 'GET' || req.method === 'HEAD') && !path.startsWith('/api/')) {
        res.writeHead(302, { location: verdict.redirect, 'cache-control': 'no-store' })
        res.end()
        return
      }
      respondDenial(req, res, verdict)
      return
    }
    // Self-healing bridge: a request that passes on the gate session but lacks
    // a working GUI browser-session cookie for this authority receives one, so
    // the built-in gate passes from the next hop without a second login.
    const injected = verdict.reason === 'session' ? bridgeCookie(req) : undefined
    if (injected !== undefined) {
      // The GUI's cookie rides out with whichever response status the app
      // writes: set the header before the app starts writing, and keep
      // appending when the app replaces the header itself.
      const setHeader = res.setHeader.bind(res)
      res.setHeader = (name: string, value: number | string | readonly string[]): ServerResponse => {
        const appended = name.toLowerCase() === 'set-cookie'
          ? [...Array.isArray(value) ? value : [String(value)], injected]
          : value
        return setHeader(name, appended)
      }
    }
    for (const listener of current) listener.call(server, req, res)
  })
  const upgrades = server.listeners('upgrade').filter(isUpgradeListener)
  server.removeAllListeners('upgrade')
  server.on('upgrade', (req, socket, head) => {
    const verdict = decide(req)
    if (!verdict.ok) {
      socket.write(`HTTP/1.1 ${String(verdict.status ?? 401)} Unauthorized\r\nConnection: close\r\n\r\n`)
      socket.destroy()
      return
    }
    for (const listener of upgrades) listener.call(server, req, socket, head)
  })
  return () => {
    server.removeAllListeners('request')
    for (const listener of current) server.on('request', listener)
    server.removeAllListeners('upgrade')
    for (const listener of upgrades) server.on('upgrade', listener)
  }
}

/**
 * Mount the hub gate.
 * @param ctx - plugin context carrying the webserver and credentials services.
 * @param rowConfig - this row's config.
 */
async function mountGate(ctx: Context, rowConfig: Config = {}): Promise<void> {
  const home = dshHomeOf()
  const loaded: ConfigLoad = loadLoginConfig(home)
  if (loaded.kind === 'created') {
    console.warn(`dsh-login: created the default deployment config ${loaded.path}; the login gate deployed its own local account store`)
  }
  if (loaded.config.mode === 'instance') {
    mountInstanceGate(ctx, loaded.config)
    return
  }
  const cfg: HubConfig = rowConfig.disableFallback === true && loaded.config.disableFallback !== true
    ? { ...loaded.config, disableFallback: true }
    : loaded.config
  const fallbackAllowed = cfg.disableFallback !== true
  const cidrs = parseCidrList(cfg.allowCidrs)
  const store: AccountStore = selectStore(cfg)
  const sessions = new SessionStore(cfg.sessionTtlSec, `${home}/dsh-login-sessions.json`)
  const limiter = new LoginLimiter()
  let innerSecret: Buffer | undefined
  let gateInstalled: (() => void) | undefined
  let fallbackActive = false

  const adminUsers = new Set(cfg.adminUsers)
  const isAdmin = (username: string): boolean => adminUsers.has(username)
  const knownPorts = new Map<string, number>()
  let managerInstance: InstanceManager | undefined

  /**
   * Record a name as this deployment's administrator.
   *
   * Administrator identity is deployment configuration, not an account
   * status: every login and the login page read `adminUsers`, including after
   * a restart. Without this write the documented bootstrap — the first
   * registration of an empty store becomes the administrator — would be
   * forgotten as soon as that registration finished, and the account would be
   * handed to a per-user instance on its next sign-in.
   * @param username - the account that must be recognized as an administrator.
   * @throws when the deployment config cannot be written.
   */
  const persistAdministrator = (username: string): void => {
    if (adminUsers.has(username)) return
    recordAdministrator(home, username)
    adminUsers.add(username)
  }

  /**
   * Give a deployment that predates a configured administrator its documented
   * first account back.
   *
   * A store that already holds accounts but no configured administrator name
   * never recorded which account won the bootstrap, so every login is treated
   * as an ordinary user and nothing can reach the hub. The earliest approved
   * account is the account the bootstrap rule named.
   * @returns whether this run adopted an administrator.
   * @throws when the deployment config cannot be written.
   */
  const adoptFirstApprovedAccount = async (): Promise<boolean> => {
    if (adminUsers.size > 0) return false
    const state = await resolveAdminState(store, isAdmin)
    // An empty store is not legacy: the first registration claims the role.
    if (state.kind !== 'admin-missing' || state.registrable) return false
    const accounts = await store.listUsers()
    const first = accounts
      .filter(account => account.status === 'approved')
      .sort((left, right) => (left.created_at ?? '').localeCompare(right.created_at ?? '')
        || left.username.localeCompare(right.username))[0]
    if (first === undefined) return false
    persistAdministrator(first.username)
    ctx.logger.warn(`dsh-login: no administrator was configured; ${JSON.stringify(first.username)} `
      + '(the first approved account of this store) is now the administrator')
    return true
  }

  /**
   * The one startup read every request that can establish administrator
   * identity waits on. A login or registration that arrives before adoption
   * finishes must not treat the store as having no administrator.
   */
  const bootstrapAdoption: Promise<void> = adoptFirstApprovedAccount()
    .then(() => undefined)
    .catch((error: unknown) => {
      ctx.logger.error('dsh-login: could not adopt the first approved account as administrator: '
        + (error instanceof Error ? error.message : String(error)))
    })

  /**
   * The address this hub serves on. Every per-user instance binds it too, so a
   * redirect names it instead of the browser's Host header: a loopback hub with
   * a LAN-addressed instance (or the reverse) would otherwise hand the browser
   * to a port nothing listens on.
   */
  const hubBindHost = (): string => ctx.webServer.bindHost()

  /** The GUI signing secret, or `undefined` when the host has not written one. */
  const innerSecretOf = (): Buffer | undefined => innerSecret
  let innerSecretPromise: Promise<void> | undefined
  /**
   * The GUI signing secret, read once from the credentials store.
   *
   * The provider loads its managed records into an in-memory view before
   * activation, so the read is a cheap, already-settled operation; the
   * synchronous `apply()` cannot await it, so it fires the read and records the
   * promise, and every later request handler awaits the same promise before
   * minting a cookie or handoff token.
   */
  const ensureInnerSecret = (): Promise<void> => {
    if (innerSecret !== undefined) return Promise.resolve()
    innerSecretPromise ??= readInnerSecret(ctx.credentials)
      .then((secret) => {
        if (secret !== undefined) innerSecret = secret
      })
      .catch(() => {
        // A missing or unreadable record means no GUI cookie can be minted; the
        // gate still serves its own session surface.
      })
      .finally(() => { innerSecretPromise = undefined })
    return innerSecretPromise
  }
  /** The hub's own port: the bound listener's port, or the composition default before it binds. */
  const hubPort = (): number => ctx.webServer.port ?? 3080


  /** Lazily create the instance manager and refresh the hub's port/base URL. */
  const manager = (): InstanceManager => {
    if (managerInstance === undefined) {
      managerInstance = new InstanceManager({
        settings: cfg.instances,
        hubHome: home,
        hubPort: 0,
        hubBase: '',
        allowCidrs: cfg.allowCidrs,
        rejectProxyHeaders: cfg.rejectProxyHeaders,
        bindHost: hubBindHost(),
        sharesSharedRefs: false,
        logger: {
          warn: (message) => { ctx.logger.warn(message) },
          error: (message) => { ctx.logger.error(message) },
        },
        signingSecret: innerSecretOf,
      })
    }
    const port = hubPort()
    managerInstance.setHub(port, cfg.instances.hubBase !== '' ? cfg.instances.hubBase : deriveHubBase('', port, hubBindHost()))
    return managerInstance
  }

  const sessionUser = (req: IncomingMessage): string | undefined => {
    const token = parseCookies(req.headers.cookie)[COOKIE_NAME]
    return sessions.get(token)?.user
  }

  /**
   * Mirror the database's per-user model-self-service decision into the
   * user's own DSH_HOME. The instance reads the mirror fail-closed, so a
   * missing or failed write keeps the previous denial.
   * @param username - the account whose policy to mirror.
   */
  const mirrorModelPolicy = async (username: string): Promise<void> => {
    const row = await store.findByUsername(username)
    await writeModelPolicy(join(cfg.instances.root, username), policyFromColumn(row?.model_self_service))
  }

  /**
   * The browser-session cookie the hub mints to call one instance's own API.
   * @param port - the instance port.
   * @returns the `name=value` cookie for that instance authority.
   */
  const instanceCookie = async (port: number): Promise<string> => {
    if (innerSecret === undefined) await ensureInnerSecret()
    if (innerSecret === undefined) throw new Error('无法生成实例访问令牌（签名密钥不可用）')
    const minted = mintInnerCookie(innerSecret, instanceAuthority(hubBindHost(), port), INNER_MAX_AGE_DAYS)
    return `${minted.name}=${minted.value}`
  }

  /**
   * Call one Typert Remote on a user's instance as the hub.
   * @param port - the instance port.
   * @param method - Typert Remote method.
   * @param args - the method's single plain-object argument.
   * @returns the Remote's value.
   */
  const instanceRpc = async (port: number, method: string, args: Record<string, unknown>): Promise<unknown> => {
    return callInstanceApi(instanceAuthority(hubBindHost(), port), await instanceCookie(port), method, args)
  }

  /** Set-Cookie to attach to a session-valid response, or `undefined` when one is already valid. */
  const bridgeCookie = (req: IncomingMessage): string | undefined => {
    void ensureInnerSecret()
    const authority = requestAuthority(req.headers.host)
    if (authority === undefined || innerSecret === undefined) return undefined
    const presented = parseCookies(req.headers.cookie)[innerCookieName(authority)]
    if (presented !== undefined && verifyInnerCookie(presented, innerSecret, authority, INNER_MAX_AGE_MS)) return undefined
    return innerCookieHeader(mintInnerCookie(innerSecret, authority, INNER_MAX_AGE_DAYS))
  }

  /**
   * Admission decision. Administrators use the hub directly; a regular user's
   * session only reaches the auth surface — everything else continues through
   * `/dsh-login/enter`, which ensures the instance and mints a handoff. A bare
   * instance URL cannot pass the instance gate, so it would loop.
   */
  const decide = (req: IncomingMessage): Verdict => {
    if (fallbackActive) return { ok: true, reason: 'fallback' }
    const verdict = admit({ req, cfg, cidrs, sessionOk: sessionUser(req) !== undefined })
    if (!verdict.ok || verdict.reason !== 'session') return verdict
    const user = sessionUser(req)
    if (user === undefined || isAdmin(user)) return verdict
    const path = pathnameOf(req)
    if (path.startsWith(AUTH_PREFIX)) return verdict
    if (req.method === 'GET' || req.method === 'HEAD') {
      return { ok: false, reason: 'instance-surface', status: 401, redirect: enterRedirect(req) }
    }
    return { ok: false, reason: 'instance-surface', status: 401 }
  }

  /**
   * Install or remove the server gate to match the current mode. The wrapped
   * server keeps one listener either way: in fallback mode that listener admits
   * every request, which is what "serve without the gate" means.
   */
  const syncGate = (): void => {
    gateInstalled?.()
    gateInstalled = installServerGate(serverOf(ctx), fallbackActive ? () => ({ ok: true, reason: 'fallback' }) : decide, bridgeCookie)
  }

  /**
   * Serve the app without the gate when the administrator login cannot work.
   * @param reason - logged reason.
   * @returns whether the fallback engaged.
   */
  const engageFallback = (reason: string): boolean => {
    if (!fallbackAllowed) return false
    if (!fallbackActive) {
      fallbackActive = true
      ctx.logger.warn(`dsh-login: ${reason}; the login gate is disabled and the app is served without it`
        + ' (set "disableFallback": true in dsh-login.json to keep the gate)')
    }
    syncGate()
    return true
  }

  /** Leave the fallback once the administrator login can work again. */
  const clearFallback = (): void => {
    if (!fallbackActive) return
    fallbackActive = false
    ctx.logger.warn('dsh-login: the administrator login works again; the login gate is active')
    syncGate()
  }

  /** One live look at the administrator login state; engages the fallback when it is broken. */
  const checkLoginHealth = async (): Promise<void> => {
    const state = await resolveAdminState(store, isAdmin)
    if (state.kind === 'broken') {
      engageFallback(state.reason)
      return
    }
    clearFallback()
  }

  /**
   * Whether the deployment lets this unknown name become the administrator.
   * The very first administrator of a fresh local account store takes the name
   * it registers with; later additions need an administrator.
   */
  const bootstrapOpen = async (): Promise<boolean> => {
    const state = await resolveAdminState(store, isAdmin)
    return state.kind === 'admin-missing' && state.registrable
  }

  /**
   * Issue the gate session cookie and (optionally) a minted GUI cookie for the
   * request authority. Awaits the secret so the first hop carries both.
   */
  const loginCookies = async (req: IncomingMessage, username: string, withInnerCookie: boolean): Promise<string[]> => {
    const headers = [cookieHeader(COOKIE_NAME, sessions.issue(username), cfg.sessionTtlSec)]
    if (!withInnerCookie) return headers
    const authority = requestAuthority(req.headers.host)
    if (authority === undefined) return headers
    if (innerSecret === undefined) await ensureInnerSecret()
    if (innerSecret !== undefined) headers.push(innerCookieHeader(mintInnerCookie(innerSecret, authority, INNER_MAX_AGE_DAYS)))
    return headers
  }

  /**
   * Regular-user handoff: make sure the user's instance is up (provisioning on
   * first use), then redirect to it with a short-lived handoff token.
   * @param res - the response.
   * @param username - the signed-in regular user.
   * @param next - the validated return path.
   * @param presentedToken - the caller's current gate token, reused when valid.
   */
  const handoffRedirect = async (
    req: IncomingMessage,
    res: ServerResponse,
    username: string,
    next: string,
    presentedToken?: string,
  ): Promise<void> => {
    const hostNoPort = hubBindHost()
    // Mirror before provisioning (the tenant tree is chowned as a whole) and
    // again after it (the database is authoritative), so a running or
    // re-provisioned instance converges on the administrator's decision.
    try {
      await mirrorModelPolicy(username)
    } catch (error) {
      ctx.logger.warn(`dsh-login: mirroring ${JSON.stringify(username)}'s model policy failed: `
        + (error instanceof Error ? error.message : String(error)))
    }
    const port = await manager().ensure(username)
    knownPorts.set(username, port)
    try {
      await mirrorModelPolicy(username)
    } catch (error) {
      ctx.logger.warn(`dsh-login: mirroring ${JSON.stringify(username)}'s model policy failed: `
        + (error instanceof Error ? error.message : String(error)))
    }
    if (innerSecret === undefined) await ensureInnerSecret()
    if (innerSecret === undefined) {
      json(res, 503, { error: '内部错误：无法生成登录令牌，请重试' })
      return
    }
    const authority = instanceAuthority(hostNoPort, port)
    const target = handoffTarget(authority, next)
    const handoff = mintHandoffToken(innerSecret, authority, HUB_HANDOFF_TTL_SEC)
    const location = `${target}${target.includes('?') ? '&' : '?'}handoff=${encodeURIComponent(handoff.value)}`
    const token = presentedToken !== undefined && sessions.get(presentedToken)?.user === username
      ? presentedToken
      : sessions.issue(username)
    const cookies = [cookieHeader(COOKIE_NAME, token, cfg.sessionTtlSec)]
    if (req.headers['x-dsh-login-json'] === '1') {
      // The login page's JS caller cannot read a redirect's Location, so the
      // handoff target is delivered in a JSON body instead (matching the
      // administrator path in respondAdminEntry).
      res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': cookies, 'cache-control': 'no-store' })
      res.end(JSON.stringify({ ok: true, target: location }))
      return
    }
    res.writeHead(302, { location, 'set-cookie': cookies, 'cache-control': 'no-store' })
    res.end()
  }

  /**
   * `/dsh-login/enter`: continue a signed-in regular user into their instance.
   * The hub mints a fresh handoff every time, so "进入应用", a page refresh, or
   * a return after a hub restart reaches the instance instead of bouncing
   * between the two gates.
   * @param req - the request.
   * @param res - the response.
   * @param url - the parsed request URL, whose `next` is the hub path to open.
   */
  const handleEnter = async (req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> => {
    const user = sessionUser(req)
    if (user === undefined) {
      res.writeHead(302, {
        location: `${LOGIN_PATH}?next=${encodeURIComponent(ENTER_PATH)}`,
        'cache-control': 'no-store',
      })
      res.end()
      return
    }
    if (isAdmin(user)) {
      // Administrators have no instance; their hub is the destination.
      res.writeHead(302, { location: '/', 'cache-control': 'no-store' })
      res.end()
      return
    }
    const next = safeNext(url.searchParams.get('next'), '/', absoluteNextAllowed(cfg.instances.portBase, hubBindHost()))
    try {
      await handoffRedirect(req, res, user, next, parseCookies(req.headers.cookie)[COOKIE_NAME])
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      ctx.logger.warn(`dsh-login: instance handoff for ${user} failed: ${reason}`)
      json(res, 503, { error: `独立环境准备失败：${reason}` })
    }
  }

  /**
   * Sign an administrator into the hub itself: issue the gate and GUI cookies
   * and answer either the JSON protocol the page uses or a plain redirect.
   * An absolute `next` that passed validation names an instance port; an
   * administrator there would hit the instance gate without a handoff and
   * loop, so the hub root answers instead.
   * @param req - the login or registration request.
   * @param res - the response.
   * @param username - the administrator account.
   * @param next - the validated return path.
   */
  const respondAdminEntry = async (
    req: IncomingMessage,
    res: ServerResponse,
    username: string,
    next: string,
  ): Promise<void> => {
    const target = next.startsWith('http://') || next.startsWith('https://') ? '/' : next
    const cookies = await loginCookies(req, username, true)
    if (req.headers['x-dsh-login-json'] === '1') {
      res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': cookies, 'cache-control': 'no-store' })
      res.end(JSON.stringify({ ok: true, target }))
      return
    }
    res.writeHead(302, { location: target, 'set-cookie': cookies, 'cache-control': 'no-store' })
    res.end()
  }

  /** POST /dsh-login/login. */
  const handleLogin = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    await bootstrapAdoption
    const peer = normalizePeerIp(req.socket?.remoteAddress)
    const ip = peer?.text ?? 'unknown'
    if (!originMatchesHost(req.headers.origin, req.headers.host)) {
      json(res, 403, { error: ERRORS.badOrigin })
      return
    }
    if (!limiter.allow(ip)) {
      json(res, 429, { error: ERRORS.tooMany })
      return
    }
    let body: Record<string, unknown> | undefined
    try {
      body = await decodeBody(req)
    } catch {
      body = undefined
    }
    if (body === undefined) {
      json(res, 400, { error: ERRORS.badBody })
      return
    }
    const username = cleanUsername(body['username'])
    const password = cleanPassword(body['password'])
    if (username === undefined || password === undefined) {
      json(res, 400, { error: username === undefined ? ERRORS.invalidUsername : ERRORS.invalidPassword })
      return
    }
    let row
    try {
      row = await store.findByUsername(username)
    } catch (error) {
      const engaged = engageFallback(`the account store is unreachable (${String((error as Error).message)})`)
      json(res, 503, { error: `${ERRORS.dbDown}（${String((error as Error).message)}）`, fallback: engaged })
      return
    }
    const account = row
    const verified = account !== undefined && verifyPassword(password, account.password_hash)
    if (!verified) {
      limiter.fail(ip)
      // A recognized administrator whose password does not verify is the one
      // case the fallback answers: the administrator login is what the gate
      // exists to serve, so a deployment that cannot admit it is locked out.
      if (account !== undefined && isAdmin(username)) {
        const engaged = engageFallback(`the administrator login for ${JSON.stringify(username)} failed`)
        json(res, engaged ? 200 : 401, engaged
          ? { ok: true, fallback: true, message: ERRORS.fallback }
          : { error: ERRORS.badCredentials })
        return
      }
      json(res, 401, { error: ERRORS.badCredentials })
      return
    }
    limiter.succeed(ip)
    const status = typeof account.status === 'string' ? account.status : 'approved'
    if (!isAdmin(username) && status !== 'approved') {
      json(res, 403, { error: status === 'pending' ? ERRORS.pendingApproval : ERRORS.rejectedApproval, status })
      return
    }
    void store.touchLastLogin(username).catch(() => {
      // The audit stamp is best effort and never blocks a verified login.
    })
    clearFallback()
    const next = safeNext(body['next'], '/', absoluteNextAllowed(cfg.instances.portBase, hubBindHost()))
    if (isAdmin(username)) {
      await respondAdminEntry(req, res, username, next)
      return
    }
    try {
      await handoffRedirect(req, res, username, next)
    } catch (error) {
      ctx.logger.warn(`dsh-login: instance handoff for ${username} failed: ${String((error as Error).message)}`)
      json(res, 503, { error: `独立环境准备失败：${String((error as Error).message)}` })
    }
  }

  /** POST /dsh-login/register. */
  const handleRegister = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    await bootstrapAdoption
    const peer = normalizePeerIp(req.socket?.remoteAddress)
    const ip = peer?.text ?? 'unknown'
    const bootstrap = await bootstrapOpen().catch(() => false)
    if (cfg.register !== 'open' && !bootstrap) {
      json(res, 403, { error: ERRORS.registerDisabled })
      return
    }
    if (!originMatchesHost(req.headers.origin, req.headers.host)) {
      json(res, 403, { error: ERRORS.badOrigin })
      return
    }
    if (!limiter.allow(ip)) {
      json(res, 429, { error: ERRORS.tooMany })
      return
    }
    let body: Record<string, unknown> | undefined
    try {
      body = await decodeBody(req)
    } catch {
      body = undefined
    }
    if (body === undefined) {
      json(res, 400, { error: ERRORS.badBody })
      return
    }
    const username = cleanUsername(body['username'])
    const password = cleanPassword(body['password'])
    const password2 = body['password2'] === undefined ? password : cleanPassword(body['password2'])
    if (username === undefined) {
      limiter.fail(ip)
      json(res, 400, { error: ERRORS.invalidUsername })
      return
    }
    if (password === undefined) {
      limiter.fail(ip)
      json(res, 400, { error: ERRORS.invalidPassword })
      return
    }
    if (body['password2'] !== undefined && password !== password2) {
      limiter.fail(ip)
      json(res, 400, { error: ERRORS.passwordMismatch })
      return
    }
    // Administrators and deployments that switched approval off are usable at
    // once; everybody else lands in the approval queue. The bootstrap account
    // of a fresh store is promoted below.
    const becomesAdmin = bootstrap
    const newStatus = isAdmin(username) || cfg.requireApproval !== true || becomesAdmin ? 'approved' : 'pending'
    let result
    try {
      await store.ensureTable()
      result = await store.register(username, hashPassword(password), newStatus)
    } catch (error) {
      const engaged = engageFallback(`the account store is unreachable (${String((error as Error).message)})`)
      json(res, 503, { error: `${ERRORS.dbDown}（${String((error as Error).message)}）`, fallback: engaged })
      return
    }
    if (!result.ok) {
      limiter.fail(ip)
      json(res, 409, { error: ERRORS.exists })
      return
    }
    limiter.succeed(ip)
    const next = safeNext(body['next'], '/', absoluteNextAllowed(cfg.instances.portBase, hubBindHost()))
    let administrator = isAdmin(username)
    if (becomesAdmin && !administrator) {
      if (adminUsers.size > 0) {
        // Another first registration claimed the empty administrator list
        // while this one was being written; this account is ordinary and
        // follows the deployment's approval rule instead of also becoming an
        // administrator.
        if (newStatus === 'approved' && cfg.requireApproval) {
          try {
            await store.setStatus(username, 'pending')
          } catch (error) {
            ctx.logger.error(`dsh-login: could not park ${JSON.stringify(username)} for approval: `
              + (error instanceof Error ? error.message : String(error)))
            json(res, 503, { error: ERRORS.dbDown })
            return
          }
          json(res, 200, { ok: true, pending: true, message: ERRORS.registeredPending })
          return
        }
      } else {
        try {
          persistAdministrator(username)
          administrator = true
        } catch (error) {
          // Administrator identity is the durable proof that this account may
          // sign in to the hub. Without it the account would be an ordinary
          // user, so return the registration rather than half-create it.
          await store.remove(username).catch(() => 0)
          ctx.logger.error(`dsh-login: could not record ${JSON.stringify(username)} as administrator: `
            + (error instanceof Error ? error.message : String(error)))
          json(res, 500, { error: ERRORS.adminPersistFailed })
          return
        }
      }
    }
    if (administrator) {
      clearFallback()
      await respondAdminEntry(req, res, username, next)
      return
    }
    if (newStatus === 'pending') {
      json(res, 200, { ok: true, pending: true, message: ERRORS.registeredPending })
      return
    }
    clearFallback()
    try {
      await handoffRedirect(req, res, username, next)
    } catch (error) {
      json(res, 503, { error: `独立环境准备失败：${String((error as Error).message)}` })
    }
  }

  /**
   * The administrator's account console, embedded same-origin by the app's
   * right-sidebar tab. GET lists every account; POST applies one approval or
   * removal action and redirects back, so a refresh never repeats it.
   */
  const handleUsers = async (req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> => {
    const viewer = sessionUser(req)
    if (viewer === undefined) {
      res.writeHead(302, {
        location: `${LOGIN_PATH}?next=${encodeURIComponent(USERS_PATH)}`,
        'cache-control': 'no-store',
      })
      res.end()
      return
    }
    if (!isAdmin(viewer)) {
      deny(res, 'administrator only', 403)
      return
    }
    const back = (query: string): void => {
      res.writeHead(303, { location: `${USERS_PATH}?${query}`, 'cache-control': 'no-store' })
      res.end()
    }
    if (req.method === 'POST') {
      if (!originMatchesHost(req.headers.origin, req.headers.host)) {
        json(res, 403, { error: ERRORS.badOrigin })
        return
      }
      let body: Record<string, unknown> | undefined
      try {
        body = await decodeBody(req)
      } catch {
        body = undefined
      }
      if (body === undefined) {
        json(res, 400, { error: ERRORS.badBody })
        return
      }
      const action = typeof body['action'] === 'string' ? body['action'] : ''
      const username = cleanUsername(body['username'])
      if (username === undefined) {
        json(res, 400, { error: ERRORS.invalidUsername })
        return
      }
      if (username === viewer && (action === 'reject' || action === 'delete')) {
        json(res, 400, { error: ERRORS.selfAction })
        return
      }
      try {
        if (action === 'approve' || action === 'reject') {
          const status = action === 'approve' ? 'approved' : 'rejected'
          const result = await store.setStatus(username, status)
          // A rejected account must not keep passing the gate on an old cookie.
          if (action === 'reject') sessions.dropUser(username)
          back(`notice=${encodeURIComponent(result.changed > 0
            ? `已${action === 'approve' ? '批准' : '拒绝'}账号 ${username}`
            : `账号 ${username} 不存在或状态未变化`)}`)
          return
        }
        if (action === 'allow-models' || action === 'deny-models') {
          if (username === viewer || isAdmin(username)) {
            json(res, 400, { error: ERRORS.adminNoInstance })
            return
          }
          const row = await store.findByUsername(username)
          if (row === undefined) {
            json(res, 400, { error: ERRORS.modelsTargetMissing })
            return
          }
          const allow = action === 'allow-models'
          await store.setModelSelfService(username, allow)
          await mirrorModelPolicy(username)
          back(`notice=${encodeURIComponent(`${allow ? '已允许' : '已禁止'} ${username} 自行设置模型`)}`)
          return
        }
        if (action === 'delete') {
          const removed = await store.remove(username)
          sessions.dropUser(username)
          knownPorts.delete(username)
          // The account row is gone; its instance home and process are the
          // per-user resources this gate owns.
          await manager().remove(username).catch((error: unknown) => {
            ctx.logger.warn(`dsh-login: removing ${JSON.stringify(username)}'s instance failed: `
              + (error instanceof Error ? error.message : String(error)))
          })
          back(`notice=${encodeURIComponent(removed > 0
            ? `已删除账号 ${username}`
            : `账号 ${username} 不存在`)}`)
          return
        }
        json(res, 400, { error: ERRORS.unknownAction })
      } catch (error) {
        ctx.logger.error(`dsh-login: the user-management action failed: ${error instanceof Error ? error.message : String(error)}`)
        back(`error=${encodeURIComponent(ERRORS.dbDown)}`)
      }
      return
    }
    if (req.method !== 'GET') {
      json(res, 405, { error: 'method not allowed' })
      return
    }
    let accounts: AccountRow[]
    try {
      await store.ensureTable()
      accounts = await store.listUsers()
    } catch (error) {
      ctx.logger.error(`dsh-login: reading accounts for the console failed: ${error instanceof Error ? error.message : String(error)}`)
      json(res, 503, { error: ERRORS.dbDown })
      return
    }
    html(res, 200, usersPage({
      accounts,
      viewer,
      notice: url.searchParams.get('notice') ?? '',
      error: url.searchParams.get('error') ?? '',
    }))
  }

  /**
   * `/dsh-login/users/models`: the administrator's per-user model page. It
   * reads and writes the target user's own instance through that instance's
   * `/api`, so the hub's settings and every other tenant stay untouched. An
   * administrator may manage a user's models regardless of the user's
   * self-service switch.
   */
  const handleUserModels = async (req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> => {
    const viewer = sessionUser(req)
    if (viewer === undefined) {
      res.writeHead(302, {
        location: `${LOGIN_PATH}?next=${encodeURIComponent(`${USER_MODELS_PATH}${url.search}`)}`,
        'cache-control': 'no-store',
      })
      res.end()
      return
    }
    if (!isAdmin(viewer)) {
      deny(res, 'administrator only', 403)
      return
    }
    const target = cleanUsername(url.searchParams.get('user'))
    if (target === undefined) {
      json(res, 400, { error: ERRORS.invalidUsername })
      return
    }
    if (isAdmin(target)) {
      json(res, 400, { error: ERRORS.adminNoInstance })
      return
    }
    let port: number
    try {
      port = await manager().ensure(target)
      knownPorts.set(target, port)
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      ctx.logger.warn(`dsh-login: preparing ${JSON.stringify(target)}'s instance for model management failed: ${reason}`)
      json(res, 503, { error: `实例准备失败：${reason}` })
      return
    }
    const action = `${USER_MODELS_PATH}?user=${encodeURIComponent(target)}`
    const renderPage = (
      summary: DescribedModels,
      extra: { notice?: string; error?: string; readError?: string; draft?: Record<string, unknown> },
      status = 200,
    ): void => {
      html(res, status, modelsPage({
        heading: `${target} 的模型`,
        lead: '管理员代管：改动只写入该用户自己的实例配置，不影响 hub 或其他用户。',
        action,
        providers: summary.providers,
        ...summary.defaultModel === undefined ? {} : { defaultModel: summary.defaultModel },
        backHref: USERS_PATH,
        backLabel: '返回用户管理',
        ...extra,
      }))
    }
    const authority = instanceAuthority(hubBindHost(), port)
    if (req.method === 'POST') {
      if (!originMatchesHost(req.headers.origin, req.headers.host)) {
        json(res, 403, { error: ERRORS.badOrigin })
        return
      }
      let body: Record<string, unknown> | undefined
      try {
        body = await decodeBody(req)
      } catch {
        body = undefined
      }
      if (body === undefined) {
        json(res, 400, { error: ERRORS.badBody })
        return
      }
      let summary: DescribedModels
      try {
        summary = await describeModels(authority, await instanceCookie(port))
      } catch (error) {
        renderPage({ providers: [] }, { error: `${ERRORS.modelsReadFailed}：${error instanceof Error ? error.message : String(error)}` }, 503)
        return
      }
      const rpc: ModelRpc = (method, args) => instanceRpc(port, method, args)
      const modelAction = typeof body['action'] === 'string' ? body['action'] : ''
      const providerId = typeof body['providerId'] === 'string' ? body['providerId'].trim() : ''
      const presetId = typeof body['presetId'] === 'string' ? body['presetId'].trim() : ''
      try {
        if (modelAction === 'discover') {
          const candidate = presetId !== '' ? presetId : providerId
          const request: Record<string, unknown> = { provider: candidate }
          if (body['kind'] === 'custom') {
            const baseURL = typeof body['baseURL'] === 'string' ? body['baseURL'].trim() : ''
            if (baseURL !== '') request['baseURL'] = baseURL
            const api = typeof body['api'] === 'string' ? body['api'].trim() : ''
            if (api !== '') request['api'] = api
            const apiKey = typeof body['apiKey'] === 'string' ? body['apiKey'].trim() : ''
            if (apiKey !== '') request['apiKey'] = apiKey
          }
          try {
            const discovered = await rpc('llm/discoverModels', { settingsNs: 'llm-pi-ai', request })
            json(res, 200, {
              ok: true,
              models: Array.isArray(discovered)
                ? discovered.map(model => ({ id: String(model['id']), name: String(model['name'] ?? model['id']) }))
                : [],
            })
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error)
            json(res, 502, { ok: false, error: `获取模型列表失败：${reason}` })
          }
          return
        }
        if (modelAction === 'add') {
          const candidate = presetId !== '' ? presetId : providerId
          const existing = summary.providers.find(provider => provider.id === candidate)
          const parsed = validateMyModels(body, existing)
          if (!parsed.ok) {
            renderPage(summary, { error: parsed.error, draft: body }, 400)
            return
          }
          await applyMyModels(rpc, parsed.value)
          res.writeHead(303, {
            location: `${action}&notice=${encodeURIComponent(`已保存 provider ${parsed.value.providerId}`)}`,
            'cache-control': 'no-store',
          })
          res.end()
          return
        }
        if (modelAction === 'delete') {
          if (!isProviderId(providerId)) {
            renderPage(summary, { error: 'provider 标识不合法' }, 400)
            return
          }
          const existing = summary.providers.find(provider => provider.id === providerId)
          const wasDefault = summary.defaultModel?.provider === providerId
          await applyMyModelDelete(rpc, providerId, existing)
          // A default selection left pointing at a deleted route breaks later
          // sessions; clearing it falls back to the profile's built-in default.
          if (wasDefault) await rpc('settings/mutate', { ns: 'agent-default-model', ops: clearDefaultOps(), expectedRevision: undefined })
          res.writeHead(303, {
            location: `${action}&notice=${encodeURIComponent(`已删除 provider ${providerId}`)}`,
            'cache-control': 'no-store',
          })
          res.end()
          return
        }
        if (modelAction === 'default') {
          const model = typeof body['model'] === 'string' ? body['model'].trim() : ''
          const existing = summary.providers.find(provider => provider.id === providerId)
          if (!isProviderId(providerId) || existing === undefined) {
            renderPage(summary, { error: `provider ${providerId} 尚未配置：请先添加` }, 400)
            return
          }
          if (!existing.models.includes(model)) {
            renderPage(summary, { error: `模型 ${model} 不在 ${providerId} 的已配置模型列表内` }, 400)
            return
          }
          await rpc('settings/mutate', { ns: 'agent-default-model', ops: setDefaultOps(providerId, model), expectedRevision: undefined })
          res.writeHead(303, {
            location: `${action}&notice=${encodeURIComponent(`已将 ${providerId} / ${model} 设为默认模型`)}`,
            'cache-control': 'no-store',
          })
          res.end()
          return
        }
        renderPage(summary, { error: ERRORS.unknownAction, draft: body }, 400)
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        ctx.logger.warn(`dsh-login: the admin model action for ${JSON.stringify(target)} failed: ${reason}`)
        renderPage(summary, { error: `写入失败：${reason}`, draft: body }, 503)
      }
      return
    }
    if (req.method !== 'GET') {
      json(res, 405, { error: 'method not allowed' })
      return
    }
    try {
      const summary = await describeModels(authority, await instanceCookie(port))
      renderPage(summary, {
        ...(url.searchParams.get('notice') === null ? {} : { notice: url.searchParams.get('notice') ?? '' }),
        ...(url.searchParams.get('error') === null ? {} : { error: url.searchParams.get('error') ?? '' }),
      })
    } catch (error) {
      renderPage({ providers: [] }, {
        readError: `${ERRORS.modelsReadFailed}：${error instanceof Error ? error.message : String(error)}`,
      })
    }
  }

  /** The gate's own routes under `/dsh-login`. */
  const handleAuthRoute = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://x')
    const path = url.pathname
    if (path === LOGIN_PATH && req.method === 'POST') {
      await handleLogin(req, res)
      return
    }
    if (path === REGISTER_PATH && req.method === 'POST') {
      await handleRegister(req, res)
      return
    }
    if (path === USER_MODELS_PATH) {
      await handleUserModels(req, res, url)
      return
    }
    if (path === USERS_PATH) {
      await handleUsers(req, res, url)
      return
    }
    if (path === ENTER_PATH && req.method === 'GET') {
      await handleEnter(req, res, url)
      return
    }
    if (path === LOGIN_PATH && req.method === 'GET') {
      const adminState = await resolveAdminState(store, isAdmin).catch(() => ({ kind: 'broken' as const, reason: 'store unreachable' }))
      const registerOpen = cfg.register === 'open' || adminState.kind === 'admin-missing'
      const firstRun = adminState.kind === 'admin-missing' && adminState.registrable
      html(res, 200, loginPage({
        next: safeNext(url.searchParams.get('next'), '/', absoluteNextAllowed(cfg.instances.portBase, hubBindHost())),
        registerOpen,
        mode: firstRun || url.searchParams.get('mode') === 'register' ? 'register' : 'login',
        notice: [
          url.searchParams.get('registered') === 'pending' ? ERRORS.registeredPending : '',
          firstRun ? ERRORS.firstRun : '',
          fallbackActive ? ERRORS.fallback : '',
        ].filter(text => text !== '').join(' '),
        adminName: adminUsers.size === 1 ? [...adminUsers][0] ?? '' : '',
      }))
      return
    }
    if (path === STATE_PATH && req.method === 'GET') {
      const user = sessionUser(req)
      const adminState = await resolveAdminState(store, isAdmin).catch(() => ({ kind: 'broken' as const, reason: 'store unreachable' }))
      json(res, 200, {
        authenticated: user !== undefined,
        ...user === undefined ? {} : { username: user, admin: isAdmin(user) },
        db: adminState.kind === 'broken' ? 'down' : 'up',
        dbDriver: store.label.split(':')[0] ?? 'sqlite',
        register: cfg.register,
        fallback: fallbackActive,
      })
      return
    }
    if (path === HEALTH_PATH && req.method === 'GET') {
      const adminState = await resolveAdminState(store, isAdmin).catch(() => ({ kind: 'broken' as const, reason: 'store unreachable' }))
      json(res, 200, {
        ok: true,
        db: adminState.kind === 'broken' ? 'down' : 'up',
        dbDriver: store.label.split(':')[0] ?? 'sqlite',
        fallback: fallbackActive,
      })
      return
    }
    if (path === LOGOUT_PATH && (req.method === 'GET' || req.method === 'POST')) {
      sessions.drop(parseCookies(req.headers.cookie)[COOKIE_NAME])
      const cookies = [clearCookieHeader(COOKIE_NAME)]
      // Full logout: also clear every instance inner cookie this hub has
      // ensured on the same host, so a signed-in user is not left holding a
      // live instance session after the hub session is revoked.
      const host = hubBindHost()
      let cleared = 0
      for (const port of knownPorts.values()) {
        if (cleared >= 60) break
        cookies.push(clearCookieHeader(innerCookieName(instanceAuthority(host, port))))
        cleared += 1
      }
      // Close the calling window after logout instead of leaving a stale login
      // page. `window.close()` only closes a window the script opened; when it
      // cannot (a manually-opened tab), fall back to the login page.
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'set-cookie': cookies, 'cache-control': 'no-store' })
      res.end(LOGOUT_CLOSING_HTML)
      return
    }
    if (path === ACCOUNT_PATH && req.method === 'GET') {
      const user = sessionUser(req)
      if (user === undefined) {
        res.writeHead(302, { location: `${LOGIN_PATH}?next=${encodeURIComponent(ACCOUNT_PATH)}`, 'cache-control': 'no-store' })
        res.end()
        return
      }
      html(res, 200, accountPage(user, isAdmin(user), knownPorts.get(user)))
      return
    }
    json(res, 404, { error: 'not found' })
  }
  ctx.webServer.register({
    kind: 'prefix',
    path: '/dsh-login',
    handler: (req, res) => {
      handleAuthRoute(req, res).catch(() => {
        if (!res.headersSent) {
          json(res, 500, { error: 'internal error' })
          return
        }
        res.end()
      })
    },
  })
  // Deploy the account store on first use and state what is missing. A store
  // that cannot open, or a deployment with no administrator yet, is a login
  // that cannot work — the fallback then serves the app instead.
  void (async () => {
    try {
      await store.ensureTable()
      // A store that predates a configured administrator has no way back into
      // the hub; adopt its documented first account before reporting health.
      await bootstrapAdoption
      ctx.logger.info(`dsh-login: hub gate active; store=${store.label}; register=${cfg.register}; `
        + `admins=${adminUsers.size > 0 ? [...adminUsers].join(',') : '(none)'}; `
        + `instances=${cfg.instances.root} (portBase ${String(cfg.instances.portBase)}); cidrs=${cfg.allowCidrs.join(',')}`)
      if (loaded.kind === 'created') {
        ctx.logger.info('dsh-login: first run — open the login page and register the administrator account '
          + `("${[...adminUsers][0] ?? '<your name>'}" is the configured administrator name)`)
      }
      await checkLoginHealth()
    } catch (error) {
      ctx.logger.error(`dsh-login: the account store ${store.label} could not be opened at startup: ${String((error as Error).message)}`)
      engageFallback(`the account store ${store.label} could not be opened`)
    }
  })()
  if (loaded.kind === 'created') {
    // The prompt also reaches an operator who starts the server without a
    // browser: stdout, where a background launch is read.
    console.info(`dsh-login: created ${loaded.path} with the built-in local account store; `
      + 'open the Web GUI and register the administrator account (the first registration becomes the administrator)')
  }

  ctx.effect(() => () => {
    gateInstalled?.()
    gateInstalled = undefined
    store.close()
  })
  syncGate()
  // Kick off the signing-secret read; the first request that needs a cookie or
  // handoff waits on the same promise.
  void ensureInnerSecret()

  /** The account page: who is signed in, and how to switch. */
  const accountPage = (username: string, admin: boolean, port: number | undefined): string =>
    pageBody(username, admin, port, hubBindHost())
}

/**
 * Render the account page.
 * @param username - the signed-in account.
 * @param admin - whether it is an administrator.
 * @param port - the account's instance port, if provisioned.
 * @param host - the address this hub and its instances bind.
 * @returns the page HTML.
 */
function pageBody(username: string, admin: boolean, port: number | undefined, host: string): string {
  const instance = port === undefined
    ? ''
    : `<div class="r"><b>独立环境</b><span>http://${escapeText(`${host}:${String(port)}`)}/</span></div>`
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>账户 · STP Harness</title>
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0b0e14;color:#e8ebf2;font:15px system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif}
.c{width:min(420px,100%);background:#11141c;border:1px solid #232936;border-radius:16px;padding:26px 24px}
h1{margin:0 0 14px;font-size:17px}.r{display:flex;gap:10px;margin:10px 0;font-size:14px}.r b{min-width:88px;color:#8b94a7;font-weight:500}
a.btn{display:inline-block;margin-top:8px;padding:8px 14px;border-radius:9px;background:#4463ef;color:#fff;text-decoration:none;font-size:14px}
a.alt{background:#1a2030;color:#aab8ff}</style></head>
<body><main class="c"><h1>账户中心</h1>
<div class="r"><b>当前登录</b><span>${escapeText(username)}${admin ? '（管理员）' : ''}</span></div>
${instance}
<a class="btn" href="/">进入应用</a> <a class="btn alt" href="/dsh-login/logout">退出登录</a>
</main></body></html>`
}

/**
 * The raw HTTP server the app is served from. The webserver wraps its own socket
 * in a `fetch` handler, so the gate reaches that handler's server and re-emits
 * admitted requests into it; without the socket nothing is serving, and the
 * gate then has nothing to wrap.
 * @param ctx - plugin context carrying the webserver service.
 * @returns the served HTTP server.
 * @throws when the app has not bound its listener.
 */
function serverOf(ctx: Context): Server {
  return ctx.webServer.httpServer()
}

/**
 * Mount the hub gate once its host services exist. Stated synchronously: the
 * function only declares its injections and starts the asynchronous mount, so a
 * refused start is reported through the returned promise instead of leaving a
 * plugin that never ran.
 * @param ctx - plugin context carrying the webserver and credentials services.
 * @param rowConfig - this row's config.
 */
export function apply(ctx: Context, rowConfig: Config = {}): void {
  mountGate(ctx, rowConfig).catch((error: unknown) => {
    const reason = error instanceof Error ? error.message : String(error)
    ctx.logger.error(`dsh-login: the login gate failed to start: ${reason}`)
    // A failed mount leaves the app served without a login page. The terminal
    // the operator launched from is the one place that can say why.
    console.error(`dsh-login: the login gate failed to start (the app is served without it): ${reason}`)
  })
}

/** @param text - user-controlled text. @returns it escaped for HTML text content. */
function escapeText(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
}

/**
 * Mount the gate of one dedicated per-user instance (instance mode).
 *
 * No account store and no session file: the only credential is the GUI's own
 * browser-session cookie for this authority, and an unauthenticated visitor is
 * sent to the hub's login page with this URL as `next`. The hub hands the
 * visitor back with a short-lived, single-use handoff token, which this gate
 * converts into a regular long-lived cookie.
 * @param ctx - plugin context carrying the web server and credentials.
 * @param cfg - the instance-mode config.
 */
function mountInstanceGate(ctx: Context, cfg: InstanceConfig): void {
  const cidrs = parseCidrList(cfg.allowCidrs)
  const healthPath = '/dsh-login/health'
  const statePath = '/dsh-login/state'
  const logoutPath = '/dsh-login/logout'
  const modelsPath = MODELS_PATH
  const accountPath = '/dsh-login/account'
  const instanceHome = dshHomeOf()
  let innerSecret: Buffer | undefined
  const consumed = new Map<string, number>()

  // The signing secret every check below needs: without it no cookie or handoff
  // token can verify, and the gate would refuse the visitor it just admitted.
  // It is read once, and every request path awaits the same read.
  let secretReady: Promise<void> | undefined
  const ensureSecret = (): Promise<void> => {
    if (innerSecret !== undefined) return Promise.resolve()
    secretReady ??= readInnerSecret(ctx.credentials)
      .then((secret) => {
        if (secret !== undefined) innerSecret = secret
        else ctx.logger.error('dsh-login: this instance has no browser-session secret; it cannot accept a hub handoff')
      })
      .catch((error: unknown) => {
        ctx.logger.error(`dsh-login: reading the browser-session secret failed: ${error instanceof Error ? error.message : String(error)}`)
      })
      .finally(() => { secretReady = undefined })
    return secretReady
  }

  /** The identity of this deployment, so the hub can tell which home a port serves. */
  const identity = (() => {
    const home = dshHomeOf()
    return createHash('sha256').update(resolve(home), 'utf8').digest('hex').slice(0, 16)
  })()

  /** @returns whether the GUI's browser-session cookie verifies for this request. */
  const innerOk = (req: IncomingMessage): boolean => {
    if (innerSecret === undefined) return false
    const authority = requestAuthority(req.headers.host)
    if (authority === undefined) return false
    const value = parseCookies(req.headers.cookie)[innerCookieName(authority)]
    return value !== undefined && verifyInnerCookie(value, innerSecret, authority, INNER_MAX_AGE_MS)
  }

  /** @returns the absolute URL of this request, for the hub's `next`. */
  const absUrlOf = (req: IncomingMessage): string | undefined => {
    const authority = requestAuthority(req.headers.host)
    return authority === undefined ? undefined : `http://${authority}${req.url ?? '/'}`
  }

  /** @returns the hub's login page, carrying this request as `next`. */
  const hubLoginUrl = (req: IncomingMessage): string => {
    const abs = absUrlOf(req)
    return `${cfg.hubBase}dsh-login/login${abs === undefined ? '' : `?next=${encodeURIComponent(abs)}`}`
  }

  /** @returns whether a token carries the short lifetime the hub minted. */
  const isShortLived = (value: unknown): boolean => {
    const payload = decodeInnerPayload(value)
    return payload !== undefined && payload.expiresAt - payload.issuedAt <= (cfg.handoffTtlSec + 5) * 1000
  }

  /** Single use: records accepted handoff tokens for the life of the process. */
  const handoffSeen = (value: string): boolean => {
    const key = createHash('sha256').update(value).digest('hex')
    const now = Date.now()
    if (consumed.size > 2000) {
      for (const [entry, expiresAt] of consumed) if (expiresAt < now) consumed.delete(entry)
    }
    if (consumed.has(key)) return true
    consumed.set(key, now + cfg.handoffTtlSec * 1000 + 60_000)
    return false
  }

  /** Admission for this instance: the instance's own paths, a valid cookie, or a handoff. */
  const decide = (req: IncomingMessage): Verdict => {
    const peer = normalizePeerIp(req.socket?.remoteAddress)
    if (peer === undefined) return { ok: false, reason: 'no-peer', status: 403 }
    if (cfg.rejectProxyHeaders) {
      const bad = requestHasProxyHeaders(req.headers)
      if (bad.length > 0) return { ok: false, reason: `proxy-headers ${bad.join(',')}`, status: 403 }
    }
    if (!isLoopbackPeer(peer) && (peer.kind !== 'v4' || !ipv4InCidrs(peer.text, cidrs))) {
      return { ok: false, reason: `cidr ${peer.text}`, status: 403 }
    }
    const path = pathnameOf(req)
    if (path === healthPath || path === statePath || path === logoutPath) return { ok: true, reason: 'instance-path' }
    if (innerOk(req)) return { ok: true, reason: 'inner' }
    if (req.method === 'GET' || req.method === 'HEAD') {
      try {
        if (new URL(req.url ?? '/', 'http://x').searchParams.has('handoff')) return { ok: true, reason: 'handoff' }
      } catch {
        // An unparsable request target falls through to the login redirect.
      }
      return { ok: false, reason: 'auth', status: 401, redirect: hubLoginUrl(req) }
    }
    return { ok: false, reason: 'auth', status: 401 }
  }

  /**
   * Verify a handoff token and convert it into this gate's long-lived cookie.
   * The token is a one-shot minting authorization and never becomes a cookie.
   */
  const handleHandoff = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    await ensureSecret()
    let url: URL
    try {
      url = new URL(req.url ?? '/', 'http://x')
    } catch {
      res.writeHead(302, { location: `${cfg.hubBase}dsh-login/login`, 'cache-control': 'no-store' })
      res.end()
      return
    }
    const authority = requestAuthority(req.headers.host)
    const secret = innerSecret
    const accepted = secret !== undefined && authority !== undefined
      && url.searchParams.getAll('handoff').some(value => verifyInnerCookie(value, secret, authority, INNER_MAX_AGE_MS)
        && isShortLived(value) && !handoffSeen(value))
    if (!accepted || secret === undefined || authority === undefined) {
      res.writeHead(302, { location: hubLoginUrl(req), 'cache-control': 'no-store' })
      res.end()
      return
    }
    const clean = new URLSearchParams(url.search)
    clean.delete('handoff')
    const search = clean.toString()
    res.writeHead(303, {
      location: search === '' ? url.pathname : `${url.pathname}?${search}`,
      'set-cookie': innerCookieHeader(mintInnerCookie(secret, authority, INNER_MAX_AGE_DAYS)),
      'referrer-policy': 'no-referrer',
      'cache-control': 'no-store',
    })
    res.end()
  }

  /**
   * Read this instance's model directory through its own `/api`, reusing the
   * browser-session cookie the current request presented.
   * @param req - the authenticated page request.
   * @returns the providers, key state, and default selection.
   * @throws when the local API cannot be reached or refuses the call.
   */
  const describeOwnModels = async (req: IncomingMessage): Promise<DescribedModels> => {
    const authority = requestAuthority(req.headers.host)
    if (authority === undefined) throw new Error('无法确定本实例地址')
    const name = innerCookieName(authority)
    const value = parseCookies(req.headers.cookie)[name]
    if (value === undefined) throw new Error('缺少本实例会话')
    return describeModels(authority, `${name}=${value}`)
  }

  /**
   * Call one Typert Remote on this instance with the current request's own
   * browser-session cookie.
   * @param req - the authenticated page request.
   * @param method - Typert Remote method.
   * @param args - the method's single plain-object argument.
   * @returns the Remote's value.
   */
  const selfRpc = async (req: IncomingMessage, method: string, args: Record<string, unknown>): Promise<unknown> => {
    const authority = requestAuthority(req.headers.host)
    if (authority === undefined) throw new Error('无法确定本实例地址')
    const name = innerCookieName(authority)
    const value = parseCookies(req.headers.cookie)[name]
    if (value === undefined) throw new Error('缺少本实例会话')
    return callInstanceApi(authority, `${name}=${value}`, method, args)
  }

  /**
   * `/dsh-login/models`: the regular user's own「我的模型」page. The whole
   * surface is closed unless the administrator's mirrored policy file allows
   * self-service; the mirror is read on every request, so a toggle applies
   * without restarting the instance.
   */
  const handleModels = async (req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> => {
    if (!await readModelPolicy(instanceHome)) {
      html(res, 403, modelsClosedPage({ port: cfg.port, backHref: accountPath, backLabel: '返回账户中心' }))
      return
    }
    const render = (
      status: number,
      summary: DescribedModels,
      extra: { notice?: string; error?: string; readError?: string; draft?: Record<string, unknown> },
    ): void => {
      html(res, status, modelsPage({
        heading: '我的模型',
        lead: '这里保存的配置只写入你自己的实例；管理员可随时关闭该权限。',
        action: modelsPath,
        providers: summary.providers,
        ...summary.defaultModel === undefined ? {} : { defaultModel: summary.defaultModel },
        backHref: accountPath,
        backLabel: '返回账户中心',
        ...extra,
      }))
    }
    if (req.method === 'POST') {
      let body: Record<string, unknown> | undefined
      try {
        body = await decodeBody(req)
      } catch {
        body = undefined
      }
      let summary: DescribedModels = { providers: [] }
      let readError: string | undefined
      try {
        summary = await describeOwnModels(req)
      } catch (error) {
        readError = `${ERRORS.modelsReadFailed}：${error instanceof Error ? error.message : String(error)}`
      }
      if (body === undefined) {
        render(400, summary, { error: ERRORS.badBody, ...readError === undefined ? {} : { readError } })
        return
      }
      if (!originMatchesHost(req.headers.origin, req.headers.host)) {
        render(403, summary, { error: ERRORS.badOrigin, ...readError === undefined ? {} : { readError } })
        return
      }
      const modelAction = typeof body['action'] === 'string' ? body['action'] : ''
      const providerId = typeof body['providerId'] === 'string' ? body['providerId'].trim() : ''
      const presetId = typeof body['presetId'] === 'string' ? body['presetId'].trim() : ''
      const rpc: ModelRpc = (method, args) => selfRpc(req, method, args)
      try {
        if (modelAction === 'discover') {
          const candidate = presetId !== '' ? presetId : providerId
          const request: Record<string, unknown> = { provider: candidate }
          if (body['kind'] === 'custom') {
            const baseURL = typeof body['baseURL'] === 'string' ? body['baseURL'].trim() : ''
            if (baseURL !== '') request['baseURL'] = baseURL
            const api = typeof body['api'] === 'string' ? body['api'].trim() : ''
            if (api !== '') request['api'] = api
            const apiKey = typeof body['apiKey'] === 'string' ? body['apiKey'].trim() : ''
            if (apiKey !== '') request['apiKey'] = apiKey
          }
          try {
            const discovered = await selfRpc(req, 'llm/discoverModels', { settingsNs: 'llm-pi-ai', request })
            json(res, 200, {
              ok: true,
              models: Array.isArray(discovered)
                ? discovered.map(model => ({ id: String(model['id']), name: String(model['name'] ?? model['id']) }))
                : [],
            })
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error)
            json(res, 502, { ok: false, error: `获取模型列表失败：${reason}` })
          }
          return
        }
        if (modelAction === 'add') {
          const candidate = presetId !== '' ? presetId : providerId
          const existing = summary.providers.find(provider => provider.id === candidate)
          const parsed = validateMyModels(body, existing)
          if (!parsed.ok) {
            render(400, summary, { error: parsed.error, draft: body, ...readError === undefined ? {} : { readError } })
            return
          }
          if (body['kind'] === 'preset' && parsed.value.setDefault !== undefined) {
            try {
              const discovered = await selfRpc(req, 'llm/discoverModels', {
                settingsNs: 'llm-pi-ai',
                request: { provider: parsed.value.providerId },
              })
              if (Array.isArray(discovered) && discovered.length > 0
                && !discovered.some(model => isRecord(model) && model['id'] === parsed.value.setDefault?.model)) {
                render(400, summary, { error: `默认模型 ${parsed.value.setDefault.model} 不在 ${parsed.value.providerId} 的模型目录内`, draft: body })
                return
              }
            } catch {
              // A catalog-read failure never blocks the user's explicit choice.
            }
          }
          await applyMyModels(rpc, parsed.value)
          res.writeHead(303, {
            location: `${modelsPath}?notice=${encodeURIComponent(`已保存 provider ${parsed.value.providerId}`)}`,
            'cache-control': 'no-store',
          })
          res.end()
          return
        }
        if (modelAction === 'delete') {
          if (!isProviderId(providerId)) {
            render(400, summary, { error: 'provider 标识不合法', ...readError === undefined ? {} : { readError } })
            return
          }
          const existing = summary.providers.find(provider => provider.id === providerId)
          const wasDefault = summary.defaultModel?.provider === providerId
          await applyMyModelDelete(rpc, providerId, existing)
          if (wasDefault) await rpc('settings/mutate', { ns: 'agent-default-model', ops: clearDefaultOps(), expectedRevision: undefined })
          res.writeHead(303, {
            location: `${modelsPath}?notice=${encodeURIComponent(`已删除 provider ${providerId}`)}`,
            'cache-control': 'no-store',
          })
          res.end()
          return
        }
        if (modelAction === 'default') {
          const model = typeof body['model'] === 'string' ? body['model'].trim() : ''
          const existing = summary.providers.find(provider => provider.id === providerId)
          if (!isProviderId(providerId) || existing === undefined) {
            render(400, summary, { error: `provider ${providerId} 尚未配置：请先添加`, ...readError === undefined ? {} : { readError } })
            return
          }
          if (!existing.models.includes(model)) {
            render(400, summary, { error: `模型 ${model} 不在 ${providerId} 的已配置模型列表内` })
            return
          }
          await rpc('settings/mutate', { ns: 'agent-default-model', ops: setDefaultOps(providerId, model), expectedRevision: undefined })
          res.writeHead(303, {
            location: `${modelsPath}?notice=${encodeURIComponent(`已将 ${providerId} / ${model} 设为默认模型`)}`,
            'cache-control': 'no-store',
          })
          res.end()
          return
        }
        render(400, summary, { error: ERRORS.unknownAction, draft: body })
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        ctx.logger.warn(`dsh-login: the self-service model action failed: ${reason}`)
        render(503, summary, { error: `写入失败：${reason}`, draft: body, ...readError === undefined ? {} : { readError } })
      }
      return
    }
    if (req.method !== 'GET') {
      json(res, 405, { error: 'method not allowed' })
      return
    }
    let summary: DescribedModels = { providers: [] }
    let readError: string | undefined
    try {
      summary = await describeOwnModels(req)
    } catch (error) {
      readError = `${ERRORS.modelsReadFailed}：${error instanceof Error ? error.message : String(error)}`
    }
    render(200, summary, {
      ...(url.searchParams.get('notice') === null ? {} : { notice: url.searchParams.get('notice') ?? '' }),
      ...(url.searchParams.get('error') === null ? {} : { error: url.searchParams.get('error') ?? '' }),
      ...readError === undefined ? {} : { readError },
    })
  }

  ctx.webServer.register({
    kind: 'prefix',
    path: '/dsh-login',
    handler: (req, res) => {
      const path = pathnameOf(req)
      if (path === healthPath) {
        json(res, 200, { ok: true, instance: true, identity })
        return
      }
      if (path === statePath) {
        json(res, 200, { authenticated: innerOk(req), instance: true })
        return
      }
      if (path === logoutPath) {
        const authority = requestAuthority(req.headers.host)
        const cookies = authority === undefined ? [] : [clearCookieHeader(innerCookieName(authority))]
        // Chain to the hub's own logout instead of the bare hub root: a regular
        // user still holds a valid hub session, and landing on the bare root
        // sends them through /dsh-login/enter, which mints a fresh handoff and
        // logs them straight back in — so the logout would be a no-op.
        const hubLogout = `${cfg.hubBase.replace(/\/+$/, '')}/dsh-login/logout`
        res.writeHead(302, { location: hubLogout, 'set-cookie': cookies, 'cache-control': 'no-store' })
        res.end()
        return
      }
      if (path === modelsPath) {
        const url = new URL(req.url ?? '/', 'http://x')
        handleModels(req, res, url).catch((error: unknown) => {
          ctx.logger.error(`dsh-login: the models page failed: ${error instanceof Error ? error.message : String(error)}`)
          if (!res.headersSent) json(res, 500, { error: 'internal error' })
          else res.end()
        })
        return
      }
      if (path === accountPath && req.method === 'GET') {
        void (async () => {
          const allowed = await readModelPolicy(instanceHome)
          html(res, 200, instanceAccountPage({
            port: cfg.port,
            allowSelfService: allowed,
            modelsHref: modelsPath,
            logoutHref: logoutPath,
          }))
        })().catch((error: unknown) => {
          ctx.logger.error(`dsh-login: the account page failed: ${error instanceof Error ? error.message : String(error)}`)
          if (!res.headersSent) json(res, 500, { error: 'internal error' })
          else res.end()
        })
        return
      }
      json(res, 404, { error: 'not found' })
    },
  })

  // The first request may be the handoff itself, and `decide` runs synchronously.
  void ensureSecret()
  ctx.effect(() => installServerGate(
    serverOf(ctx),
    decide,
    () => undefined,
    (req, res) => {
      if (decide(req).reason !== 'handoff') return false
      void handleHandoff(req, res)
      return true
    },
  ), 'dsh-login: instance gate')
  ctx.logger.info(`dsh-login: instance gate active; hub=${cfg.hubBase}; cidrs=${cfg.allowCidrs.join(',')}`)
}
