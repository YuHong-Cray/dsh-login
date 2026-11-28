/**
 * dsh-login — the per-user「普通用户能否自行设置模型」policy mirror.
 *
 * The administrator's decision lives in the account table (`model_self_service`)
 * and is flipped from the user-management console. A regular user's instance
 * carries no database by design, so the hub mirrors the decision into that
 * user's own DSH_HOME as `dsh-login-model-policy.json`; the instance reads it
 * fresh on every self-service request, which makes a toggle take effect
 * without restarting the instance and without the hub being online.
 *
 * FAIL CLOSED: a missing, unreadable, or malformed file means DENIED. Every
 * instance provisioned before this file existed therefore starts denied, and
 * a restored backup converges back to the database's decision on the next
 * ensure.
 *
 * The file is a policy switch, not a secret: it carries only
 * `{ allowSelfService, updatedAt }` and is written 0644 so a tenant uid (the
 * instance's own account under `isolation: "uid"`) can read it.
 *
 * @module @deepseek-ai/dsh-login/model-policy
 */
import { mkdirSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

/** File name inside one user's DSH_HOME. */
export const MODEL_POLICY_FILE = 'dsh-login-model-policy.json'

/**
 * @param dshHome - one user's DSH_HOME.
 * @returns the absolute path of the policy mirror.
 */
export function modelPolicyPath(dshHome: string): string {
  return join(dshHome, MODEL_POLICY_FILE)
}

/**
 * Interpret the account table's `model_self_service` column.
 * @param value - the raw column value (number, string, or boolean).
 * @returns true only for an explicit allow.
 */
export function policyFromColumn(value: unknown): boolean {
  return value === 1 || value === '1' || value === true
}

/**
 * Interpret one policy document.
 * @param raw - the file text or any value.
 * @returns true only for an explicit `{"allowSelfService": true}` document.
 */
export function parseModelPolicy(raw: unknown): boolean {
  if (typeof raw !== 'string') return false
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return false
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return false
  return (parsed as Record<string, unknown>)['allowSelfService'] === true
}

/**
 * Read the decision for one DSH_HOME. Never throws: any failure (absent file,
 * permissions, malformed JSON) is a denial, the documented default.
 * @param dshHome - one user's DSH_HOME.
 * @returns true when self-service is explicitly allowed.
 */
export async function readModelPolicy(dshHome: string): Promise<boolean> {
  try {
    return parseModelPolicy(await readFile(modelPolicyPath(dshHome), 'utf8'))
  } catch {
    return false
  }
}

/**
 * Mirror one decision into a DSH_HOME, creating the directory when needed.
 * @param dshHome - one user's DSH_HOME.
 * @param allow - the administrator's decision.
 * @returns the boolean that was written.
 * @throws when the file cannot be written; the caller decides how loud to be,
 *   because the database row is authoritative and the next ensure re-mirrors it.
 */
export async function writeModelPolicy(dshHome: string, allow: boolean): Promise<boolean> {
  const path = modelPolicyPath(dshHome)
  mkdirSync(dirname(path), { recursive: true })
  const value = allow
  // 0644: the content is a policy switch, and a tenant uid must be able to
  // read the mirror the hub writes into its home.
  await writeFile(path, `${JSON.stringify({ allowSelfService: value, updatedAt: new Date().toISOString() }, null, 2)}\n`, { mode: 0o644 })
  return value
}
