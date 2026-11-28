/**
 * dsh-login — per-user dsh instance lifecycle (hub mode only).
 *
 * Each regular user gets a dedicated `dsh web` process with its own DSH_HOME:
 *
 *   <instances.root>/<username>/          ← the user's DSH_HOME
 *     .credentials.yaml                   ← the shared browser-session secret
 *                                           (and the provider refs the
 *                                           deployment shares with users)
 *     settings.yaml                       ← the user's own settings
 *     dsh-login.json                      ← instance-mode gate config (hub writes it)
 *     instance.json                       ← { port, pid, startedAt, provisionedAt }
 *     web.log                             ← the instance's stdout/stderr
 *     profiles/web/                       ← profile: dsh-base + dsh-web-app + login
 *                                           (+ the deployment's extra bundles)
 *     sessions/ storages/ …               ← created by the instance at runtime
 *
 * The instance runs with cwd = the user's home, so new sessions and tool files
 * land there, never in a neighbour's tree.
 *
 * Ports are allocated from `instances.portBase`, persisted per user, and reused
 * across hub restarts (a stable URL per user keeps minted cookies valid). Child
 * processes are spawned detached: they survive a hub restart and are re-adopted
 * from `instance.json`; a dead instance is respawned on next use.
 *
 * With `instances.isolation: 'uid'` (the default) every instance runs as its own
 * non-root Linux account that owns its home; the hub must run as root and the
 * instances root must be traversable by those accounts.
 *
 * @module @deepseek-ai/dsh-login/instances
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { chmod, chown, copyFile, cp, lstat, open, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { networkInterfaces } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { InstanceSettings } from './config.ts'
import { isUsername, saveLoginConfig } from './config.ts'

const INSTANCE_JSON = 'instance.json'

/**
 * The regular-user instance's own profile patch.
 *
 * A tenant edits models only through the gated「我的模型」page, which honours
 * the administrator's mirrored policy; the native Settings > Models section
 * would bypass that switch, so it is disabled. The server-side model settings
 * plugin stays mounted for the gated page's writes.
 */
export const INSTANCE_PROFILE_PATCH = `# A regular user edits models only through the gated dsh-login page.
- id: ui-settings-models
  disabled: true
`

/** The package an instance profile depends on and lists as a bundle. */
export const LOGIN_PACKAGE_NAME = '@deepseek-ai/dsh-login'

/** The directory name the instance profile vendors this package under. */
export const LOGIN_PROFILE_BUNDLE = 'dsh-login'

/**
 * Read a profile manifest without throwing.
 * @param dir - the profile directory.
 * @returns the manifest, or `undefined` when it is absent or unreadable.
 */
/** The manifest fields an instance profile mirrors from the hub's. */
interface ProfileManifestFields {
  readonly dsh?: { readonly profile?: { readonly bundles?: string[] } }
  readonly dependencies?: Readonly<Record<string, unknown>>
}

function readProfileManifestSafe(dir: string): ProfileManifestFields | undefined {
  try {
    const text = readFileSync(join(dir, 'package.json'), 'utf8')
    return JSON.parse(text) as ProfileManifestFields
  } catch {
    // A hub profile that cannot be read contributes no composition.
    return undefined
  }
}

const READY_TIMEOUT_MS = 120_000
const READY_POLL_MS = 750
const INSTALL_TIMEOUT_MS = 180_000

/** One tenant's Linux account identity. */
interface OsIdentity {
  readonly osUser: string
  readonly uid: number
  readonly gid: number
}

/** Provider API-key refs shared with every ordinary user's instance. */
const SHARED_PROVIDER_REFS: readonly string[] = []

/**
 * pnpm's default import method hardlinks package files out of its content
 * store. A tenant home must be chowned to its uid, and chowning a hardlinked
 * inode re-owns the store copy for every other user of the store, so tenant
 * profiles install copies instead.
 */
const PACKAGE_IMPORT_NPMRC = 'package-import-method=copy\n'

/** pnpm 10+ reads project settings from this file rather than `.npmrc`. */
const PROFILE_PNPM_WORKSPACE = `packages:
  - .

nodeLinker: hoisted
autoInstallPeers: false
packageImportMethod: copy
`

/**
 * Settings every new instance starts from: no built-in `deepseek-official`
 * catalog, because it is unusable without a `DEEPSEEK_API_KEY` and would only
 * clutter the picker with models this deployment never granted.
 */
const INSTANCE_SETTINGS_TEMPLATE = `${JSON.stringify({ 'llm-deepseek': { models: [] } }, null, 2)}\n`

/** Candidate non-login shells for tenant accounts, in preference order. */
const NO_LOGIN_SHELLS = ['/usr/sbin/nologin', '/sbin/nologin', '/bin/false']

/** Candidate prlimit binaries, in preference order. */
const PRLIMIT_PATHS = ['/usr/bin/prlimit', '/usr/sbin/prlimit', '/bin/prlimit']

/** One provisioned instance's record. */
export interface InstanceRecord {
  readonly port: number
  readonly pid: number | null
  readonly startedAt: number
  readonly provisionedAt?: number
  readonly osUser?: string
}

/** A logger as the plugin context provides one. */
export interface InstanceLogger {
  warn(message: string): void
  error(message: string): void
}

/** What the instance manager needs from its deployment. */
export interface InstanceManagerOptions {
  readonly settings: InstanceSettings
  /** The hub's DSH_HOME. */
  readonly hubHome: string
  /** The hub's own listen port (never assigned to users). */
  readonly hubPort: number
  /** The hub's canonical base URL seen by users. */
  readonly hubBase: string
  /**
   * The address every instance binds and every redirect to one goes to: the
   * address the hub itself listens on, resolved once at startup.
   */
  readonly bindHost: string
  readonly allowCidrs: readonly string[]
  readonly rejectProxyHeaders: boolean
  /** Extra feature bundles every new user instance ships with. */
  readonly sharesSharedRefs: boolean
  readonly logger: InstanceLogger
  /** The hub's browser-session secret, written into each new instance. */
  readonly signingSecret: () => Buffer | undefined
}

