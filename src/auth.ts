/**
 * dsh-login — password hashing, session store, login rate limiter, and cookie
 * helpers. Self-contained node:crypto + node:fs implementation.
 *
 * Passwords never reach the account store in clear text: the table holds only
 * the scrypt verifier (N=16384, r=8, p=1, 16-byte random salt, 32-byte key).
 * Session tokens are stored hashed (sha256) on disk, so a persisted session file
 * does not reveal live tokens.
 *
 * @module @deepseek-ai/dsh-login/auth
 */
import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/** Name of the login gate's own session cookie (distinct from the GUI's). */
export const COOKIE_NAME = 'dsh_db_sess'

const KEYLEN = 32
const N = 16384
const R = 8
const P = 1

/**
 * Hash one password into the stored verifier form.
 * @param password - 8 to 128 characters.
 * @returns `scrypt$N$r$p$salt$hash`, both parts base64url.
 * @throws when the password length is outside 8-128 characters.
 */
export function hashPassword(password: string): string {
  if (password.length < 8 || password.length > 128) {
    throw new Error('password must be between 8 and 128 characters')
  }
  const salt = randomBytes(16)
  const hash = scryptSync(password, salt, KEYLEN, { N, r: R, p: P })
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64url')}$${hash.toString('base64url')}`
}

/**
 * Verify a password against a stored verifier.
 * @param password - the submitted password.
 * @param encoded - a stored verifier, or any text.
 * @returns true when the password matches; false for every malformed verifier.
 */
export function verifyPassword(password: string, encoded: unknown): boolean {
  if (typeof encoded !== 'string') return false
  const parts = encoded.split('$')
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false
  const n = Number(parts[1])
  const r = Number(parts[2])
  const p = Number(parts[3])
  if (!Number.isInteger(n) || !Number.isInteger(r) || !Number.isInteger(p)) return false
  if (n < 16384 || n > (1 << 20) || r < 1 || p < 1) return false
  const salt = Buffer.from(parts[4] ?? '', 'base64url')
  const expected = Buffer.from(parts[5] ?? '', 'base64url')
  if (salt.length < 16 || expected.length < 16) return false
  const actual = scryptSync(password, salt, expected.length, { N: n, r, p })
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

/**
 * Mint one fresh random session token; only its hash is persisted.
 * @returns the base64url token to hand to the client.
 */
export function newSessionToken(): string {
  return randomBytes(32).toString('base64url')
}

/** Store-side identity of one token. */
function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

/**
 * Parse a Cookie request header.
 * @param header - the raw header, or `undefined`.
 * @returns every cookie by name; malformed pairs are skipped.
 */
export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  if (typeof header !== 'string' || header.length === 0) return out
  for (const part of header.split(';')) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    const key = part.slice(0, idx).trim()
    const value = part.slice(idx + 1).trim()
    try {
      out[key] = decodeURIComponent(value)
    } catch {
      // A literal-value cookie the browser did not escape stays as sent.
      out[key] = value
    }
  }
  return out
}

/** Flags of one gate cookie beyond its lifetime. */
export interface CookieHeaderOptions {
  /** Whether the browser hides the cookie from page scripts; a gate cookie is always HttpOnly. */
  readonly httpOnly?: boolean
  /** The `SameSite` policy; the gate's cookies keep `Strict`. */
  readonly sameSite?: 'Strict' | 'Lax' | 'None'
  /** The cookie path. */
  readonly path?: string
}

/**
 * Render one `Set-Cookie` value.
 * @param name - cookie name.
 * @param value - cookie value; URI-encoded here.
 * @param lifetimeSec - `Max-Age` in seconds; omitted for a session cookie.
 * @param options - flags and path, defaulting to an HttpOnly, SameSite=Strict cookie on `/`.
 * @returns the header value.
 */
export function cookieHeader(
  name: string,
  value: string,
  lifetimeSec?: number,
  options: CookieHeaderOptions = {},
): string {
  const { httpOnly = true, sameSite = 'Strict', path = '/' } = options
  const maxAgeSec = lifetimeSec
  const bits = [`${name}=${encodeURIComponent(value)}`, `Path=${path}`, `SameSite=${sameSite}`]
  if (httpOnly) bits.push('HttpOnly')
  if (maxAgeSec !== undefined && Number.isFinite(maxAgeSec)) bits.push(`Max-Age=${Math.max(0, Math.floor(maxAgeSec))}`)
  return bits.join('; ')
}

/**
 * Render the `Set-Cookie` value that clears one cookie.
 * @param name - cookie name.
 * @returns the header value.
 */
export function clearCookieHeader(name: string): string {
  return `${name}=; Path=/; Max-Age=0; SameSite=Strict; HttpOnly`
}

/**
 * Whether an `Origin` header belongs to the request's authority.
 * @param origin - the Origin header, or `undefined` (a same-origin no-cors request sends none).
 * @param host - the Host header.
 * @returns true when the request is same-origin or carries no Origin.
 */
export function originMatchesHost(origin: string | undefined, host: string | undefined): boolean {
  if (typeof origin !== 'string' || origin.length === 0) return true
  if (typeof host !== 'string' || host.length === 0) return false
  try {
    return new URL(origin).host === host
  } catch {
    // An unparsable Origin is not this host.
    return false
  }
}

