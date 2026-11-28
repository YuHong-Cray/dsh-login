/**
 * dsh-login — the optional MySQL account table.
 *
 * A deployment that configures `db.host` + `db.user` + `db.database` uses this
 * driver, which requires the optional `mysql2` package. A deployment that
 * configures nothing gets {@link SqliteStore} instead; the driver selection in
 * `config.ts` owns that decision, and this module is only imported when the
 * config asks for MySQL.
 *
 * `status` and `model_self_service` were added after the first release, so
 * {@link MysqlStore.ensureTable} migrates an existing table with
 * `ALTER TABLE ... ADD COLUMN` and the same defaults the SQLite driver uses:
 * old accounts keep working, and an upgrade never grants self-service.
 *
 * All user input travels through prepared-statement placeholders.
 *
 * @module @deepseek-ai/dsh-login/store-mysql
 */
import type { AccountRow, AccountStore, StoredAccount } from './store.ts'
import { ACCOUNT_STATUSES, databaseDown } from './store.ts'

const ERR_DUP_ENTRY = 1062

/** The MySQL connection fields of one deployment. */
export interface MysqlOptions {
  readonly host: string
  readonly port: number
  readonly user: string
  readonly password: string
  readonly database: string
  readonly table: string
}

/**
 * Read the mysql2 module this driver uses, refusing a package whose surface
 * does not match it.
 * @param loaded - the value the optional dependency import produced.
 * @returns the module's pool factory.
 * @throws when the package does not expose `createPool`.
 */
function mysqlModule(loaded: { createPool?: unknown }): MysqlModule {
  if (typeof loaded.createPool !== 'function') {
    throw new Error('dsh-login: the optional `mysql2` package exposes no createPool; install a supported version')
  }
  return { createPool: loaded.createPool as MysqlModule['createPool'] }
}

/** The slice of mysql2 this driver uses. */
interface MysqlPool {
  query(sql: string, values?: readonly unknown[]): Promise<[unknown, unknown]>
  end(): Promise<void>
}
interface MysqlModule {
  createPool(options: Record<string, unknown>): MysqlPool
}

/**
 * Optional module names stay out of the declared import graph: `mysql2` is an
 * optional dependency, so a deployment that uses the built-in SQLite store
 * never installs it.
 */
const MYSQL_MODULE = 'mysql2/promise'

/**
 * The shared Table account store.
 *
 * The pool opens lazily, so a deployment whose table is briefly unreachable
 * still starts and reports `down` instead of failing activation.
 */
export class MysqlStore implements AccountStore {
  readonly label: string
  private pool: MysqlPool | undefined
  private mysql: MysqlModule | undefined

  constructor(private readonly options: MysqlOptions) {
    this.label = `mysql:${options.host}:${String(options.port)}/${options.database} table=${options.table}`
  }

  /** @returns the quoted table identifier used by every statement. */
  private quoted(): string {
    return `\`${this.options.table}\``
  }

  private async poolInstance(): Promise<MysqlPool> {
    if (this.pool !== undefined) return this.pool
    this.mysql ??= mysqlModule(await import(MYSQL_MODULE))
    this.pool = this.mysql.createPool({
      host: this.options.host,
      port: this.options.port,
      user: this.options.user,
      password: this.options.password,
      database: this.options.database,
      waitForConnections: true,
      connectionLimit: 4,
      connectTimeout: 8000,
    })
    return this.pool
  }

  /** @returns the current column names of the table. */
  private async columns(pool: MysqlPool): Promise<string[]> {
    const [rows] = await pool.query(`SHOW COLUMNS FROM ${this.quoted()}`)
    return (rows as { Field?: unknown }[]).map(row => String(row.Field))
  }