/**
 * The process to start for one profile install.
 *
 * On Windows the `pnpm` on PATH is a `.cmd` shim, which `spawn` cannot execute
 * directly; a developer host would otherwise fail with `spawn pnpm ENOENT`
 * after the first sign-in. `cmd /c pnpm ...` runs the same shim.
 * @param args - the fixed pnpm arguments this plugin passes (no user input).
 * @returns the executable and its arguments.
 */
export function pnpmInvocation(args: readonly string[]): { file: string; argv: string[] } {
  if (process.platform !== 'win32') return { file: 'pnpm', argv: [...args] }
  return {
    file: process.env['ComSpec'] ?? 'cmd.exe',
    argv: ['/d', '/s', '/c', ['pnpm', ...args].join(' ')],
  }
}

/**
 * The first non-internal IPv4 address of this host.
 * @returns the address, or `undefined` when the host has no LAN interface.
 * @deprecated Instances bind the hub's own listen address, not a fresh LAN
 *   probe; a redirect built from this address names where the hub happens to
 *   look, not where the instance listens.
 */
export function lanIp(): string | undefined {
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal) return entry.address
    }
  }
  return undefined
}

/**
 * The addresses to probe for an instance: the address this manager binds,
 * then loopback for an instance started before the bind address was shared.
 *
 * A fresh LAN probe is deliberately absent. A host address nothing listens on
 * can time out for every port, which makes every candidate look occupied and
 * turns port allocation into an unbounded scan.
 * @param bindHost - the address this hub and its instances bind.
 * @returns the candidate hosts, deduplicated.
 */
export function instanceProbeHosts(bindHost: string): string[] {
  return bindHost === '127.0.0.1' ? ['127.0.0.1'] : [bindHost, '127.0.0.1']
}

/**
 * Whether any candidate address accepts a connection on the port.
 *
 * Only an accepted connection counts. A timeout means the address did not
 * answer — a filtered or absent interface — and a listener bound to that same
 * local address accepts a local connection immediately, so a timeout cannot be
 * a listener this manager must avoid.
 * @param hosts - candidate addresses.
 * @param port - candidate port.
 * @param timeoutMs - per-address connect bound.
 * @returns true when one address accepts the connection.
 */
export function portReachable(hosts: readonly string[], port: number, timeoutMs = 1000): Promise<boolean> {
  return new Promise((done) => {
    let remaining = hosts.length
    let reachable = false
    for (const host of hosts) {
      const socket = createConnection({ host, port })
      socket.setTimeout(timeoutMs)
      const settle = (accepted: boolean): void => {
        if (accepted) reachable = true
        remaining -= 1
        if (remaining === 0) done(reachable)
      }
      socket.once('connect', () => { socket.destroy(); settle(true) })
      socket.once('timeout', () => { socket.destroy(); settle(false) })
      socket.once('error', () => { socket.destroy(); settle(false) })
    }
  })
}

/**
 * The hub's canonical base URL: explicit config, else the address the hub binds.
 *
 * An instance sends an unauthenticated visitor here, so this must be an address
 * the browser already reached. A fresh LAN probe would name whichever interface
 * looked most likely, which can be one the browser cannot use — a loopback hub
 * would send its users to a LAN address they may not be able to open.
 * @param explicit - `instances.hubBase`, or `''`.
 * @param listenPort - the hub's listening port.
 * @param bindHost - the address the hub binds.
 * @returns a URL with a trailing slash.
 */
export function deriveHubBase(explicit: string, listenPort: number, bindHost: string): string {
  if (explicit !== '') return explicit
  return `http://${bindHost}:${String(listenPort)}/`
}

/**
 * Whether a username is a safe path component under the instances root.
 * @param username - candidate account name.
 * @returns whether it is valid and contains no `..` segment.
 */
export function isSafeUsername(username: string): boolean {
  return isUsername(username) && !username.includes('..')
}

/**
 * Derive one tenant's Linux account name from an application username.
 *
 * Application usernames may be non-ASCII (CJK is allowed by the login rules),
 * while Linux account names are limited to `[a-z_][a-z0-9_-]*`. A short
 * readable stem is kept when it survives sanitizing; a digest suffix keeps the
 * name unique for names that sanitize to the same stem.
 * @param username - the application account name.
 * @param prefix - account prefix.
 * @returns a stable ASCII account name of at most 32 characters.
 */
export function osUserFor(username: string, prefix: string): string {
  const safePrefix = /^[a-z_][a-z0-9_-]*$/.test(prefix) ? prefix : 'dsh-'
  const text = String(username)
  const stem = text.toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 8)
  const digest = createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 6)
  return (stem.length > 0 ? `${safePrefix}${stem}-${digest}` : `${safePrefix}${digest}`).slice(0, 32)
}

