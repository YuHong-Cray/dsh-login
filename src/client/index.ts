/**
 * dsh-login's browser half is the hand-written classic script `src/client.js`,
 * which registers itself through `window.__ModuleLoader__.load` and imports
 * nothing. This module is what the Client compiler face loads, so the package's
 * client copy has a typed source; it holds no runtime code.
 *
 * @module @deepseek-ai/dsh-login/client
 */

/** The sidebar page type the half registers for an administrator. */
export const USERS_KIND = 'dsh-login-users'

/** The copy namespace the half registers its strings under. */
export const NS = 'dshLogin'
