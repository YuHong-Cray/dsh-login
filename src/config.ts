/**
 * dsh-login — deployment configuration (`$DSH_HOME/dsh-login.json`).
 *
 * Two deployment modes share this code base, selected by the file:
 *
 *   hub      (default) — the login surface on the operator's dsh web. Carries
 *            the account-store settings, the network/session policy, the
 *            administrator names, and the per-user instance settings. On a
 *            successful login a regular user is handed off to their own
 *            dedicated dsh web instance.
 *
 *   instance — one dedicated per-user dsh web. No account store and no session
 *            file: it accepts a short-lived handoff token from the hub to issue
 *            the browser cookie, then serves as the network gate for that
 *            user's environment. The hub writes each instance's
 *            `dsh-login.json` in this form.
 *
 * The config is deployment-local state: a 0600 file inside the Harness home,
 * never part of the package source.
 *
 * An absent file is not an error: {@link loadLoginConfig} writes a fresh default
 * file and reports that it did, which is what makes a first run deploy its own
 * account store.
 *
 * The account store needs no external database. `db` selects it:
 *
 *   absent / no MySQL fields → the built-in SQLite file under DSH_HOME, created
 *       on first use (see `store.ts`), so a bare `dsh-login.json` with just the
 *       network policy is a complete deployment.
 *   db.host + db.user + db.database → MySQL, the shared/enterprise table.
 *   db.driver 'mysql' | 'sqlite'    → pin the backend explicitly.
 *
 * A half-configured MySQL block (any one of host/user/database present) is a
 * hard error rather than a silent fallback: switching to SQLite there would
 * split the accounts away from the shared table the operator was trying to
 * reach, and the first login would look like a missing account.
 *
 * @module @deepseek-ai/dsh-login/config
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'

/** Default CIDR allowlist of a fresh deployment: private IPv4 space and CGNAT. */
export const DEFAULT_ALLOW_CIDRS: readonly string[] = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10']

/** Days a login session stays valid. */
export const DEFAULT_SESSION_TTL_SEC = 7 * 24 * 3600

/** Default file name of the built-in account store inside the Harness home. */
const SQLITE_DEFAULT_FILE = 'dsh-login-accounts.sqlite'

/** Where the account store lives and how it is reached. */
export type StoreConfig =
  | { readonly driver: 'sqlite'; readonly file: string; readonly table: string }
  | {
    readonly driver: 'mysql'
    readonly host: string
    readonly port: number
    readonly user: string
    readonly password: string
    readonly database: string
    readonly table: string
  }

/** Per-user instance provisioning settings (hub mode). */
export interface InstanceSettings {
  readonly root: string
  readonly portBase: number
  readonly checkout: string
  readonly hubBase: string
  readonly isolation: 'uid' | 'none'
  readonly osUserPrefix: string
  readonly maxOldSpaceMb: number
  readonly nprocLimit: number
  readonly extraDependencies: Record<string, string>
  readonly extraBundles: string[]
}

/** A normalized hub-mode configuration. */
export interface HubConfig {
  readonly mode: 'hub'
  readonly instance: false
  readonly db: StoreConfig
  readonly allowCidrs: string[]
  readonly rejectProxyHeaders: boolean
  readonly sessionTtlSec: number
  readonly register: 'open' | 'disabled'
  readonly requireApproval: boolean
  readonly adminUsers: string[]
  readonly instances: InstanceSettings
  /**
   * When the administrator login cannot work — no administrator account, or
   * the login gate cannot resolve the account store — this deployment falls back
   * to serving the application without the login gate. `true` disables the
   * fallback, and the gate keeps asking for a login.
   */
  readonly disableFallback?: boolean
}

/** A normalized instance-mode configuration. */
export interface InstanceConfig {
  readonly mode: 'instance'
  readonly instance: true
  readonly port: number
  readonly hubBase: string
  readonly handoffTtlSec: number
  readonly allowCidrs: string[]
  readonly rejectProxyHeaders: boolean
}

/** One deployment's normalized configuration. */
export type LoginConfig = HubConfig | InstanceConfig