/** One program's outcome. */
interface ProgramResult {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

/**
 * Run a program without a shell and collect its output.
 * @param file - the executable.
 * @param args - its arguments.
 * @param timeoutMs - kill bound.
 * @returns exit code and both pipes, with spawn failures as code -1.
 */
function runProgram(file: string, args: readonly string[], timeoutMs = 60_000): Promise<ProgramResult> {
  return new Promise((done) => {
    let child
    try {
      child = spawn(file, [...args], { stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      done({ code: -1, stdout: '', stderr: String(error) })
      return
    }
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (chunk) => { stdout += String(chunk) })
    child.stderr?.on('data', (chunk) => { stderr += String(chunk) })
    const timer = setTimeout(() => { child.kill('SIGKILL') }, timeoutMs)
    child.on('error', (error) => {
      clearTimeout(timer)
      done({ code: -1, stdout, stderr: `${stderr}${error.message}` })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      done({ code: code ?? -1, stdout, stderr })
    })
  })
}

/**
 * Resolve one Linux account to its numeric identity.
 * @param osUser - account name.
 * @returns the identity, or `undefined` when absent.
 */
export async function resolveOsAccount(osUser: string): Promise<{ osUser: string; uid: number; gid: number } | undefined> {
  const result = await runProgram('getent', ['passwd', osUser])
  if (result.code !== 0) return undefined
  const fields = (result.stdout.trim().split('\n')[0] ?? '').split(':')
  const uid = Number(fields[2])
  const gid = Number(fields[3])
  if (!Number.isInteger(uid) || !Number.isInteger(gid)) return undefined
  return { osUser, uid, gid }
}

/**
 * Resolve or create the tenant's Linux account: a system account with no home
 * and no login shell. Creation is idempotent and the result is re-resolved, so
 * a partially provisioned account never serves an instance.
 * @param osUser - derived account name.
 * @param homeDir - the tenant's DSH_HOME, recorded as the account's home field.
 * @returns the resolved identity.
 * @throws when useradd fails or the new account cannot be resolved.
 */
export async function ensureOsAccount(osUser: string, homeDir: string): Promise<{ osUser: string; uid: number; gid: number }> {
  const existing = await resolveOsAccount(osUser)
  if (existing !== undefined) return existing
  const shell = NO_LOGIN_SHELLS.find(candidate => existsSync(candidate)) ?? '/bin/false'
  const added = await runProgram('useradd', ['--system', '--no-create-home', '--shell', shell, '--home-dir', homeDir, osUser])
  if (added.code !== 0) {
    throw new Error(`dsh-login: useradd ${osUser} failed (${String(added.code)}): ${added.stderr.trim().slice(0, 300)}`)
  }
  const created = await resolveOsAccount(osUser)
  if (created === undefined) throw new Error(`dsh-login: ${osUser} was created but cannot be resolved`)
  return created
}

/**
 * Give every hardlinked regular file under `dir` a private inode, so the
 * ownership handover cannot re-own a pnpm-store file or the hub's own copy.
 * @param dir - the tenant's DSH_HOME.
 * @returns the number of files rewritten.
 */
export async function breakSharedHardlinks(dir: string): Promise<number> {
  let broken = 0
  const walk = async (current: string): Promise<void> => {
    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      // An unreadable subtree contributes no hardlinks to break.
      return
    }
    for (const entry of entries) {
      const path = join(current, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        await walk(path)
        continue
      }
      if (!entry.isFile()) continue
      const info = await lstat(path).catch(() => undefined)
      if (info === undefined || info.nlink <= 1) continue
      const temp = `${path}.dsh-hardlink-break`
      try {
        await copyFile(path, temp)
        await chmod(temp, info.mode & 0o777)
        await rename(temp, path)
        broken += 1
      } catch {
        // A file that cannot be rewritten keeps its link; the caller's chown
        // then re-owns only the files that were successfully copied.
        await rm(temp, { force: true }).catch(() => {})
      }
    }
  }
  await walk(dir)
  return broken
}

/**
 * Hand one tree to a tenant identity, keeping symlinks undereferenced so a
 * link into the checkout never transfers ownership of the checkout.
 * @param dir - the tree.
 * @param uid - tenant uid.
 * @param gid - tenant gid.
 */
export async function chownTree(dir: string, uid: number, gid: number): Promise<void> {
  const result = await runProgram('chown', ['-R', '-h', '-P', `${String(uid)}:${String(gid)}`, dir], 300_000)
  if (result.code !== 0) {
    throw new Error(`dsh-login: chown -R ${String(uid)}:${String(gid)} ${dir} failed: ${result.stderr.trim().slice(0, 300)}`)
  }
}

/**
 * Find the first ancestor of `target` that others cannot traverse.
 * @param target - an absolute directory.
 * @returns the offending ancestor, or `undefined` when the path is reachable.
 */
export async function findBlockingAncestor(target: string): Promise<string | undefined> {
  const absolute = resolve(target)
  const parts = absolute.split(sep).filter(Boolean)
  let current = ''
  for (const part of parts) {
    current += `${sep}${part}`
    const info = await stat(current).catch(() => undefined)
    if (info === undefined) break
    if ((info.mode & 0o001) !== 0) continue
    if (current === absolute) continue
    return current
  }
  return undefined
}

/**
 * The hub's own CLI launch vector, mirrored for per-user instances: an
 * artifact-plane hub spawns artifact-plane instances, and a source-plane (tsx)
 * hub spawns source-plane instances with the same loader and tsconfig paths.
 *
 * The running hub names its own install: the entry file is read from this
 * process, and a configured `checkout` only contributes the tsx loader and
 * tsconfig directory. That keeps a profile portable — `checkout` defaults to
 * the directory this package was compiled in, which is a build-machine path in
 * a published bundle.
 * @returns the entry file, loader flags, and extra child environment.
 * @throws when this process is neither the `bin.ts` source entry nor the
 *   `bin.js` built entry, so no hub executable can be found.
 */
export function instanceLaunchVector(): { entry: string; execArgv: string[]; env: Record<string, string> } {
  // `argv[1]` is relative when the launcher named the script that way
  // (`node --import tsx/esm apps/cli/src/bin.ts`), so it resolves against THIS
  // process's directory. The child runs in the tenant's home, where that
  // relative path names nothing.
  const hubEntry = process.argv[1] === undefined ? undefined : resolve(process.cwd(), process.argv[1])
  const cliEntry = (suffix: string): boolean => hubEntry !== undefined
    && hubEntry.endsWith(`${sep}${suffix}`)
    && hubEntry.includes(`${sep}apps${sep}cli${sep}`)
  if (!cliEntry('bin.ts') && !cliEntry('bin.js')) {
    throw new Error(
      'dsh-login: this process does not run a dsh CLI entry (apps/cli/bin.ts or apps/cli/bin.js), so it cannot start '
      + 'a per-user instance; start the hub with the dsh launcher',
    )
  }
  if (cliEntry('bin.ts') && hubEntry !== undefined) {
    // A source-plane hub is its own checkout: the loader and tsconfig come from
    // the tree the running entry belongs to (`apps/cli/bin.ts` is two levels
    // below it), never from the configured `checkout`. A configured path is a
    // different machine's location in a published bundle, and inside a tenant
    // profile the package sits under `vendor/`, one level short of the root.
    const root = resolveHubRoot(hubEntry)
    return {
      entry: hubEntry,
      // `--import` takes an ESM specifier: a bare `D:\...` path is read as a
      // URL with scheme `d:` on Windows, so the loader is named as a file URL.
      execArgv: ['--import', pathToFileURL(join(root, 'node_modules', 'tsx', 'dist', 'esm', 'index.mjs')).href],
      env: { TSX_TSCONFIG_PATH: join(root, 'tsconfig.json') },
    }
  }
  // A `bin.js` hub has already proved the entry above; any other launch is refused there.
  if (hubEntry === undefined) throw new Error('dsh-login: this process has no script entry to mirror')
  return { entry: hubEntry, execArgv: [], env: {} }
}

/**
 * The checkout that owns a CLI entry.
 *
 * The entry sits at `apps/cli/src/bin.ts` in a source tree and at
 * `apps/cli/bin.js` in a build, so the depth differs; the checkout is the
 * directory whose `apps/cli` holds the entry.
 * @param cliEntry - an absolute CLI entry path.
 * @returns the checkout directory.
 * @throws when no ancestor directory holds `apps/cli`.
 */
function resolveHubRoot(cliEntry: string): string {
  let current = resolve(cliEntry)
  while (true) {
    const parent = dirname(current)
    if (parent === current) throw new Error(`dsh-login: ${cliEntry} is not inside a checkout's apps/cli directory`)
    current = parent
    if (current.endsWith(`${sep}cli`) && dirname(current).endsWith(`${sep}apps`)) {
      const root = dirname(dirname(current))
      // `apps/cli/src/bin.ts` has one extra level; the directory holding `apps/` is the root.
      return root.endsWith(`${sep}src`) ? dirname(root) : root
    }
  }
}

/**
 * Render a minimal credentials document: only the shared browser-session
 * secret, plus the shared provider refs the deployment hands to users.
 * @param secret - the hub's browser-session secret bytes.
 * @param refs - provider API-key refs to seed.
 * @returns the YAML text.
 */
export function renderInstanceCredentials(secret: Buffer, refs: Record<string, string> = {}): string {
  const b64 = secret.toString('base64').replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '')
  const refLines = Object.entries(refs).map(([key, value]) => `  ${key}: ${yamlScalar(value)}`)
  return [
    'version: 1',
    'records:',
    '  client-connection/browser-session:',
    '    kind: grant',
    '    payload:',
    '      version: 1',
    `      secret: ${b64}`,
    refLines.length > 0 ? `refs:\n${refLines.join('\n')}` : 'refs: {}',
    '',
  ].join('\n')
}