/** Per-peer failed-attempt limiter for the login and register endpoints. */
export class LoginLimiter {
  private readonly hits = new Map<string, { start: number; fails: number }>()

  constructor(
    private readonly windowMs = 15 * 60_000,
    private readonly maxFails = 10,
  ) {}

  /**
   * Whether the peer may try again now.
   * @param peer - peer address text.
   * @returns false once the peer exhausted this window's attempts.
   */
  allow(peer: string): boolean {
    const now = Date.now()
    const row = this.hits.get(peer)
    if (row === undefined || now - row.start >= this.windowMs) {
      this.hits.set(peer, { start: now, fails: 0 })
      return true
    }
    return row.fails < this.maxFails
  }

  /**
   * Record one failed attempt.
   * @param peer - peer address text.
   */
  fail(peer: string): void {
    const now = Date.now()
    const row = this.hits.get(peer)
    if (row === undefined || now - row.start >= this.windowMs) {
      this.hits.set(peer, { start: now, fails: 1 })
      return
    }
    row.fails += 1
  }

  /**
   * Forget a peer's failures.
   * @param peer - peer address text.
   */
  succeed(peer: string): void {
    this.hits.delete(peer)
  }
}

/** One stored session. */
export interface SessionRow {
  /** Expiry, milliseconds since the epoch. */
  readonly exp: number
  /** Account name. */
  readonly user?: string
}

/**
 * Token session store: in-memory map plus a 0600 JSON persistence file so
 * sessions survive a restart. Tokens are stored by sha256 hash.
 */
export class SessionStore {
  private readonly sessions = new Map<string, SessionRow>()

  constructor(
    private readonly ttlSec: number,
    private readonly persistPath: string | undefined,
  ) {
    this.load()
  }

  private load(): void {
    if (this.persistPath === undefined) return
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(this.persistPath, 'utf8'))
    } catch (error) {
      // A missing file is a fresh deployment; anything else is unreadable state.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw new Error(`dsh-login: session store ${this.persistPath} is unreadable: ${String(error)}`)
    }
    if (typeof parsed !== 'object' || parsed === null || !Array.isArray((parsed as { sessions?: unknown }).sessions)) return
    const now = Date.now()
    for (const row of (parsed as { sessions: unknown[] }).sessions) {
      if (typeof row !== 'object' || row === null) continue
      const { id, exp, user } = row as { id?: unknown; exp?: unknown; user?: unknown }
      if (typeof id !== 'string' || typeof exp !== 'number' || exp <= now) continue
      this.sessions.set(id, { exp, ...typeof user === 'string' ? { user } : {} })
    }
  }

  private save(): void {
    if (this.persistPath === undefined) return
    const now = Date.now()
    const sessions = [...this.sessions].flatMap(([id, row]) => (row.exp > now
      ? [{ id, exp: row.exp, ...row.user === undefined ? {} : { user: row.user } }]
      : []))
    mkdirSync(dirname(this.persistPath), { recursive: true })
    writeFileSync(this.persistPath, `${JSON.stringify({ version: 2, sessions }, null, 2)}\n`, { mode: 0o600 })
  }

  /**
   * Issue a session.
   * @param user - account name.
   * @returns the raw token; only its hash is stored.
   */
  issue(user: string): string {
    const token = newSessionToken()
    this.sessions.set(hashToken(token), { exp: Date.now() + this.ttlSec * 1000, user })
    this.save()
    return token
  }

  /**
   * Read a live session.
   * @param token - the raw cookie value.
   * @returns the session, or `undefined` when unknown or expired.
   */
  get(token: string | undefined): SessionRow | undefined {
    if (typeof token !== 'string' || token.length < 16) return undefined
    const id = hashToken(token)
    const row = this.sessions.get(id)
    if (row === undefined) return undefined
    if (row.exp <= Date.now()) {
      this.sessions.delete(id)
      this.save()
      return undefined
    }
    return row
  }

  /**
   * Revoke one session.
   * @param token - the raw cookie value.
   */
  drop(token: string | undefined): void {
    if (typeof token !== 'string') return
    this.sessions.delete(hashToken(token))
    this.save()
  }

  /**
   * Revoke every session issued to one account, so a rejected or deleted
   * account stops passing the gate on its next request.
   * @param user - the account name.
   */
  dropUser(user: string): void {
    let changed = false
    for (const [id, row] of this.sessions) {
      if (row.user !== user) continue
      this.sessions.delete(id)
      changed = true
    }
    if (changed) this.save()
  }
}

/** Header names that betray a forwarding proxy; the gate refuses them. */
export const PROXY_HEADER_NAMES: readonly string[] = [
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-forwarded-port',
  'x-real-ip',
  'forwarded',
  'via',
  'true-client-ip',
  'cf-connecting-ip',
  'x-cluster-client-ip',
]

/**
 * Which proxy headers a request carries.
 * @param headers - request headers by lowercase name.
 * @returns the present proxy header names.
 */
export function requestHasProxyHeaders(headers: Readonly<Record<string, string | string[] | undefined>>): string[] {
  return PROXY_HEADER_NAMES.filter((name) => {
    const value = headers[name]
    return value !== undefined && value !== ''
  })
}