/** Default per-user instance settings. */
export const DEFAULT_INSTANCES: InstanceSettings = {
  root: '/srv/dsh-users',
  portBase: 3100,
  /**
   * The checkout that owns `apps/cli`, read only for the tsx loader and tsconfig
   * of a source-plane hub. It defaults to the directory this package was
   * compiled in — the checkout for a source run, and the build machine's path in
   * a published bundle. An artifact-plane hub needs no value here: an instance
   * mirrors the CLI entry the hub is already running.
   */
  checkout: resolve(import.meta.dirname, '..', '..', '..', '..'),
  hubBase: '',
  isolation: 'uid',
  osUserPrefix: 'dsh-',
  maxOldSpaceMb: 1536,
  nprocLimit: 512,
  extraDependencies: {},
  extraBundles: [],
}

/** Handoff token lifetime issued by the hub. */
export const DEFAULT_HANDOFF_TTL_SEC = 10 * 60

/** File name of the deployment config inside the Harness home. */
export const CONFIG_FILE = 'dsh-login.json'

/** Usernames accepted by registration, the CLI, and `adminUsers`. */
export const USERNAME_PATTERN = /^[\u4e00-\u9fff\u3400-\u4dbfA-Za-z0-9._-]+$/

/**
 * The deployment config file inside one Harness home.
 * @param dshHome - the Harness home directory.
 * @returns the absolute path of the deployment config.
 */
export function configPath(dshHome: string): string {
  return join(dshHome, CONFIG_FILE)
}

/**
 * A fresh hub deployment's config: no administrators, the built-in SQLite store.
 * @returns the config object {@link loadLoginConfig} writes on a first run.
 */
export function defaultConfig(): Record<string, unknown> {
  return {
    db: { table: 'dsh_login' },
    allowCidrs: [...DEFAULT_ALLOW_CIDRS],
    rejectProxyHeaders: true,
    sessionTtlSec: DEFAULT_SESSION_TTL_SEC,
    register: 'open',
    requireApproval: true,
    adminUsers: [],
    instances: {
      root: DEFAULT_INSTANCES.root,
      portBase: DEFAULT_INSTANCES.portBase,
      checkout: DEFAULT_INSTANCES.checkout,
      isolation: DEFAULT_INSTANCES.isolation,
    },
  }
}

/**
 * What {@link loadLoginConfig} did with the file.
 * A `created` result is a deployment that just provisioned its own account
 * store and has no account yet, so the caller asks the user to register one.
 */
export type ConfigLoad =
  | { readonly kind: 'loaded'; readonly config: LoginConfig }
  | { readonly kind: 'created'; readonly config: HubConfig; readonly path: string }

/**
 * Strip a UTF-8 byte-order mark from file text.
 *
 * `JSON.parse` rejects a leading BOM, and the common Windows editors (Notepad,
 * `Set-Content -Encoding utf8` on Windows PowerShell) write one. The mark is
 * an encoding artifact, not deployment content, so it is removed before
 * parsing; otherwise a hand-edited config silently stops the gate from
 * mounting and the app is served without a login page.
 * @param text - the file text.
 * @returns the text without a leading BOM.
 */
function withoutBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

/**
 * Read the deployment config, writing a fresh default file when absent.
 * @param dshHome - the Harness home directory.
 * @returns the normalized config and whether this call created the file.
 * @throws when the file is unreadable, not JSON, or invalid.
 */
export function loadLoginConfig(dshHome: string): ConfigLoad {
  const path = configPath(dshHome)
  if (!existsSync(path)) {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, `${JSON.stringify(defaultConfig(), null, 2)}\n`, { mode: 0o600 })
    return { kind: 'created', config: normalizeLoginConfig(defaultConfig(), dshHome) as HubConfig, path }
  }
  const raw = withoutBom(readFileSync(path, 'utf8'))
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(`dsh-login: ${path} is not valid JSON: ${String((error as Error).message)}`)
  }
  return { kind: 'loaded', config: normalizeLoginConfig(parsed, dshHome) }
}

/**
 * Write a fresh config file (0600).
 * @param dshHome - the Harness home directory.
 * @param config - the deployment values.
 * @returns the normalized config that was written.
 */