/** @param value - a string. @returns plain YAML when that parses to the same text. */
function yamlScalar(value: string): string {
  return /^[A-Za-z0-9_./-]+$/.test(value) ? value : JSON.stringify(value)
}

/**
 * Parse the `refs:` block of a credentials document (a small YAML subset).
 * @param path - the credentials file.
 * @returns the refs by name, or `{}` when unreadable.
 */
async function readCredentialsRefs(path: string): Promise<Record<string, string>> {
  const text = await readFile(path, 'utf8').catch(() => undefined)
  if (text === undefined) return {}
  const refs: Record<string, string> = {}
  let inRefs = false
  for (const line of text.split('\n')) {
    if (inRefs) {
      const match = /^\s{2}([A-Za-z0-9_]+):\s*(.*)$/.exec(line)
      if (match !== null) {
        refs[match[1] ?? ''] = (match[2] ?? '').trim().replace(/^["']|["']$/g, '')
        continue
      }
      if (!/^\s/.test(line)) inRefs = false
    } else if (/^refs:\s*$/.test(line)) {
      inRefs = true
    }
  }
  return refs
}

/**
 * Locate the plugin package directory to copy into a provisioned instance.
 * Tries `vendor/` before `node_modules/` so a deliberately vendored copy wins,
 * and resolves real paths so a symlinked install is copied through its target.
 * @param profileDir - the hub's profile directory.
 * @param packageName - the plugin package name.
 * @returns the real directory, or `undefined` when absent.
 */
export async function resolvePluginSource(profileDir: string, packageName: string): Promise<string | undefined> {
  for (const candidate of [join(profileDir, 'vendor', packageName), join(profileDir, 'node_modules', packageName)]) {
    // A missing install must fall through to the next candidate, not end the
    // search: `vendor` first is a preference, never a requirement.
    const target = await realpath(candidate).catch(() => undefined)
    if (target === undefined) continue
    const info = await stat(target).catch(() => undefined)
    if (info?.isDirectory() === true) return target
  }
  return undefined
}

/**
 * The package root holding one of this package's module directories.
 * @param moduleDir - `src` or `lib/types` inside the package.
 * @returns the package root, or `undefined` when the layout is unexpected.
 */
export function packageRootOf(moduleDir: string): string | undefined {
  const here = resolve(moduleDir)
  const parent = resolve(here, '..')
  // `lib/types/index.js` and `lib/index.js` both sit below the package root.
  return parent.endsWith(`${sep}lib`) ? resolve(parent, '..') : parent
}

/** Owns provisioning, spawning, readiness, and liveness of per-user instances. */
export class InstanceManager {
  private readonly root: string
  private readonly portBase: number
  private readonly hubHome: string
  private readonly bindHost: string
  private hubPort: number
  private hubBase: string
  private readonly options: InstanceManagerOptions
  private readonly inflight = new Map<string, Promise<number>>()
  private readonly reservedPorts = new Set<number>()

  constructor(options: InstanceManagerOptions) {
    this.options = options
    this.root = resolve(options.settings.root)
    this.portBase = options.settings.portBase
    this.hubHome = resolve(options.hubHome)
    this.hubPort = options.hubPort
    this.hubBase = options.hubBase
    this.bindHost = options.bindHost
    this.reservedPorts.add(options.hubPort)
  }

  /**
   * Whether per-tenant Linux accounts are in use.
   * @returns true when every instance runs as its own account.
   */
  isolationEnabled(): boolean {
    return this.options.settings.isolation === 'uid'
  }

  /**
   * Bind the hub's current listen port and canonical base URL; values are
   * refreshed lazily because the server may not be listening yet at activation.
   * @param port - the hub's listening port.
   * @param hubBase - the hub's canonical URL.
   */
  setHub(port: number, hubBase: string): void {
    if (Number.isInteger(port) && port > 0 && port !== this.hubPort) {
      this.reservedPorts.delete(this.hubPort)
      this.hubPort = port
      this.reservedPorts.add(port)
    }
    if (hubBase !== '') this.hubBase = hubBase
  }

  /**
   * The address every instance listens on.
   * @returns the address a redirect to an instance names in its authority.
   */
  instanceHost(): string {
    return this.bindHost
  }

  /**
   * This manager's canonical hub base URL.
   * @returns the base URL every handoff and login redirect is built from.
   */
  hubBaseUrl(): string {
    return this.hubBase
  }

  /**
   * Resolve one user's home, refusing names that escape the instances root.
   * @param username - the account name.
   * @returns the absolute DSH_HOME.
   */
  userDir(username: string): string {
    if (!isSafeUsername(username)) throw new Error(`dsh-login: refusing to provision unsafe username ${JSON.stringify(username)}`)
    const dir = resolve(this.root, username)
    if (dir !== this.root && !dir.startsWith(`${this.root}${sep}`)) {
      throw new Error(`dsh-login: username escapes the instances root: ${JSON.stringify(username)}`)
    }
    return dir
  }

  private instanceFile(username: string): string {
    return join(this.userDir(username), INSTANCE_JSON)
  }

  /**
   * Read one user's recorded instance.
   * @param username - the account name.
   * @returns the record, or `undefined` when absent or invalid.
   */
  async readInstance(username: string): Promise<InstanceRecord | undefined> {
    const raw = await readFile(this.instanceFile(username), 'utf8').catch(() => undefined)
    if (raw === undefined) return undefined
    try {
      const parsed = JSON.parse(raw) as Partial<InstanceRecord>
      if (typeof parsed.port === 'number' && Number.isInteger(parsed.port)) {
        return {
          port: parsed.port,
          pid: typeof parsed.pid === 'number' ? parsed.pid : null,
          startedAt: typeof parsed.startedAt === 'number' ? parsed.startedAt : 0,
          ...typeof parsed.provisionedAt === 'number' ? { provisionedAt: parsed.provisionedAt } : {},
          ...typeof parsed.osUser === 'string' ? { osUser: parsed.osUser } : {},
        }
      }
    } catch {
      // A corrupt record is re-provisioned like an absent one.
    }
    return undefined
  }

  /**
   * List provisioned users with liveness.
   * @returns records sorted by account name.
   */
  async listUsers(): Promise<(InstanceRecord & { username: string; running: boolean })[]> {
    const entries = await readdir(this.root, { withFileTypes: true }).catch(() => [])
    const records = await Promise.all(entries
      .filter(entry => entry.isDirectory() || entry.isSymbolicLink())
      .map(async (entry) => {
        const record = await this.readInstance(entry.name)
        return record === undefined ? undefined : { username: entry.name, ...record }
      }))
    return (await Promise.all(records.filter((record): record is InstanceRecord & { username: string } => record !== undefined)
      .map(async record => ({ ...record, running: await this.probe(record.port) }))))
      .sort((left, right) => left.username.localeCompare(right.username))
  }

  /**
   * Whether the instance on `port` answers its health route.
   * @param port - candidate port.
   * @returns true when it answers.
   */
  async probe(port: number): Promise<boolean> {
    for (const host of instanceProbeHosts(this.bindHost)) {
      try {
        const response = await fetch(`http://${host}:${String(port)}/dsh-login/health`, { signal: AbortSignal.timeout(3000) })
        if (!response.ok) continue
        const body: unknown = await response.json()
        if (typeof body === 'object' && body !== null && (body as { ok?: unknown }).ok === true) return true
      } catch {
        // Try the next candidate host.
      }
    }
    return false
  }

  /**
   * Remove a user's instance: stop the process, delete the home, drop the
   * tenant account. The account row belongs to the caller.
   * @param username - the account name.
   */
  async remove(username: string): Promise<void> {
    const record = await this.readInstance(username)
    if (record?.pid !== null && record?.pid !== undefined) {
      try {
        process.kill(record.pid, 'SIGTERM')
      } catch {
        // A process that already exited is the intended state.
      }
    }
    await rm(this.userDir(username), { recursive: true, force: true })
    if (this.isolationEnabled()) {
      const osUser = osUserFor(username, this.options.settings.osUserPrefix)
      if ((await resolveOsAccount(osUser)) !== undefined) {
        const result = await runProgram('userdel', [osUser])
        if (result.code !== 0) this.options.logger.warn(`dsh-login: userdel ${osUser} failed: ${result.stderr.trim().slice(0, 200)}`)
      }
    }
    this.inflight.delete(username)
  }

  /**
   * Whether anything listens on the port, on the instance bind address or
   * loopback.
   * @param port - candidate port.
   * @returns true when either address accepts a connection.
   */
  private portBusy(port: number): Promise<boolean> {
    return portReachable(instanceProbeHosts(this.bindHost), port)
  }

  /**
   * Assign a free port at or above `portBase`, skipping reserved, assigned, and
   * actually listening ports (a stale instance may still hold its old port).
   * @returns the port.
   * @throws when no port is free.
   */
  private async allocatePort(): Promise<number> {
    const taken = new Set(this.reservedPorts)
    for (const record of await this.listUsers()) taken.add(record.port)
    for (let port = this.portBase; port <= 65535; port += 1) {
      if (taken.has(port)) continue
      if (await this.portBusy(port)) continue
      return port
    }
    throw new Error('dsh-login: no free instance ports left')
  }

  /**
   * Ensure the user's instance is running and ready.
   * @param username - the account name.
   * @returns the listening port.
   */
  ensure(username: string): Promise<number> {
    const existing = this.inflight.get(username)
    if (existing !== undefined) return existing
    const attempt = this.doEnsure(username)
    this.inflight.set(username, attempt)
    void attempt.finally(() => { this.inflight.delete(username) }).catch(() => {
      // The caller owns the failure; the in-flight slot only has to be freed.
    })
    return attempt
  }

  private async doEnsure(username: string): Promise<number> {
    const dir = this.userDir(username)
    let record = await this.readInstance(username)
    if (record !== undefined && !(await this.probe(record.port))) {
      if (await this.portBusy(record.port)) {
        const port = await this.allocatePort()
        this.options.logger.warn(`dsh-login: port ${String(record.port)} does not serve ${username}; moving to ${String(port)}`)
        record = { ...record, port }
      }
    }
    if (record !== undefined && await this.probe(record.port)) return record.port
    // The platform and identity checks belong before any provisioning work: a
    // host that cannot isolate users would otherwise wait for a profile
    // install (minutes) before reporting that no instance can ever start.
    this.assertProvisionable()
    if (record === undefined) {
      const port = await this.allocatePort()
      await this.provision(username, dir, port)
      record = { port, pid: null, startedAt: 0, provisionedAt: Date.now() }
      await writeFile(this.instanceFile(username), `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
      this.options.logger.warn(`dsh-login: provisioned user instance ${username} on port ${String(port)}`)
    } else {
      this.options.logger.warn(`dsh-login: instance ${username} (port ${String(record.port)}) is not answering; respawning`)
    }
    await this.ensureInstanceProfilePatch(dir)
    const account = await this.prepareTenantHome(username, dir)
    const pid = await this.spawn(username, dir, record.port, account)
    await writeFile(this.instanceFile(username), `${JSON.stringify({
      ...record, pid, startedAt: Date.now(), ...account === undefined ? {} : { osUser: account.osUser },
    }, null, 2)}\n`, { mode: 0o600 })
    await this.waitReady(record.port)
    return record.port
  }

  /**
   * Refuse a deployment whose host cannot run isolated per-user instances,
   * before provisioning or spawning anything.
   * @throws when `instances.isolation` is `uid` and this host has no POSIX
   *   account model or the hub does not run as root.
   */
  private assertProvisionable(): void {
    if (!this.isolationEnabled()) return
    if (process.platform !== 'linux' && process.platform !== 'darwin') {
      throw new Error(
        `dsh-login: per-user instances need POSIX accounts and process isolation, which this host (${process.platform}) `
        + 'does not provide; run the hub on Linux or macOS, or set instances.isolation to "none" for a '
        + 'single-identity development deployment (users then share this host account)',
      )
    }
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      throw new Error('dsh-login: instances.isolation "uid" requires the hub to run as root')
    }
  }

  /**
   * Upgrade an instance profile whose patch is still the empty list written by
   * older provisioning, so the native model settings section is disabled for
   * instances created before the gated page existed. A user-customized patch
   * is never overwritten.
   * @param dir - the tenant's DSH_HOME.
   */
  private async ensureInstanceProfilePatch(dir: string): Promise<void> {
    const path = join(dir, 'profiles', 'web', 'cordis.patch.yml')
    const text = await readFile(path, 'utf8').catch(() => undefined)
    if (text !== undefined && text.trim() === '[]') await writeFile(path, INSTANCE_PROFILE_PATCH)
  }

  /**
   * Make the root reachable by tenant accounts, create the tenant account, and
   * hand the home over when it is still the hub's.
   * @param username - the account name.
   * @param dir - the tenant's DSH_HOME.
   * @returns the identity to drop to, or `undefined` when isolation is off.
   */
  private async prepareTenantHome(username: string, dir: string): Promise<{ osUser: string; uid: number; gid: number } | undefined> {
    if (!this.isolationEnabled()) return undefined
    const account = await ensureOsAccount(osUserFor(username, this.options.settings.osUserPrefix), dir)
    const blocking = await findBlockingAncestor(this.root)
    if (blocking !== undefined) {
      throw new Error(
        `dsh-login: instances.root ${this.root} is unreachable by tenant accounts: ${blocking} lacks o+x; `
        + 'move the instances root outside that directory instead of widening it',
      )
    }
    mkdirSync(this.root, { recursive: true })
    const rootInfo = await stat(this.root).catch(() => undefined)
    if (rootInfo !== undefined && (rootInfo.mode & 0o777) !== 0o711) await chmod(this.root, 0o711)
    const info = await stat(dir).catch(() => undefined)
    if (info !== undefined && info.uid !== account.uid) {
      this.options.logger.warn(`dsh-login: migrating ${username}'s home to ${account.osUser} (uid ${String(account.uid)})`)
      await this.stopRecordedInstance(username)
      const broken = await breakSharedHardlinks(dir)
      if (broken > 0) this.options.logger.warn(`dsh-login: broke ${String(broken)} store hardlink(s) in ${username}'s home before chown`)
      await chownTree(dir, account.uid, account.gid)
    }
    if (info !== undefined) await chmod(dir, 0o700)
    return account
  }

  /**
   * Stop the instance recorded for a user and wait for its port, verifying the
   * pid still names an instance before signalling it.
   * @param username - the account name.
   */
  private async stopRecordedInstance(username: string): Promise<void> {
    const record = await this.readInstance(username)
    if (record?.pid !== null && record?.pid !== undefined) {
      const cmdline = await readFile(`/proc/${String(record.pid)}/cmdline`, 'utf8').catch(() => undefined)
      if (cmdline !== undefined && cmdline.includes('apps/cli') && cmdline.includes(String(record.port))) {
        try {
          process.kill(record.pid, 'SIGTERM')
        } catch {
          // The verified process may still exit before the signal arrives.
        }
      }
    }
    const deadline = Date.now() + 20_000
    while (await this.portBusy(record?.port ?? 0)) {
      if (Date.now() > deadline) {
        throw new Error(`dsh-login: port ${String(record?.port)} is still held; cannot migrate ${username} to an isolated account`)
      }
      await new Promise((resolveWait) => { setTimeout(resolveWait, 250) })
    }
  }

  /**
   * Create the user's DSH_HOME, profile, configs, and install its dependencies.
   * Per-user configuration is independent: the instance starts with empty
   * settings and only the shared browser-session secret in its credentials.
   * @param username - the account name.
   * @param dir - the tenant's DSH_HOME.
   * @param port - the instance's port.
   */
  private async provision(username: string, dir: string, port: number): Promise<void> {
    const profileDir = join(dir, 'profiles', 'web')
    mkdirSync(profileDir, { recursive: true })

    const credentialsPath = join(dir, '.credentials.yaml')
    const secret = this.options.signingSecret()
    const refs = this.options.sharesSharedRefs ? pickShared(await readCredentialsRefs(join(this.hubHome, '.credentials.yaml'))) : {}
    if (secret !== undefined) {
      await writeFile(credentialsPath, renderInstanceCredentials(secret, refs), { mode: 0o600 })
    } else {
      this.options.logger.warn('dsh-login: no signing secret available; copying the hub credentials file')
      await copyFile(join(this.hubHome, '.credentials.yaml'), credentialsPath).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.options.logger.warn(`dsh-login: could not copy .credentials.yaml: ${String(error)}`)
      })
      await chmod(credentialsPath, 0o600).catch(() => {})
    }
    await writeFile(join(dir, 'settings.yaml'), INSTANCE_SETTINGS_TEMPLATE, { mode: 0o644 })

    // The local bundle name: an installed profile lists this bundle under it
    // (the npm package is `@deepseek-ai/dsh-login`, the loader row id is
    // `db-login`), and the instance profile uses the same name.
    const source = await resolvePluginSource(join(this.hubHome, 'profiles', 'web'), LOGIN_PACKAGE_NAME)
      ?? await resolvePluginSource(join(this.hubHome, 'profiles', 'web'), LOGIN_PROFILE_BUNDLE)
      // The hub itself proves where this package lives, whatever shape the
      // profile installed it in (link, copy, or the checkout's own directory).
      ?? packageRootOf(import.meta.dirname)
    if (source === undefined) {
      throw new Error(
        'dsh-login: cannot find the login package to copy into the user instance; expected '
        + `'vendor/${LOGIN_PROFILE_BUNDLE}' or the installed package under ${join(this.hubHome, 'profiles', 'web')}`,
      )
    }
    // A self-contained profile: the instance's own copy of the plugin, so the
    // tenant can run pnpm without reaching the hub's private home. Copies, never
    // hardlinks, because the tree is chowned to the tenant.
    const vendorDst = join(profileDir, 'vendor', LOGIN_PROFILE_BUNDLE)
    await rm(vendorDst, { recursive: true, force: true })
    for (const entry of await readdir(source)) {
      if (entry === 'node_modules' || entry === '.git') continue
      await cp(join(source, entry), join(vendorDst, entry), { recursive: true, dereference: true })
    }

    // A tenant profile is the hub's own composition with the login gate in
    // place. Its bundles match the hub's, except that the gate is this
    // profile's own vendored copy. A bundle the hub's own profile does not
    // depend on — the base and Web layers an installation ships — stays a
    // bundle name only, exactly as the hub lists it.
    const dependencies: Record<string, string> = {
      ...this.hubProfileDependencies(),
      [LOGIN_PACKAGE_NAME]: `file:./vendor/${LOGIN_PROFILE_BUNDLE}`,
      ...this.options.settings.extraDependencies,
    }
    // The layers the hub composes: its own list, all of whose bundles an
    // installation resolves for the instance too.
    const hubBundles = this.hubProfileBundles().filter(bundle => bundle !== LOGIN_PACKAGE_NAME)
    if (hubBundles.length === 0) throw new Error(`dsh-login: the hub profile at ${join(this.hubHome, 'profiles', 'web')} lists no bundles to mirror`)
    // The gate row must stay last: its insert appends after the rows it needs.
    const bundles = [...hubBundles, LOGIN_PACKAGE_NAME,
      ...this.options.settings.extraBundles.filter(bundle => !hubBundles.includes(bundle) && bundle !== LOGIN_PACKAGE_NAME)]
    await writeFile(join(profileDir, 'package.json'), `${JSON.stringify({
      name: 'dsh-profile-web',
      private: true,
      dependencies,
      dsh: { profile: { bundles, patchReload: 'live' } },
    }, null, 2)}\n`)
    await writeFile(join(profileDir, 'pnpm-workspace.yaml'), PROFILE_PNPM_WORKSPACE)
    await writeFile(join(profileDir, '.npmrc'), PACKAGE_IMPORT_NPMRC)
    await writeFile(join(profileDir, 'cordis.patch.yml'), INSTANCE_PROFILE_PATCH)
    saveLoginConfig(dir, {
      instance: true,
      port,
      hubBase: this.hubBase,
      allowCidrs: [...this.options.allowCidrs],
      rejectProxyHeaders: this.options.rejectProxyHeaders,
    })
    // A tenant's first sign-in waits on this install, so a failure names the
    // profile and the manager's diagnostics instead of a bare timeout.
    await this.runPnpmInstall(profileDir).catch((error: unknown) => {
      throw new Error(
        `dsh-login: preparing ${username}'s environment failed while installing ${profileDir} `
        + `(${error instanceof Error ? error.message : String(error)})`,
      )
    })
    if (this.isolationEnabled()) {
      const account = await ensureOsAccount(osUserFor(username, this.options.settings.osUserPrefix), dir)
      const broken = await breakSharedHardlinks(dir)
      if (broken > 0) this.options.logger.warn(`dsh-login: broke ${String(broken)} store hardlink(s) in ${username}'s home before chown`)
      await chownTree(dir, account.uid, account.gid)
      await chmod(dir, 0o700)
    }
  }

  /** The hub profile's bundle list, read once; an unreadable profile contributes nothing. */
  private hubProfileBundles(): string[] {
    const manifest = readProfileManifestSafe(join(this.hubHome, 'profiles', 'web'))
    return manifest?.dsh?.profile?.bundles ?? []
  }

  /** The hub profile's dependency specs; an unreadable profile contributes none. */
  private hubProfileDependencies(): Record<string, string> {
    const dependencies: Record<string, string> = {}
    for (const [name, spec] of Object.entries(readProfileManifestSafe(join(this.hubHome, 'profiles', 'web'))?.dependencies ?? {})) {
      if (typeof spec === 'string') dependencies[name] = spec
    }
    return dependencies
  }

  /** Install one profile's dependencies in place. */
  private async runPnpmInstall(profileDir: string): Promise<void> {
    this.options.logger.warn(`dsh-login: installing a user environment in ${profileDir}`)
    await new Promise<void>((resolveInstall, rejectInstall) => {
      const invocation = pnpmInvocation(['install', '--reporter=silent'])
      const child = spawn(invocation.file, invocation.argv, { cwd: profileDir, stdio: ['ignore', 'pipe', 'pipe'] })
      let stderr = ''
      child.stdout.on('data', () => {
        // Silent reporter: drain so the pipe never blocks.
      })
      child.stderr.on('data', (chunk) => { stderr += String(chunk) })
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        rejectInstall(new Error(`dsh-login: pnpm install timed out after ${String(INSTALL_TIMEOUT_MS / 1000)}s: ${stderr.slice(-500)}`))
      }, INSTALL_TIMEOUT_MS)
      child.on('error', (error) => {
        clearTimeout(timer)
        rejectInstall(new Error(`dsh-login: pnpm install failed to start: ${error.message}`))
      })
      child.on('close', (code) => {
        clearTimeout(timer)
        if (code === 0) resolveInstall()
        else rejectInstall(new Error(`dsh-login: pnpm install exited ${String(code)}: ${stderr.slice(-500)}`))
      })
    })
  }

  /** Spawn the detached instance process. @returns its pid. */
  private async spawn(username: string, dir: string, port: number, account: OsIdentity | undefined): Promise<number> {
    const log = await open(join(dir, 'web.log'), 'a')
    const vector = instanceLaunchVector()
    const bindHost = this.bindHost
    const maxOldSpaceMb = this.options.settings.maxOldSpaceMb
    const nodeArgs = [
      ...maxOldSpaceMb > 0 ? [`--max-old-space-size=${String(maxOldSpaceMb)}`] : [],
      ...vector.execArgv,
      vector.entry,
      'web', '--no-open', '--port', String(port), '--host', bindHost,
    ]
    const nprocLimit = this.options.settings.nprocLimit
    const prlimit = nprocLimit > 0 ? PRLIMIT_PATHS.find(candidate => existsSync(candidate)) : undefined
    const child = spawn(
      prlimit ?? process.execPath,
      prlimit === undefined ? nodeArgs : [`--nproc=${String(nprocLimit)}`, '--', process.execPath, ...nodeArgs],
      {
        cwd: dir,
        env: {
          ...process.env,
          ...vector.env,
          DSH_HOME: dir,
          ...account === undefined ? {} : { HOME: dir, USER: account.osUser, LOGNAME: account.osUser },
        },
        ...account === undefined ? {} : { uid: account.uid, gid: account.gid },
        stdio: ['ignore', log.fd, log.fd],
        detached: true,
      },
    )
    child.unref()
    await log.close()
    if (account !== undefined) {
      // The inherited fd keeps writes working; owning the file lets the tenant
      // read its own instance log.
      await chown(join(dir, 'web.log'), account.uid, account.gid).catch(() => {})
    }
    if (child.pid === undefined) throw new Error('dsh-login: instance spawn returned no pid')
    child.on('error', (error) => {
      this.options.logger.error(`dsh-login: instance ${username} process error: ${error.message}`)
    })
    return child.pid
  }

  /** Wait until the instance answers its health route. */
  private async waitReady(port: number): Promise<void> {
    const deadline = Date.now() + READY_TIMEOUT_MS
    for (;;) {
      if (await this.probe(port)) return
      if (Date.now() > deadline) {
        throw new Error(`dsh-login: instance on port ${String(port)} did not become ready within ${String(READY_TIMEOUT_MS / 1000)}s`)
      }
      await new Promise((resolveWait) => { setTimeout(resolveWait, READY_POLL_MS) })
    }
  }
}

/** @param refs - every ref of the hub's credentials. @returns the refs shared with users. */
function pickShared(refs: Record<string, string>): Record<string, string> {
  const shared: Record<string, string> = {}
  for (const name of SHARED_PROVIDER_REFS) {
    const value = refs[name]
    if (value !== undefined) shared[name] = value
  }
  return shared
}
