import { clientOnly } from '../../client/tsdown.client.ts'

/**
 * dsh-login's Node half is `src/index.ts`, compiled by its Host face to
 * `lib/types`, with `lib/index.js` beside it. The browser half is the
 * hand-written classic script `src/client.js`, served as the package's
 * `./client` subpath exactly as authored: it registers itself through
 * `window.__ModuleLoader__.load` and imports nothing, so it is not a tsdown
 * input.
 *
 * `clientOnly` keeps both halves off the Host pass, where `lib/types/client.js`
 * would not exist yet; the Client pass runs after the client compiler.
 */
export default clientOnly([
  { name: '@deepseek-ai/dsh-login', entry: ['lib/types/index.js'], outDir: 'lib', format: ['esm'], platform: 'node', target: 'es2024', fixedExtension: false, dts: false, clean: false },
])
