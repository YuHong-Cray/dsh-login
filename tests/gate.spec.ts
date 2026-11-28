/**
 * REAL-composition coverage: a test-only cordis.yml booted through the vendored
 * Loader mounts the webserver and this gate over it, and the assertions observe
 * the HTTP surface — first-run deployment, administrator bootstrap, the login
 * redirect, and the fallback that serves the app when the login cannot work.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import * as Login from '../src/index.ts'
import { enterRedirect, handoffTarget, instanceAuthority } from '../src/index.ts'
import { hashPassword } from '../src/auth.ts'
import { innerCookieName, mintHandoffToken } from '../src/inner.ts'
import { writeModelPolicy } from '../src/model-policy.ts'
import { SqliteStore } from '../src/store.ts'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** A deployment with no config yet: the gate deploys its own store. */
async function boot(home: string, secret?: string): Promise<Context> {
  mkdirSync(home, { recursive: true })
  const root = mkdtempSync(join(tmpdir(), 'dsh-login-'))
  roots.push(root)
  const configPath = join(root, 'cordis.yml')
  writeFileSync(configPath, [
    "- name: '@deepseek-ai/dsh-host-webserver'",
    '  config:',
    "    host: '127.0.0.1'",
    '    port: 0',
    '',
  ].join('\n'))
  // Modules are served by this test's table, so each row imports exactly the
  // package build under test; the runtime loader answers in-memory trees from
  // the repository instead, which cannot mount a package added to this checkout.
  const modules = new Map<string, unknown>([['@deepseek-ai/dsh-host-webserver', WebServer]])
  const ctx = new Context()
  ctx.baseUrl = pathToFileURL(root).href + '/'
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  ctx.loader.internal = {
    version: 'v2',
    async import(specifier: string) {
      const module = modules.get(specifier)
      if (module === undefined) throw new Error(`unexpected import ${specifier}`)
      return module
    },
    register() {},
    load() { throw new Error('the test loader serves modules from its table only') },
    resolveSync() { throw new Error('the test loader serves modules from its table only') },
    getOrCreateModuleJob() { throw new Error('the test loader serves modules from its table only') },
    get loadCache() { return new Map() },
  } as never
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
  await ctx.loader.await()
  // The webserver provides the gate's two services before it binds; the gate
  // row itself mounts directly over it.
  ctx.provide('credentials', {
    readRecord: async () => (secret === undefined ? undefined : { kind: 'grant', payload: { version: 1, secret } }),
    readRecordSync: () => undefined,
  })
  const fiber = ctx.plugin(Login)
  await ctx.loader.await()
  for (let i = 0; i < 50 && ctx.webServer.port === undefined; i += 1) await new Promise(resolve => setTimeout(resolve, 100))
  await fiber
  return ctx
}

/** Wait until the gate's own routes answer. */
async function waitFor(port: number, path: string): Promise<Response> {
  const deadline = Date.now() + 10_000
  for (;;) {
    try {
      const response = await fetch(`http://127.0.0.1:${String(port)}${path}`, { redirect: 'manual' })
      return response
    } catch (error) {
      if (Date.now() > deadline) throw error
      await new Promise(resolve => setTimeout(resolve, 100))
    }
  }
}

/** Submit one gate form through the JSON protocol the login page uses. */
async function post(port: number, path: string, body: Record<string, string>): Promise<Response> {
  return fetch(`http://127.0.0.1:${String(port)}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-dsh-login-json': '1',
      origin: `http://127.0.0.1:${String(port)}`,
    },
    body: JSON.stringify(body),
    redirect: 'manual',
  })
}

/** Read the deployment config the gate wrote. */
function deployment(home: string): { adminUsers?: string[] } {
  return JSON.parse(readFileSync(join(home, 'dsh-login.json'), 'utf8')) as { adminUsers?: string[] }
}

/** The gate session cookie from a response that just signed somebody in. */
function gateCookieOf(response: Response): string {
  const set = response.headers.getSetCookie().find(value => value.startsWith('dsh_db_sess='))
  return set?.split(';')[0] ?? ''
}