  async ensureTable(): Promise<string> {
    try {
      const pool = await this.poolInstance()
      await pool.query(
        `CREATE TABLE IF NOT EXISTS ${this.quoted()} (
           id            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
           username      VARCHAR(64)  NOT NULL,
           password_hash VARCHAR(255) NOT NULL,
           status        VARCHAR(16)  NOT NULL DEFAULT 'approved',
           model_self_service TINYINT(1) NOT NULL DEFAULT 0,
           created_at    TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
           last_login_at TIMESTAMP    NULL DEFAULT NULL,
           PRIMARY KEY (id),
           UNIQUE KEY uk_username (username)
         ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      )
      const columns = await this.columns(pool)
      if (!columns.includes('status')) {
        await pool.query(`ALTER TABLE ${this.quoted()} ADD COLUMN status VARCHAR(16) NOT NULL DEFAULT 'approved'`)
      }
      if (!columns.includes('model_self_service')) {
        await pool.query(`ALTER TABLE ${this.quoted()} ADD COLUMN model_self_service TINYINT(1) NOT NULL DEFAULT 0`)
      }
      return this.options.table
    } catch (error) {
      throw databaseDown(error)
    }
  }

  async health(): Promise<string> {
    try {
      const [, ] = await (await this.poolInstance()).query('SELECT 1')
      return 'up'
    } catch {
      return 'down'
    }
  }

  async register(username: string, passwordHash: string, status: string): Promise<{ ok: true; status: string } | { ok: false; code: 'exists' }> {
    const safeStatus = ACCOUNT_STATUSES.includes(status) ? status : 'pending'
    try {
      await (await this.poolInstance()).query(
        `INSERT INTO ${this.quoted()} (username, password_hash, status) VALUES (?, ?, ?)`,
        [username, passwordHash, safeStatus],
      )
      return { ok: true, status: safeStatus }
    } catch (error) {
      if ((error as { errno?: unknown }).errno === ERR_DUP_ENTRY) return { ok: false, code: 'exists' }
      throw databaseDown(error)
    }
  }

  async findByUsername(username: string): Promise<StoredAccount | undefined> {
    try {
      const [rows] = await (await this.poolInstance()).query(
        `SELECT username, password_hash, status, model_self_service FROM ${this.quoted()} WHERE username = ? LIMIT 1`,
        [username],
      )
      const row = (rows as StoredAccount[])[0]
      return row === undefined ? undefined : { ...row }
    } catch (error) {
      throw databaseDown(error)
    }
  }

  async listUsers(): Promise<AccountRow[]> {
    try {
      const [rows] = await (await this.poolInstance()).query(
        `SELECT username, created_at, last_login_at, status, model_self_service FROM ${this.quoted()} ORDER BY username`,
      )
      return (rows as Record<string, unknown>[]).map(row => ({
        username: String(row['username']),
        created_at: isoOf(row['created_at']),
        last_login_at: isoOf(row['last_login_at']),
        status: String(row['status'] ?? 'approved'),
        model_self_service: Number(row['model_self_service'] ?? 0),
      }))
    } catch (error) {
      throw databaseDown(error)
    }
  }

  async setStatus(username: string, status: string): Promise<{ ok: true; changed: number }> {
    if (!ACCOUNT_STATUSES.includes(status)) throw new Error(`dsh-login: unknown account status ${JSON.stringify(status)}`)
    try {
      const [result] = await (await this.poolInstance()).query(
        `UPDATE ${this.quoted()} SET status = ? WHERE username = ?`,
        [status, username],
      )
      return { ok: true, changed: Number((result as { affectedRows?: unknown }).affectedRows ?? 0) }
    } catch (error) {
      throw databaseDown(error)
    }
  }

  async setModelSelfService(username: string, allow: boolean): Promise<{ ok: true; changed: number }> {
    try {
      const [result] = await (await this.poolInstance()).query(
        `UPDATE ${this.quoted()} SET model_self_service = ? WHERE username = ?`,
        [allow ? 1 : 0, username],
      )
      return { ok: true, changed: Number((result as { affectedRows?: unknown }).affectedRows ?? 0) }
    } catch (error) {
      throw databaseDown(error)
    }
  }

  async setPassword(username: string, passwordHash: string): Promise<{ ok: true; changed: number }> {
    try {
      const [result] = await (await this.poolInstance()).query(
        `UPDATE ${this.quoted()} SET password_hash = ? WHERE username = ?`,
        [passwordHash, username],
      )
      return { ok: true, changed: Number((result as { affectedRows?: unknown }).affectedRows ?? 0) }
    } catch (error) {
      throw databaseDown(error)
    }
  }

  async touchLastLogin(username: string): Promise<void> {
    try {
      await (await this.poolInstance()).query(
        `UPDATE ${this.quoted()} SET last_login_at = CURRENT_TIMESTAMP WHERE username = ?`,
        [username],
      )
    } catch {
      // A failed audit stamp never blocks a login that already verified.
    }
  }

  async remove(username: string): Promise<number> {
    try {
      const [result] = await (await this.poolInstance()).query(
        `DELETE FROM ${this.quoted()} WHERE username = ?`,
        [username],
      )
      return Number((result as { affectedRows?: unknown }).affectedRows ?? 0)
    } catch (error) {
      throw databaseDown(error)
    }
  }

  close(): void {
    const pool = this.pool
    this.pool = undefined
    void pool?.end().catch(() => {
      // Ending an already-closed pool is the intended idempotent outcome.
    })
  }
}

/** @param value - a Date, an ISO string, or null. @returns ISO text or null. */
function isoOf(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (value instanceof Date) return value.toISOString()
  return String(value)
}