export function saveLoginConfig(dshHome: string, config: unknown): LoginConfig {
  const normalized = normalizeLoginConfig(config, dshHome)
  const path = configPath(dshHome)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify(normalized, null, 2)}\n`, { mode: 0o600 })
  return normalized
}

/** @param value - any JSON value. @returns whether it is a plain object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Add one name to the deployment file's administrator list, preserving every
 * other field exactly as the operator wrote it.
 *
 * The file is small and already validated by {@link loadLoginConfig}; writing
 * it back through normalization would expand every default into an explicit
 * value, which would pin this version's defaults (including a compiled-in
 * `instances.checkout`) into the deployment.
 * @param dshHome - the Harness home directory.
 * @param username - the administrator account name.
 * @returns the administrator list now recorded.
 * @throws when the file cannot be read or written, or no longer parses as a JSON object.
 */
export function recordAdministrator(dshHome: string, username: string): string[] {
  const path = configPath(dshHome)
  let parsed: unknown
  try {
    parsed = JSON.parse(withoutBom(readFileSync(path, 'utf8')))
  } catch (error) {
    throw new Error(`dsh-login: cannot record an administrator in ${path}: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!isRecord(parsed)) throw new Error(`dsh-login: ${path} is not a JSON object; cannot record an administrator`)
  const current = Array.isArray(parsed['adminUsers']) ? parsed['adminUsers'].map(String) : []
  if (current.includes(username)) return current
  const next = [...current, username]
  parsed['adminUsers'] = next
  // A small config still deserves one atomic publish: a crash mid-write would
  // leave the deployment unloadable, and this write is the proof that the
  // account may sign in to the hub.
  const temp = `${path}.${String(process.pid)}.tmp`
  try {
    writeFileSync(temp, `${JSON.stringify(parsed, null, 2)}\n`, { mode: 0o600 })
    renameSync(temp, path)
  } catch (error) {
    rmSync(temp, { force: true })
    throw new Error(`dsh-login: cannot write ${path}: ${error instanceof Error ? error.message : String(error)}`)
  }
  return next
}

/**
 * Resolve which account store this deployment uses.
 * @param input - the raw `db` value (absent = `{}`).
 * @param dshHome - Harness home for the default SQLite path.
 * @returns the normalized store config.
 * @throws on an invalid table name, driver, path, port, or half-configured MySQL block.
 */
export function normalizeDb(input: unknown, dshHome: string): StoreConfig {
  const db = isRecord(input) ? input : {}
  const table = typeof db['table'] === 'string' && db['table'] !== '' ? db['table'] : 'dsh_login'
  // The identifier is interpolated into SQL; this character set is the guard.
  if (!/^[A-Za-z0-9_-]+$/.test(table)) {
    throw new Error(`dsh-login: db.table must match ^[A-Za-z0-9_-]+$ (got ${JSON.stringify(table)})`)
  }
  const driver = db['driver'] === undefined ? 'auto' : String(db['driver'])
  if (driver !== 'auto' && driver !== 'mysql' && driver !== 'sqlite') {
    throw new Error(`dsh-login: db.driver must be "mysql", "sqlite" or "auto" (got ${JSON.stringify(db['driver'])})`)
  }
  const host = typeof db['host'] === 'string' ? db['host'].trim() : ''
  const user = typeof db['user'] === 'string' ? db['user'] : ''
  const database = typeof db['database'] === 'string' ? db['database'] : ''
  const mysqlConfigured = host !== '' || user !== '' || database !== ''
  if (driver === 'sqlite' || (driver === 'auto' && !mysqlConfigured)) {
    const file = typeof db['file'] === 'string' ? db['file'].trim() : ''
    if (file !== '' && !isAbsolute(file)) {
      throw new Error(`dsh-login: db.file must be an absolute path (got ${JSON.stringify(db['file'])})`)
    }
    return { driver: 'sqlite', file: file === '' ? join(resolve(dshHome), SQLITE_DEFAULT_FILE) : file, table }
  }
  if (host === '' || user === '' || database === '') {
    throw new Error(
      'dsh-login: db.host, db.user and db.database are required once the MySQL backend is selected '
      + `(db.driver=${driver}); set db.driver to "sqlite" — or drop the db block — to use the built-in SQLite account store`,
    )
  }
  const port = db['port'] === undefined ? 3306 : Number(db['port'])
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`dsh-login: db.port must be an integer 1-65535 (got ${JSON.stringify(db['port'])})`)
  }
  const password = db['password'] === undefined ? '' : db['password']
  if (typeof password !== 'string') throw new Error('dsh-login: db.password must be a string')
  return { driver: 'mysql', host, port, user, password, database, table }
}

/**
 * Validate one parsed config object and fill defaults.
 * @param input - the raw parsed JSON.
 * @param dshHome - the Harness home, used to resolve the default store path.
 * @returns the normalized config.
 * @throws on any invalid field; a misconfigured gate never guesses.
 */