/** Read the administrator console as one signed-in account. */
async function readConsole(port: number, cookie: string): Promise<Response> {
  return fetch(`http://127.0.0.1:${String(port)}/dsh-login/users`, {
    headers: { cookie },
    redirect: 'manual',
  })
}

/** Submit one console action as one signed-in account. */
async function submitConsole(port: number, cookie: string, fields: Record<string, string>): Promise<Response> {
  return fetch(`http://127.0.0.1:${String(port)}/dsh-login/users`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      origin: `http://127.0.0.1:${String(port)}`,
      cookie,
    },
    body: new URLSearchParams(fields).toString(),
    redirect: 'manual',
  })
}

describe('login gate deployment', () => {
  it('deploys a local account store on first run and asks for the administrator', { timeout: 60_000 }, async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-login-home-'))
    roots.push(home)
    process.env['DSH_HOME'] = home
    const ctx = await boot(home)
    try {
      const port = ctx.webServer.port
      expect(port).toBeTypeOf('number')
      expect(ctx.webServer.httpServer()).toBeDefined()
      // The default config and the SQLite store were written by the gate.
      const config = JSON.parse(readFileSync(join(home, 'dsh-login.json'), 'utf8')) as { adminUsers?: unknown }
      expect(Array.isArray(config.adminUsers)).toBe(true)
      expect(readFileSync(join(home, 'dsh-login-accounts.sqlite')).byteLength).toBeGreaterThan(0)

      const page = await waitFor(port ?? 0, '/dsh-login/login')
      expect(page.status).toBe(200)
      const body = await page.text()
      expect(body).toContain('首次启动')
      expect(body).toContain('data-tab="register"')

      // An unauthenticated page request is redirected to the gate.
      const redirected = await waitFor(port ?? 0, '/')
      expect(redirected.status).toBe(302)
      expect(redirected.headers.get('location')).toContain('/dsh-login/login')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('falls back to serving the app when the account store is unreachable', { timeout: 60_000 }, async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-login-home-'))
    roots.push(home)
    process.env['DSH_HOME'] = home
    // A MySQL deployment with no server: the store cannot open, so the
    // administrator login cannot work.
    writeFileSync(join(home, 'dsh-login.json'), JSON.stringify({
      db: { driver: 'mysql', host: '127.0.0.1', port: 1, user: 'nobody', password: '', database: 'none', table: 'dsh_login' },
      adminUsers: ['root-admin'],
    }))
    const ctx = await boot(home)
    try {
      const port = ctx.webServer.port ?? 0
      const health = await waitFor(port, '/dsh-login/health')
      const status = await health.json() as { fallback?: boolean; db?: string }
      expect(status.db).toBe('down')
      expect(status.fallback).toBe(true)
      // The app is served without the gate: the index is reachable.
      const index = await waitFor(port, '/')
      expect(index.status).not.toBe(302)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})

describe('administrator bootstrap', () => {
  it('records the first registration as the administrator and signs it into the hub', { timeout: 60_000 }, async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-login-home-'))
    roots.push(home)
    process.env['DSH_HOME'] = home
    const instances = join(home, 'instances')
    writeFileSync(join(home, 'dsh-login.json'), JSON.stringify({
      instances: { root: instances, portBase: 4310 },
    }))
    const secret = Buffer.alloc(32, 5).toString('base64url')
    const ctx = await boot(home, secret)
    try {
      const port = ctx.webServer.port ?? 0
      const registered = await post(port, '/dsh-login/register', {
        username: 'boss', password: 'password1', password2: 'password1',
      })
      expect(registered.status).toBe(200)
      expect(await registered.json()).toMatchObject({ ok: true, target: '/' })
      const cookies = registered.headers.getSetCookie().join(';')
      // The hub path mints both the gate session and the GUI browser session,
      // so the app itself is entered without a per-user handoff.
      expect(cookies).toContain('dsh_db_sess=')
      expect(cookies).toContain('dsh-auth-')
      // The bootstrap promise is durable: the name is deployment configuration,
      // which is what later sign-ins read. Every other field stays exactly as
      // the operator wrote it, rather than being expanded from the defaults.
      expect(deployment(home).adminUsers).toEqual(['boss'])
      const written = JSON.parse(readFileSync(join(home, 'dsh-login.json'), 'utf8')) as {
        mode?: unknown
        instance?: unknown
        instances?: { root?: string }
      }
      expect(written.mode).toBeUndefined()
      expect(written.instance).toBeUndefined()
      expect(written.instances?.root).toBe(instances)

      const login = await post(port, '/dsh-login/login', { username: 'boss', password: 'password1' })
      expect(login.status).toBe(200)
      expect(await login.json()).toMatchObject({ ok: true, target: '/' })
      // No per-user instance was ever provisioned for the administrator. On a
      // host that cannot isolate users the old path hung here in port scanning
      // and profile installation; registration never entered the app.
      expect(existsSync(join(instances, 'boss'))).toBe(false)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('adopts the earliest approved account when a store has no configured administrator', { timeout: 60_000 }, async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-login-home-'))
    roots.push(home)
    process.env['DSH_HOME'] = home
    const store = new SqliteStore(join(home, 'dsh-login-accounts.sqlite'), 'dsh_login')
    try {
      await store.ensureTable()
      await store.register('alpha', hashPassword('password1'), 'approved')
      await store.register('beta', hashPassword('password1'), 'pending')
    } finally {
      store.close()
    }
    // A deployment registered before the bootstrap name was persisted: the
    // account exists and is approved, but `adminUsers` is empty.
    writeFileSync(join(home, 'dsh-login.json'), JSON.stringify({
      adminUsers: [],
      instances: { root: join(home, 'instances'), portBase: 4311 },
    }))
    const secret = Buffer.alloc(32, 6).toString('base64url')
    const ctx = await boot(home, secret)
    try {
      const port = ctx.webServer.port ?? 0
      const deadline = Date.now() + 10_000
      while (deployment(home).adminUsers?.length !== 1 && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      expect(deployment(home).adminUsers).toEqual(['alpha'])

      const login = await post(port, '/dsh-login/login', { username: 'alpha', password: 'password1' })
      expect(login.status).toBe(200)
      expect(await login.json()).toMatchObject({ ok: true, target: '/' })
      // The adopted administrator is the only account with hub access; the
      // pending account still waits for approval.
      const pending = await post(port, '/dsh-login/login', { username: 'beta', password: 'password1' })
      expect(pending.status).toBe(403)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('reports why a regular user has no instance instead of waiting for provisioning', { timeout: 60_000 }, async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-login-home-'))
    roots.push(home)
    process.env['DSH_HOME'] = home
    const instances = join(home, 'instances')
    writeFileSync(join(home, 'dsh-login.json'), JSON.stringify({
      instances: { root: instances, portBase: 4312 },
    }))
    const secret = Buffer.alloc(32, 7).toString('base64url')
    const ctx = await boot(home, secret)
    try {
      const port = ctx.webServer.port ?? 0
      const registered = await post(port, '/dsh-login/register', {
        username: 'boss', password: 'password1', password2: 'password1',
      })
      expect(registered.status).toBe(200)
      const worker = await post(port, '/dsh-login/register', {
        username: 'worker', password: 'password1', password2: 'password1',
      })
      expect(await worker.json()).toMatchObject({ ok: true, pending: true })
      // Approve the account directly in the store, then sign in.
      const store = new SqliteStore(join(home, 'dsh-login-accounts.sqlite'), 'dsh_login')
      try {
        await store.setStatus('worker', 'approved')
      } finally {
        store.close()
      }

      const started = Date.now()
      const login = await post(port, '/dsh-login/login', { username: 'worker', password: 'password1' })
      const body = await login.json() as { error?: string }
      expect(login.status).toBe(503)
      expect(body.error).toContain('独立环境准备失败')
      if (process.platform === 'win32') expect(body.error).toContain('POSIX accounts')
      // The old path scanned ports and installed a profile before reporting
      // that this host can never isolate a user; a sign-in must not wait for it.
      expect(Date.now() - started).toBeLessThan(15_000)
      expect(existsSync(join(instances, 'worker', 'instance.json'))).toBe(false)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})

describe('instance enter route', () => {
  it('carries the requested hub path as next', () => {
    const request = (url: string): IncomingMessage => ({ url }) as IncomingMessage
    expect(enterRedirect(request('/settings?tab=models')))
      .toBe('/dsh-login/enter?next=%2Fsettings%3Ftab%3Dmodels')
    expect(enterRedirect(request('/'))).toBe('/dsh-login/enter?next=%2F')
    // Protocol-relative input parses to the root, never to another host.
    expect(enterRedirect(request('//evil.example/'))).toBe('/dsh-login/enter?next=%2F')
    expect(enterRedirect(request(`/${'x'.repeat(600)}`))).toBe('/dsh-login/enter')
  })

  it('sends an administrator to the hub and an anonymous visitor to the login page', { timeout: 60_000 }, async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-login-home-'))
    roots.push(home)
    process.env['DSH_HOME'] = home
    const secret = Buffer.alloc(32, 10).toString('base64url')
    const ctx = await boot(home, secret)
    try {
      const port = ctx.webServer.port ?? 0
      const admin = await post(port, '/dsh-login/register', {
        username: 'boss', password: 'password1', password2: 'password1',
      })
      const adminCookie = gateCookieOf(admin)
      const enter = await fetch(`http://127.0.0.1:${String(port)}/dsh-login/enter`, {
        headers: { cookie: adminCookie },
        redirect: 'manual',
      })
      expect(enter.status).toBe(302)
      expect(enter.headers.get('location')).toBe('/')

      const anonymous = await fetch(`http://127.0.0.1:${String(port)}/dsh-login/enter`, { redirect: 'manual' })
      expect(anonymous.status).toBe(302)
      expect(anonymous.headers.get('location')).toContain('/dsh-login/login')
    } finally {
      await ctx.fiber.dispose()
    }
  })
})

describe('user management console', () => {
  it('lists accounts and approves a pending registration', { timeout: 60_000 }, async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-login-home-'))
    roots.push(home)
    process.env['DSH_HOME'] = home
    writeFileSync(join(home, 'dsh-login.json'), JSON.stringify({
      instances: { root: join(home, 'instances'), portBase: 4313 },
    }))
    const secret = Buffer.alloc(32, 8).toString('base64url')
    const ctx = await boot(home, secret)
    try {
      const port = ctx.webServer.port ?? 0
      const admin = await post(port, '/dsh-login/register', {
        username: 'boss', password: 'password1', password2: 'password1',
      })
      expect(admin.status).toBe(200)
      const adminCookie = gateCookieOf(admin)
      expect(adminCookie).not.toBe('')
      const worker = await post(port, '/dsh-login/register', {
        username: 'worker', password: 'password1', password2: 'password1',
      })
      expect(await worker.json()).toMatchObject({ ok: true, pending: true })

      const listed = await readConsole(port, adminCookie)
      expect(listed.status).toBe(200)
      const before = await listed.text()
      expect(before).toContain('用户管理')
      expect(before).toContain('boss')
      expect(before).toContain('worker')
      expect(before).toContain('待审批')

      const approved = await submitConsole(port, adminCookie, { action: 'approve', username: 'worker' })
      expect(approved.status).toBe(303)
      expect(approved.headers.get('location')).toContain('/dsh-login/users?notice=')
      const store = new SqliteStore(join(home, 'dsh-login-accounts.sqlite'), 'dsh_login')
      try {
        expect((await store.findByUsername('worker'))?.status).toBe('approved')
      } finally {
        store.close()
      }
      expect(await (await readConsole(port, adminCookie)).text()).toContain('已批准')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('toggles self-service models and mirrors the policy', { timeout: 60_000 }, async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-login-home-'))
    roots.push(home)
    process.env['DSH_HOME'] = home
    const instances = join(home, 'instances')
    writeFileSync(join(home, 'dsh-login.json'), JSON.stringify({
      instances: { root: instances, portBase: 4315 },
    }))
    const secret = Buffer.alloc(32, 11).toString('base64url')
    const ctx = await boot(home, secret)
    try {
      const port = ctx.webServer.port ?? 0
      const admin = await post(port, '/dsh-login/register', {
        username: 'boss', password: 'password1', password2: 'password1',
      })
      const adminCookie = gateCookieOf(admin)
      await post(port, '/dsh-login/register', {
        username: 'worker', password: 'password1', password2: 'password1',
      })
      const allowed = await submitConsole(port, adminCookie, { action: 'allow-models', username: 'worker' })
      expect(allowed.status).toBe(303)
      const store = new SqliteStore(join(home, 'dsh-login-accounts.sqlite'), 'dsh_login')
      try {
        expect((await store.findByUsername('worker'))?.model_self_service).toBe(1)
      } finally {
        store.close()
      }
      expect(JSON.parse(readFileSync(join(instances, 'worker', 'dsh-login-model-policy.json'), 'utf8')))
        .toMatchObject({ allowSelfService: true })
      expect(await (await readConsole(port, adminCookie)).text()).toContain('已允许')

      const denied = await submitConsole(port, adminCookie, { action: 'deny-models', username: 'worker' })
      expect(denied.status).toBe(303)
      expect(JSON.parse(readFileSync(join(instances, 'worker', 'dsh-login-model-policy.json'), 'utf8')))
        .toMatchObject({ allowSelfService: false })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('requires an administrator, refuses self-removal, and deletes an account', { timeout: 60_000 }, async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-login-home-'))
    roots.push(home)
    process.env['DSH_HOME'] = home
    writeFileSync(join(home, 'dsh-login.json'), JSON.stringify({
      instances: { root: join(home, 'instances'), portBase: 4314 },
    }))
    const secret = Buffer.alloc(32, 9).toString('base64url')
    const ctx = await boot(home, secret)
    try {
      const port = ctx.webServer.port ?? 0
      const admin = await post(port, '/dsh-login/register', {
        username: 'boss', password: 'password1', password2: 'password1',
      })
      const adminCookie = gateCookieOf(admin)

      const anonymous = await readConsole(port, '')
      expect(anonymous.status).toBe(302)
      expect(anonymous.headers.get('location')).toContain('/dsh-login/login')

      const selfDelete = await submitConsole(port, adminCookie, { action: 'delete', username: 'boss' })
      expect(selfDelete.status).toBe(400)
      expect(await selfDelete.json()).toMatchObject({ error: '不能对当前登录的管理员账号执行该操作' })

      await post(port, '/dsh-login/register', {
        username: 'worker', password: 'password1', password2: 'password1',
      })
      const deleted = await submitConsole(port, adminCookie, { action: 'delete', username: 'worker' })
      expect(deleted.status).toBe(303)
      const store = new SqliteStore(join(home, 'dsh-login-accounts.sqlite'), 'dsh_login')
      try {
        expect(await store.findByUsername('worker')).toBeUndefined()
        expect(await store.findByUsername('boss')).toBeDefined()
      } finally {
        store.close()
      }
      expect(await (await readConsole(port, adminCookie)).text()).not.toContain('worker')
    } finally {
      await ctx.fiber.dispose()
    }
  })
})

describe('instance handoff', () => {
  it('targets the address the instances bind for a relative return path', () => {
    // The hub and every per-user instance share one address. Building the
    // target from the request's Host header, or from a fresh LAN probe, sends
    // the browser to a port where the instance is not listening — the login
    // dead end this pins.
    const authority = instanceAuthority('127.0.0.1', 3113)
    expect(handoffTarget(authority, '/')).toBe('http://127.0.0.1:3113/')
    expect(handoffTarget(authority, '/settings?tab=models')).toBe('http://127.0.0.1:3113/settings?tab=models')
    expect(handoffTarget(authority, '')).toBe('http://127.0.0.1:3113/')
  })

  it('keeps an absolute return path on its own origin and drops a stale handoff', () => {
    const authority = instanceAuthority('127.0.0.1', 3113)
    expect(handoffTarget(authority, 'http://127.0.0.1:3113/chat?handoff=old')).toBe('http://127.0.0.1:3113/chat')
    expect(handoffTarget(authority, 'https://dsh.example/session')).toBe('https://dsh.example/session')
  })
})

describe('instance gate', () => {
  it('accepts a hub handoff and keeps the visitor signed in', { timeout: 60_000 }, async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-login-home-'))
    roots.push(home)
    process.env['DSH_HOME'] = home
    const secret = Buffer.alloc(32, 7).toString('base64url')
    // An instance-mode deployment: no store, and the hub's handoff is the only
    // credential. Without the signing secret every token is rejected and the
    // visitor loops back to the hub login page.
    writeFileSync(join(home, 'dsh-login.json'), JSON.stringify({
      instance: true, port: 0, hubBase: 'http://127.0.0.1:3080/', handoffTtlSec: 600,
    }))
    const ctx = await boot(home, secret)
    try {
      const port = ctx.webServer.port ?? 0
      const authority = `127.0.0.1:${String(port)}`
      const handoff = mintHandoffToken(Buffer.from(secret, 'base64url'), authority, 600)
      const response = await waitFor(port, `/?handoff=${encodeURIComponent(handoff.value)}`)
      expect(response.status).toBe(303)
      const cookie = response.headers.getSetCookie().join(';')
      expect(cookie).toContain(innerCookieName(authority))
      // The issued cookie now passes the gate on its own.
      const page = await fetch(`http://127.0.0.1:${String(port)}/`, {
        redirect: 'manual', headers: { cookie: cookie.split(';')[0] ?? '' },
      })
      expect(page.status).not.toBe(303)
    } finally {
      await ctx.fiber.dispose()
    }
  })
  it('closes the models page until the administrator allows it', { timeout: 60_000 }, async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-login-home-'))
    roots.push(home)
    process.env['DSH_HOME'] = home
    const secret = Buffer.alloc(32, 12).toString('base64url')
    writeFileSync(join(home, 'dsh-login.json'), JSON.stringify({
      instance: true, port: 0, hubBase: 'http://127.0.0.1:3080/', handoffTtlSec: 600,
    }))
    const ctx = await boot(home, secret)
    try {
      const port = ctx.webServer.port ?? 0
      const authority = `127.0.0.1:${String(port)}`
      const handoff = mintHandoffToken(Buffer.from(secret, 'base64url'), authority, 600)
      const response = await waitFor(port, `/?handoff=${encodeURIComponent(handoff.value)}`)
      expect(response.status).toBe(303)
      const cookie = response.headers.getSetCookie().join(';').split(';')[0] ?? ''
      const request = (path: string): Promise<Response> =>
        fetch(`http://127.0.0.1:${String(port)}${path}`, { headers: { cookie }, redirect: 'manual' })

      const closed = await request('/dsh-login/models')
      expect(closed.status).toBe(403)
      expect(await closed.text()).toContain('管理员尚未允许')

      // The hub mirrors the administrator's decision into the instance home.
      await writeModelPolicy(home, true)
      const opened = await request('/dsh-login/models')
      expect(opened.status).toBe(200)
      const openedHtml = await opened.text()
      expect(openedHtml).toContain('我的模型')
      expect(openedHtml).toContain('添加模型提供方')
      // No /api is mounted in this test composition, so the read degrades to a
      // banner while the form stays usable.
      expect(openedHtml).toContain('读取当前模型配置失败')

      const account = await request('/dsh-login/account')
      expect(account.status).toBe(200)
      const accountHtml = await account.text()
      expect(accountHtml).toContain('账户中心')
      expect(accountHtml).toContain('已允许')
    } finally {
      await ctx.fiber.dispose()
    }
  })
})

describe('admission helpers', () => {
  it('accepts a CIDR list that covers private space', async () => {
    const { parseCidrList, ipv4InCidrs } = await import('../src/cidr.ts')
    const cidrs = parseCidrList(['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'])
    expect(ipv4InCidrs('172.19.1.100', cidrs)).toBe(true)
    expect(ipv4InCidrs('8.8.8.8', cidrs)).toBe(false)
  })
})
