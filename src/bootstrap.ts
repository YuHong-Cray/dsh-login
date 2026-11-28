/**
 * dsh-login — first-run deployment and administrator-login health.
 *
 * Three deployment facts decide what a hub without an administrator does:
 *
 *   - the account store carries the configured administrator name → the gate
 *     serves that account;
 *   - no administrator account of any name exists → the first registration
 *     becomes the administrator (the configured names are preferred, so the
 *     register page offers them);
 *   - configured administrators exist in the store or not, but the store
 *     itself cannot be opened → the login cannot work at all, and the gate
 *     falls back to serving the app without itself.
 *
 * @module @deepseek-ai/dsh-login/bootstrap
 */
import type { HubConfig } from './config.ts'
import type { AccountStore } from './store.ts'
import { SqliteStore } from './store.ts'
import { MysqlStore } from './store-mysql.ts'

/** What the administrator login looks like right now. */
export type AdminState =
  /** At least one configured administrator account exists. */
  | { readonly kind: 'ready' }
  /** No administrator account exists; `registrable` says the first registration may claim the role. */
  | { readonly kind: 'admin-missing'; readonly registrable: boolean }
  /** The account store cannot be read, so no login can be verified. */
  | { readonly kind: 'broken'; readonly reason: string }

/**
 * Build the account store a config selects.
 * @param config - a hub config.
 * @returns the store; the MySQL pool only loads `mysql2` when it first connects,
 *   so a SQLite deployment never needs the optional package.
 */
export function selectStore(config: HubConfig): AccountStore {
  if (config.db.driver === 'sqlite') return new SqliteStore(config.db.file, config.db.table)
  return new MysqlStore(config.db)
}

/**
 * Read the current administrator login state.
 * @param store - the account store.
 * @param isAdmin - whether a name is a configured administrator.
 * @returns the state, with `registrable` true when no administrator exists at all.
 */
export async function resolveAdminState(store: AccountStore, isAdmin: (name: string) => boolean): Promise<AdminState> {
  let accounts
  try {
    await store.ensureTable()
    accounts = await store.listUsers()
  } catch (error) {
    return { kind: 'broken', reason: `the account store ${store.label} cannot be read: ${String((error as Error).message)}` }
  }
  if (accounts.some(account => isAdmin(account.username))) return { kind: 'ready' }
  // A configured administrator name may be an account that is pending or
  // rejected; that account still exists, so the store is not empty and the
  // bootstrap does not hand the role to somebody else. Approving it is the
  // administrator's own next step.
  return { kind: 'admin-missing', registrable: accounts.length === 0 }
}