export function normalizeLoginConfig(input: unknown, dshHome: string): LoginConfig {
  if (!isRecord(input)) throw new Error('dsh-login: config must be a JSON object')
  if (input['instance'] === true) return normalizeInstance(input)
  if (input['instance'] !== undefined && input['instance'] !== false) {
    throw new Error('dsh-login: "instance" must be true in instance mode; omit it for hub mode')
  }
  return normalizeHub(input, dshHome)
}

/** @param value - raw allowCidrs. @returns the configured list, or the default. */
function readCidrs(value: unknown): string[] {
  if (Array.isArray(value) && value.length > 0) return value.map(String)
  return [...DEFAULT_ALLOW_CIDRS]
}

/** @param input - the parsed config. @returns the instance-mode config. */
function normalizeInstance(input: Record<string, unknown>): InstanceConfig {
  const port = input['port'] === undefined ? 0 : Number(input['port'])
  if (port !== 0 && (!Number.isInteger(port) || port < 1024 || port > 65000)) {
    throw new Error('dsh-login: port must be an integer between 1024 and 65000 (or 0 = unknown)')
  }
  const handoffTtlSec = input['handoffTtlSec'] === undefined ? DEFAULT_HANDOFF_TTL_SEC : Number(input['handoffTtlSec'])
  if (!Number.isInteger(handoffTtlSec) || handoffTtlSec < 30 || handoffTtlSec > 900) {
    throw new Error('dsh-login: handoffTtlSec must be an integer between 30 and 900')
  }
  return {
    mode: 'instance',
    instance: true,
    port,
    hubBase: readUrl(input['hubBase'], 'hubBase'),
    handoffTtlSec,
    allowCidrs: readCidrs(input['allowCidrs']),
    rejectProxyHeaders: input['rejectProxyHeaders'] === undefined ? true : Boolean(input['rejectProxyHeaders']),
  }
}

/** @param input - the parsed config. @param dshHome - the Harness home. @returns the hub-mode config. */
function normalizeHub(input: Record<string, unknown>, dshHome: string): HubConfig {
  const sessionTtlSec = input['sessionTtlSec'] === undefined ? DEFAULT_SESSION_TTL_SEC : Number(input['sessionTtlSec'])
  if (!Number.isInteger(sessionTtlSec) || sessionTtlSec < 60 || sessionTtlSec > 365 * 24 * 3600) {
    throw new Error('dsh-login: sessionTtlSec must be an integer between 60 and 31536000')
  }
  const register = input['register'] === undefined ? 'open' : input['register']
  if (register !== 'open' && register !== 'disabled') {
    throw new Error(`dsh-login: register must be "open" or "disabled" (got ${JSON.stringify(register)})`)
  }
  const requireApprovalRaw = input['requireApproval']
  if (requireApprovalRaw !== undefined && typeof requireApprovalRaw !== 'boolean') {
    throw new Error(`dsh-login: requireApproval must be a boolean (got ${JSON.stringify(requireApprovalRaw)})`)
  }
  const adminUsers = Array.isArray(input['adminUsers'])
    ? input['adminUsers'].map((name) => {
      const text = String(name)
      if (!isUsername(text)) throw new Error(`dsh-login: adminUsers entry is not a valid username: ${JSON.stringify(text)}`)
      return text
    })
    : []
  const instances = normalizeInstances(input['instances'])
  return {
    mode: 'hub',
    instance: false,
    db: normalizeDb(input['db'], dshHome),
    allowCidrs: readCidrs(input['allowCidrs']),
    rejectProxyHeaders: input['rejectProxyHeaders'] === undefined ? true : Boolean(input['rejectProxyHeaders']),
    sessionTtlSec,
    register,
    requireApproval: requireApprovalRaw === undefined ? true : requireApprovalRaw,
    adminUsers,
    instances,
    ...input['disableFallback'] === true ? { disableFallback: true } : {},
  }
}

/**
 * Whether text is an acceptable account name.
 * @param name - candidate text.
 * @returns true for 2-32 characters of CJK, ASCII letters, digits, `.`, `_`, `-`.
 */
export function isUsername(name: string): boolean {
  return name.length >= 2 && name.length <= 32 && USERNAME_PATTERN.test(name)
}

