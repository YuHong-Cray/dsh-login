/**
 * dsh-login — the account store: the built-in SQLite database over
 * `node:sqlite`, or a shared MySQL table when the deployment configures one.
 *
 * This is the driver a deployment gets with no database configuration: the
 * file and the table are created on first use, so the whole flow (register →
 * approval → login → per-user instance) works with no external database and no
 * extra dependency. The account table has the same columns as the MySQL one, so
 * switching later is a data move, not a code change:
 *
 *   id                 INTEGER PRIMARY KEY AUTOINCREMENT,
 *   username           TEXT    NOT NULL UNIQUE,
 *   password_hash      TEXT    NOT NULL,        -- scrypt verifier, never plain text
 *   status             TEXT    NOT NULL DEFAULT 'approved',
 *   model_self_service INTEGER NOT NULL DEFAULT 0,
 *   created_at         TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
 *   last_login_at      TEXT
 *
 * Two deliberate parity choices with the MySQL driver: `status` defaults to
 * 'approved' so rows predating the approval workflow stay usable, and
 * `model_self_service` defaults to 0 so an upgrade never hands out self-service
 * rights an administrator has not granted.
 *
 * Timestamps are ISO-8601 UTC, not SQLite's bare `CURRENT_TIMESTAMP`: a bare
 * `YYYY-MM-DD HH:MM:SS` has no offset, and `new Date(value)` would read it as
 * local time.
 *
 * Security posture: the file holds scrypt verifiers, so it is created 0600. It
 * is the same secret class as the credentials file and is not a backup target.
 *
 * `node:sqlite` is built into Node 22.5+ (it prints an ExperimentalWarning on
 * Node 22; the API surface used here is stable in practice). No native module,
 * no download, no compile step.
 *
 * @module @deepseek-ai/dsh-login/store
 */
import { chmodSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/** Account approval states stored in `status`. */
export const ACCOUNT_STATUSES: readonly string[] = ['approved', 'pending', 'rejected']

/** Default file name of the built-in account store inside a hub's DSH_HOME. */
export const SQLITE_DEFAULT_FILE = 'dsh-login-accounts.sqlite'

/** One account as the management console reads it. */
export interface AccountRow {
  readonly username: string
  readonly created_at: string | null
  readonly last_login_at: string | null
  readonly status: string
  readonly model_self_service: number
}

/** One account's stored verifier, as login reads it. */
export interface StoredAccount {
  readonly username: string
  readonly password_hash: string
  readonly status?: string
  readonly model_self_service?: number
}

/** The account store surface both drivers implement; every method is awaited by its caller. */
export interface AccountStore {
  /** Human-readable identity of the store, for startup logs. */
  readonly label: string
  /** Whether the store is reachable. */
  health(): Promise<string>
  /** Create the table (and its later columns) when missing. */
  ensureTable(): Promise<string>
  /** Insert one account. */
  register(username: string, passwordHash: string, status: string): Promise<{ ok: true; status: string } | { ok: false; code: 'exists' }>
  /** Read one account's stored verifier. */
  findByUsername(username: string): Promise<StoredAccount | undefined>
  /** List every account. */
  listUsers(): Promise<AccountRow[]>
  /** Set one account's approval status. */
  setStatus(username: string, status: string): Promise<{ ok: true; changed: number }>
  /** Grant or revoke self-service model configuration. */
  setModelSelfService(username: string, allow: boolean): Promise<{ ok: true; changed: number }>
  /** Replace one account's password verifier. */
  setPassword(username: string, passwordHash: string): Promise<{ ok: true; changed: number }>
  /** Record a successful login; never throws. */
  touchLastLogin(username: string): Promise<void>
  /** Delete one account. */
  remove(username: string): Promise<number>
  /** Release resources; idempotent. */
  close(): void
}

/** One row from the SQLite driver: a column-name keyed record of column values. */
type SqliteRow = Record<string, null | number | bigint | string | NodeJS.NonSharedUint8Array | undefined>

/** @param value - a column value the account table stores as text or an integer. */
function isStoredValue(value: SqliteRow[string]): value is string | number {
  return typeof value === 'string' || typeof value === 'number'
}

/**
 * Read one account row out of the driver's result record.
 * @param row - the row the statement returned.
 * @returns the account columns, with an unreadable status falling back to the table default.
 */
function accountRow(row: SqliteRow): AccountRow {
  const text = (column: string): string | null => isStoredValue(row[column]) ? String(row[column]) : null
  return {
    username: text('username') ?? '',
    created_at: text('created_at'),
    last_login_at: text('last_login_at'),
    status: text('status') ?? 'approved',
    model_self_service: typeof row['model_self_service'] === 'number' ? row['model_self_service'] : 0,
  }
}

/** Is this a unique-constraint violation, i.e. the username already exists? */
function isUniqueViolation(error: unknown): boolean {
  const code = String((error as { code?: unknown } | null)?.code ?? '')
  if (code.startsWith('ERR_SQLITE_CONSTRAINT_UNIQUE') || code === 'SQLITE_CONSTRAINT_UNIQUE') return true
  return /UNIQUE constraint failed/i.test(String((error as { message?: unknown } | null)?.message ?? ''))
}

/**
 * Tag any store failure with `dbDown`, which the HTTP layer answers with 503.
 * @param error - the original failure.
 * @returns the tagged error.
 */
export function databaseDown(error: unknown): Error {
  const cause = error instanceof Error ? error : new Error(String(error))
  const tagged = new Error(`database unavailable: ${cause.message}`)
  ;(tagged as Error & { dbDown?: boolean }).dbDown = true
  tagged.cause = cause
  return tagged
}

/**
 * The built-in SQLite account store.
 *
 * The handle opens lazily and holds one connection; `journal_mode = WAL` keeps a
 * restart or a concurrent verify run off the single-writer lock, and
 * `busy_timeout` makes a second writer wait instead of failing.
 */
export class SqliteStore implements AccountStore {
  readonly label: string
  private readonly file: string
  private readonly table: string
  private database: DatabaseSync | undefined

  /** @param file - absolute file path, or `:memory:` for a test deployment. */
  constructor(file: string, table: string) {
    this.file = file
    this.table = table
    this.label = `sqlite:${file} table=${table}`
  }

  /** Open (once) the handle and apply the pragmas every statement relies on. */
  private handle(): DatabaseSync {
    if (this.database !== undefined) return this.database
    if (this.file !== ':memory:') mkdirSync(dirname(this.file), { recursive: true })
    const database = new DatabaseSync(this.file)
    try {
      database.exec('PRAGMA journal_mode = WAL')
      database.exec('PRAGMA busy_timeout = 5000')
      database.exec('PRAGMA synchronous = FULL')
    } catch (error) {
      database.close()
      throw error
    }
    this.database = database
    // The file carries scrypt verifiers: private whatever the umask. A
    // pre-existing file is tightened too, because this is a secret store.
    if (this.file !== ':memory:') {
      try {
        chmodSync(this.file, 0o600)
      } catch {
        // A file system without POSIX modes keeps the umask's permission; the
        // handle still opens and every statement below works.
      }
    }
    return database
  }

  /** @returns the quoted table identifier used by every statement. */
  private quoted(): string {
    return `"${this.table}"`
  }

  /** @returns the column names currently present in the table. */
  private columns(): string[] {
    return (this.handle().prepare(`PRAGMA table_info(${this.quoted()})`).all() as { name: string }[])
      .map(row => String(row.name))
  }

  async ensureTable(): Promise<string> {
    try {
      this.handle().exec(
        `CREATE TABLE IF NOT EXISTS ${this.quoted()} (
           id                 INTEGER PRIMARY KEY AUTOINCREMENT,
           username           TEXT    NOT NULL UNIQUE,
           password_hash      TEXT    NOT NULL,
           status             TEXT    NOT NULL DEFAULT 'approved',
           model_self_service INTEGER NOT NULL DEFAULT 0,
           created_at         TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
           last_login_at      TEXT
         )`,
      )
      const columns = this.columns()
      if (!columns.includes('status')) {
        this.handle().exec(`ALTER TABLE ${this.quoted()} ADD COLUMN status TEXT NOT NULL DEFAULT 'approved'`)
      }
      if (!columns.includes('model_self_service')) {
        this.handle().exec(`ALTER TABLE ${this.quoted()} ADD COLUMN model_self_service INTEGER NOT NULL DEFAULT 0`)
      }
      return this.table
    } catch (error) {
      throw databaseDown(error)
    }
  }

  async health(): Promise<string> {
    try {
      const row = this.handle().prepare('SELECT 1 AS ok').get() as { ok?: number } | undefined
      return row?.ok === 1 ? 'up' : 'down'
    } catch {
      return 'down'
    }
  }

  async register(username: string, passwordHash: string, status: string): Promise<{ ok: true; status: string } | { ok: false; code: 'exists' }> {
    const safeStatus = ACCOUNT_STATUSES.includes(status) ? status : 'pending'
    try {
      this.handle()
        .prepare(`INSERT INTO ${this.quoted()} (username, password_hash, status) VALUES (?, ?, ?)`)
        .run(username, passwordHash, safeStatus)
      return { ok: true, status: safeStatus }
    } catch (error) {
      if (isUniqueViolation(error)) return { ok: false, code: 'exists' }
      throw databaseDown(error)
    }
  }

  async findByUsername(username: string): Promise<StoredAccount | undefined> {
    try {
      const row = this.handle()
        .prepare(`SELECT username, password_hash, status, model_self_service FROM ${this.quoted()} WHERE username = ? LIMIT 1`)
        .get(username) as StoredAccount | undefined
      return row === undefined ? undefined : { ...row }
    } catch (error) {
      throw databaseDown(error)
    }
  }

  async listUsers(): Promise<AccountRow[]> {
    try {
      const rows = this.handle()
        .prepare(`SELECT username, created_at, last_login_at, status, model_self_service FROM ${this.quoted()} ORDER BY username`)
        .all()
      return rows.map(row => accountRow(row))
    } catch (error) {
      throw databaseDown(error)
    }
  }

  async setStatus(username: string, status: string): Promise<{ ok: true; changed: number }> {
    if (!ACCOUNT_STATUSES.includes(status)) throw new Error(`dsh-login: unknown account status ${JSON.stringify(status)}`)
    try {
      // The guard belongs in the WHERE clause: SQLite's changes() counts every
      // matched row, while a caller reads `changed` as "rows modified".
      const result = this.handle()
        .prepare(`UPDATE ${this.quoted()} SET status = ? WHERE username = ? AND status <> ?`)
        .run(status, username, status)
      return { ok: true, changed: Number(result.changes) }
    } catch (error) {
      throw databaseDown(error)
    }
  }

  async setModelSelfService(username: string, allow: boolean): Promise<{ ok: true; changed: number }> {
    const flag = allow ? 1 : 0
    try {
      const result = this.handle()
        .prepare(`UPDATE ${this.quoted()} SET model_self_service = ? WHERE username = ? AND model_self_service <> ?`)
        .run(flag, username, flag)
      return { ok: true, changed: Number(result.changes) }
    } catch (error) {
      throw databaseDown(error)
    }
  }

  async setPassword(username: string, passwordHash: string): Promise<{ ok: true; changed: number }> {
    try {
      const result = this.handle()
        .prepare(`UPDATE ${this.quoted()} SET password_hash = ? WHERE username = ?`)
        .run(passwordHash, username)
      return { ok: true, changed: Number(result.changes) }
    } catch (error) {
      throw databaseDown(error)
    }
  }

  async touchLastLogin(username: string): Promise<void> {
    try {
      this.handle()
        .prepare(`UPDATE ${this.quoted()} SET last_login_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE username = ?`)
        .run(username)
    } catch {
      // A failed audit stamp never blocks a login that already verified.
    }
  }

  async remove(username: string): Promise<number> {
    try {
      const result = this.handle().prepare(`DELETE FROM ${this.quoted()} WHERE username = ?`).run(username)
      return Number(result.changes)
    } catch (error) {
      throw databaseDown(error)
    }
  }

  close(): void {
    if (this.database === undefined) return
    const database = this.database
    this.database = undefined
    try {
      database.close()
    } catch {
      // Closing an already-closed handle is the intended idempotent outcome.
    }
  }
}