/** @param input - raw instances object. @returns normalized instance settings. */
function normalizeInstances(input: unknown): InstanceSettings {
  const value = isRecord(input) ? input : {}
  const root = value['root'] === undefined ? DEFAULT_INSTANCES.root : String(value['root'])
  if (!isAbsolute(root)) throw new Error(`dsh-login: instances.root must be an absolute path (got ${JSON.stringify(root)})`)
  const portBase = value['portBase'] === undefined ? DEFAULT_INSTANCES.portBase : Number(value['portBase'])
  if (!Number.isInteger(portBase) || portBase < 1024 || portBase > 65000) {
    throw new Error(`dsh-login: instances.portBase must be an integer 1024-65000 (got ${JSON.stringify(value['portBase'])})`)
  }
  const checkout = value['checkout'] === undefined ? DEFAULT_INSTANCES.checkout : String(value['checkout'])
  if (!isAbsolute(checkout)) throw new Error(`dsh-login: instances.checkout must be an absolute path (got ${JSON.stringify(checkout)})`)
  const hubBase = value['hubBase'] === undefined || value['hubBase'] === '' ? '' : readUrl(value['hubBase'], 'instances.hubBase')
  const isolation = value['isolation'] === undefined ? DEFAULT_INSTANCES.isolation : String(value['isolation'])
  if (isolation !== 'uid' && isolation !== 'none') {
    throw new Error(`dsh-login: instances.isolation must be "uid" or "none" (got ${JSON.stringify(value['isolation'])})`)
  }
  const osUserPrefix = value['osUserPrefix'] === undefined ? DEFAULT_INSTANCES.osUserPrefix : String(value['osUserPrefix'])
  if (!/^[a-z_][a-z0-9_-]*$/.test(osUserPrefix) || osUserPrefix.length > 16) {
    throw new Error(`dsh-login: instances.osUserPrefix must be a lowercase Linux account prefix (<= 16 chars, got ${JSON.stringify(value['osUserPrefix'])})`)
  }
  return {
    root: resolve(root),
    portBase,
    checkout: resolve(checkout),
    hubBase,
    isolation,
    osUserPrefix,
    maxOldSpaceMb: numeric(value['maxOldSpaceMb'], DEFAULT_INSTANCES.maxOldSpaceMb, 'instances.maxOldSpaceMb', 256, 65536),
    nprocLimit: numeric(value['nprocLimit'], DEFAULT_INSTANCES.nprocLimit, 'instances.nprocLimit', 16, 65535),
    extraDependencies: extraDependencies(value['extraDependencies']),
    extraBundles: Array.isArray(value['extraBundles'])
      ? value['extraBundles'].filter((entry): entry is string => typeof entry === 'string' && /^[A-Za-z0-9@._/-]+$/.test(entry))
      : [],
  }
}

/**
 * @param value - raw value.
 * @param fallback - default when absent.
 * @param label - diagnostic subject.
 * @param min - smallest accepted value, or 0 for "no cap".
 * @param max - largest accepted value.
 * @returns the normalized integer.
 * @throws when the value is not `0` (no cap) or an integer in range.
 */
function numeric(value: unknown, fallback: number, label: string, min: number, max: number): number {
  if (value === undefined) return fallback
  const number = Number(value)
  if (!Number.isInteger(number) || (number !== 0 && (number < min || number > max))) {
    throw new Error(`dsh-login: ${label} must be 0 (no cap) or an integer ${String(min)}-${String(max)} (got ${JSON.stringify(value)})`)
  }
  return number
}

/** @param value - raw dependency map. @returns the valid name → spec pairs. */
function extraDependencies(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {}
  const out: Record<string, string> = {}
  for (const [name, spec] of Object.entries(value)) {
    if (/^[A-Za-z0-9@._/-]+$/.test(name) && typeof spec === 'string' && spec !== '') out[name] = spec
  }
  return out
}

/**
 * @param value - raw value.
 * @param label - diagnostic subject.
 * @returns the URL's origin with a trailing slash.
 * @throws when the value is not an http(s) URL.
 */
function readUrl(value: unknown, label: string): string {
  if (typeof value !== 'string' || value === '') throw new Error(`dsh-login: ${label} must be an http(s) URL string`)
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new Error(`dsh-login: ${label} is not a valid URL: ${JSON.stringify(value)}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`dsh-login: ${label} must use http or https (got ${parsed.protocol})`)
  }
  return `${parsed.protocol}//${parsed.host}/`
}
