/**
 * dsh-login — model configuration validation and writes for the gated model
 * pages.
 *
 * DSH deliberately withholds the settings/credentials surface from
 * non-loopback browsers, so an administrator browsing the hub over the LAN
 * cannot use the native Models page, and a regular user's instance may be
 * reached over the LAN too. Both the admin「配置某用户的模型」page and the
 * user「我的模型」page drive the same validated write API through the target
 * instance's own `/api` (`settings/mutate`, `credentials/set`,
 * `credentials/unset`); nothing here touches the hub's own settings.
 *
 * @module @deepseek-ai/dsh-login/model-config
 */
import { KNOWN_APIS, presetById, type ProviderPreset } from './provider-presets.ts'

/** A provider id must be a short, lowercase, path-safe identifier. */
const PROVIDER_ID_PATTERN = /^[a-z][a-z0-9-]{1,31}$/
const API_PATTERN = /^[a-z][a-z0-9-]{1,31}$/
const MAX_TEXT = 200
const MAX_SECRET = 4096

/** One RPC call bound to a target instance. */
export type ModelRpc = (method: string, args: Record<string, unknown>) => Promise<unknown>

/** One path op accepted by `settings/mutate`. */
export interface SettingsPathOp {
  readonly op: 'set' | 'unset'
  readonly path: readonly string[]
  readonly value?: unknown
}

/** A configured provider as `settings/describe` reports it. */
export interface ProviderSummary {
  readonly id: string
  readonly api: string
  readonly baseURL: string
  readonly apiKeyEnv: string
  readonly models: readonly string[]
  /** Whether its credential ref is stored; absent when the provider names none. */
  keyConfigured?: boolean
}

/** The current default provider/model selection. */
export interface DefaultModelSelection {
  readonly provider: string
  readonly model: string
}

/** The model directory read from one instance. */
export interface DescribedModels {
  readonly providers: ProviderSummary[]
  readonly defaultModel?: DefaultModelSelection
}

/** A validated administrator-entered configuration. */
export interface ModelConfigValue {
  readonly providerId: string
  readonly api: string
  readonly baseURL: string
  readonly modelId: string
  readonly modelName: string
  readonly apiKey: string
  readonly setDefault: boolean
}

/** A validated user self-service configuration. */
export interface MyModelsValue {
  readonly providerId: string
  readonly displayName?: string
  readonly profile: Record<string, unknown>
  readonly apiKey?: string
  readonly setDefault?: DefaultModelSelection
}

/** One validation result. */
export type Validated<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string }

/** @param value - any JSON value. @returns whether it is a plain object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** @param input - one form body. @param name - field name. @returns the trimmed string, or `''`. */
function textField(input: Record<string, unknown>, name: string): string {
  const value = input[name]
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * The credential reference one provider's API key is stored under.
 * @param providerId - validated provider id.
 * @returns the `apiKeyEnv` name, e.g. `my-gw` → `MY_GW_API_KEY`.
 */
export function providerRefName(providerId: string): string {
  return `${providerId.replace(/[^A-Za-z0-9]+/g, '_').toUpperCase()}_API_KEY`
}

/**
 * Validate one administrator-entered model configuration.
 * @param input - raw form fields.
 * @returns the normalized value, or a human-readable error.
 */
export function validateModelConfig(input: Record<string, unknown>): Validated<ModelConfigValue> {
  const providerId = textField(input, 'providerId')
  if (!PROVIDER_ID_PATTERN.test(providerId)) {
    return { ok: false, error: 'provider 标识需为 2~32 位小写字母/数字/连字符，且以字母开头' }
  }
  const rawApi = textField(input, 'api')
  const api = rawApi === '' ? 'openai-completions' : rawApi
  if (!API_PATTERN.test(api)) return { ok: false, error: 'api 类型不合法' }
  const baseURL = textField(input, 'baseURL')
  if (!/^https?:\/\/\S+$/.test(baseURL) || baseURL.length > MAX_TEXT) {
    return { ok: false, error: 'baseURL 需为 http(s):// 开头的地址' }
  }
  const modelId = textField(input, 'modelId')
  if (modelId === '' || modelId.length > MAX_TEXT) return { ok: false, error: '模型 ID 不能为空且不超过 200 字符' }
  const modelName = textField(input, 'modelName')
  if (modelName.length > MAX_TEXT) return { ok: false, error: '模型显示名过长' }
  const apiKey = textField(input, 'apiKey')
  if (/[\r\n\u0000]/.test(apiKey) || apiKey.length > MAX_SECRET) return { ok: false, error: 'API key 含非法字符或过长' }
  return {
    ok: true,
    value: {
      providerId,
      api,
      baseURL,
      modelId,
      modelName: modelName === '' ? modelId : modelName,
      apiKey,
      setDefault: input['setDefault'] === true || input['setDefault'] === 'true' || input['setDefault'] === 'on',
    },
  }
}

/**
 * The `llm-pi-ai.providers.<id>` value for one validated configuration.
 * @param cfg - a {@link validateModelConfig} value.
 * @returns the settings value describing the provider route and its one model.
 */
export function providerSettingsValue(cfg: ModelConfigValue): Record<string, unknown> {
  return {
    apiKeyEnv: providerRefName(cfg.providerId),
    api: cfg.api,
    baseURL: cfg.baseURL,
    models: [{ id: cfg.modelId, name: cfg.modelName }],
  }
}

/**
 * Read the provider directory and default selection out of a
 * `settings/describe` answer.
 * @param describeValue - the `settings/describe` value (anything).
 * @returns the configured providers and the current default selection.
 */
export function summarizeModelConfig(describeValue: unknown): DescribedModels {
  const namespaces = isRecord(describeValue) && Array.isArray(describeValue['namespaces'])
    ? describeValue['namespaces']
    : []
  const find = (name: string): Record<string, unknown> | undefined =>
    namespaces.find((candidate): candidate is Record<string, unknown> => isRecord(candidate) && candidate['ns'] === name)
  const providers: ProviderSummary[] = []
  const piAi = find('llm-pi-ai')
  const value = piAi !== undefined && isRecord(piAi['value']) ? piAi['value'] : undefined
  const map = value !== undefined && isRecord(value['providers']) ? value['providers'] : undefined
  if (map !== undefined) {
    for (const [id, raw] of Object.entries(map)) {
      if (!isRecord(raw)) continue
      const models = Array.isArray(raw['models'])
        ? raw['models'].flatMap((model) => {
          if (!isRecord(model) || typeof model['id'] !== 'string' || model['id'] === '') return []
          return [model['id']]
        })
        : []
      providers.push({
        id,
        api: typeof raw['api'] === 'string' ? raw['api'] : '',
        baseURL: typeof raw['baseURL'] === 'string' ? raw['baseURL'] : '',
        apiKeyEnv: typeof raw['apiKeyEnv'] === 'string' ? raw['apiKeyEnv'] : '',
        models,
      })
    }
  }
  const selection = find('agent-default-model')
  const selectionValue = selection !== undefined && isRecord(selection['value']) ? selection['value'] : undefined
  const defaultModel = selectionValue !== undefined
    && typeof selectionValue['provider'] === 'string'
    && typeof selectionValue['model'] === 'string'
    ? { provider: selectionValue['provider'], model: selectionValue['model'] }
    : undefined
  return defaultModel === undefined ? { providers } : { providers, defaultModel }
}

/**
 * Apply one administrator configuration to a target instance through its API.
 * @param rpc - a call bound to the target instance and its session cookie.
 * @param cfg - a {@link validateModelConfig} value.
 * @returns the provider settings value that was written.
 */
export async function applyModelConfig(rpc: ModelRpc, cfg: ModelConfigValue): Promise<Record<string, unknown>> {
  const value = providerSettingsValue(cfg)
  await rpc('settings/mutate', {
    ns: 'llm-pi-ai',
    ops: [{ op: 'set', path: ['providers', cfg.providerId], value }],
    expectedRevision: undefined,
  })
  if (cfg.setDefault) {
    await rpc('settings/mutate', {
      ns: 'agent-default-model',
      ops: setDefaultOps(cfg.providerId, cfg.modelId),
      expectedRevision: undefined,
    })
  }
  if (cfg.apiKey !== '') {
    await rpc('credentials/set', { ref: providerRefName(cfg.providerId), value: cfg.apiKey })
  }
  return value
}

/**
 * @param id - candidate id.
 * @returns true when it matches the provider id rule.
 */
export function isProviderId(id: unknown): boolean {
  return typeof id === 'string' && PROVIDER_ID_PATTERN.test(id)
}

/**
 * Parse the custom form's model field: ids separated by commas, semicolons,
 * or whitespace (including newlines).
 * @param raw - the textarea value.
 * @returns the trimmed non-empty ids in input order.
 */
export function parseModelIds(raw: unknown): string[] {
  const text = typeof raw === 'string' ? raw : ''
  return text
    .split(/[\s,;，；]+/)
    .map(part => part.trim())
    .filter(part => part !== '')
}

/** @param value - one API key input. @returns whether it is wrapped in matching quotes. */
function isQuoted(value: string): boolean {
  const first = value[0]
  if (first !== '"' && first !== "'" && first !== '`') return false
  return value.length > 1 && value.endsWith(first)
}

/**
 * Judge one API-key input with the same rules the DSH Models page applies:
 * printable ASCII, no whitespace; a pasted `NAME=value` environment line and
 * a quoted wrap are rejected.
 * @param draft - the raw input value.
 * @param required - whether an empty field is itself an error.
 * @returns a human message, or undefined when the value is acceptable.
 */
export function apiKeyError(draft: unknown, required = true): string | undefined {
  const raw = typeof draft === 'string' ? draft : ''
  if (raw.length === 0) return required ? '请输入 API 密钥' : undefined
  const value = raw.trim()
  if (value.length === 0) return 'API 密钥不能只包含空白字符'
  if (value.length > MAX_SECRET) return 'API 密钥过长'
  if (!/^[\x21-\x7E]+$/.test(value) || /^[A-Z][A-Z0-9_]*=[^=]/.test(value) || isQuoted(value)) {
    return '该 API 密钥格式错误，请检查（仅粘贴官网签发的原始密钥；不要带引号，也不要整行环境变量）'
  }
  return undefined
}

/**
 * Validate the user self-service add-provider form.
 *
 * - `preset`: the route id is one of the pi-ai catalog presets; the profile
 *   carries only `apiKeyEnv` + `displayName`; the key is required.
 * - `custom`: a route pi-ai does not ship; the profile carries `api`,
 *   `baseURL`, and at least one model. A blank key keeps the existing
 *   profile's credential reference or names none (provider-native auth).
 *
 * A re-save for an id that already has a profile overwrites it.
 * @param input - raw form fields.
 * @param existing - the profile stored at that route, from `settings/describe`.
 * @returns the normalized value, or a human-readable error.
 */
export function validateMyModels(input: Record<string, unknown>, existing: ProviderSummary | undefined): Validated<MyModelsValue> {
  const kind = input['kind'] === 'preset' ? 'preset' : input['kind'] === 'custom' ? 'custom' : undefined
  if (kind === undefined) return { ok: false, error: '缺少表单类型：请选择一个模型公司或自定义' }

  let providerId: string
  let displayName: string | undefined
  let profile: Record<string, unknown>
  let apiKey: string | undefined

  if (kind === 'preset') {
    const preset: ProviderPreset | undefined = presetById(textField(input, 'presetId'))
    if (preset === undefined) return { ok: false, error: '未知的模型公司：请选择页面列出的内置提供方' }
    providerId = preset.id
    displayName = preset.name
    const keyFailure = apiKeyError(input['apiKey'], true)
    if (keyFailure !== undefined) return { ok: false, error: keyFailure }
    apiKey = String(input['apiKey']).trim()
    profile = { apiKeyEnv: providerRefName(providerId), displayName }
  } else {
    const pid = textField(input, 'providerId')
    if (!isProviderId(pid)) {
      return { ok: false, error: 'provider 标识需为 2~32 位小写字母/数字/连字符，且以字母开头' }
    }
    providerId = pid
    const rawName = textField(input, 'displayName')
    if (rawName.length > MAX_TEXT) return { ok: false, error: '显示名过长' }
    displayName = rawName === '' ? undefined : rawName
    const rawApi = textField(input, 'api')
    const api = rawApi === '' ? 'openai-completions' : rawApi
    if (!KNOWN_APIS.includes(api)) return { ok: false, error: 'api 协议不在支持列表内' }
    const baseURL = textField(input, 'baseURL')
    if (!/^https?:\/\/\S+/.test(baseURL) || baseURL.length > MAX_TEXT) {
      return { ok: false, error: 'API 地址需为 http(s):// 开头的地址' }
    }
    const models = parseModelIds(input['models'])
    if (models.length === 0) return { ok: false, error: '请至少填写一个模型 ID（多个用逗号或换行分隔）' }
    const seen = new Set<string>()
    for (const id of models) {
      if (id.length > MAX_TEXT) return { ok: false, error: `模型 ID 过长：${id}` }
      if (seen.has(id)) return { ok: false, error: `模型 ID 重复：${id}` }
      seen.add(id)
    }
    profile = { api, baseURL, models: models.map(id => ({ id })) }
    if (displayName !== undefined) profile['displayName'] = displayName
    const keyFailure = apiKeyError(input['apiKey'], false)
    if (keyFailure !== undefined) return { ok: false, error: keyFailure }
    const rawKey = textField(input, 'apiKey')
    if (rawKey !== '') {
      profile['apiKeyEnv'] = providerRefName(providerId)
      apiKey = rawKey
    } else if (existing !== undefined && existing.apiKeyEnv !== '') {
      profile['apiKeyEnv'] = existing.apiKeyEnv
    }
  }

  let setDefault: DefaultModelSelection | undefined
  const wantsDefault = input['setDefault'] === true || input['setDefault'] === 'true' || input['setDefault'] === 'on'
  if (wantsDefault) {
    const model = textField(input, 'defaultModel')
    if (model === '' || model.length > MAX_TEXT) return { ok: false, error: '已勾选设为默认，但未选择默认模型' }
    if (kind === 'custom') {
      const models = profile['models']
      if (!Array.isArray(models) || !models.some(entry => isRecord(entry) && entry['id'] === model)) {
        return { ok: false, error: '默认模型必须在本次填写的模型列表内' }
      }
    }
    setDefault = { provider: providerId, model }
  }

  const value: MyModelsValue = {
    providerId,
    ...displayName === undefined ? {} : { displayName },
    profile,
    ...apiKey === undefined ? {} : { apiKey },
    ...setDefault === undefined ? {} : { setDefault },
  }
  return { ok: true, value }
}

/**
 * The `agent-default-model` path ops for one provider/model selection.
 * The trailing unset clears a stale `reasoningEffort` the previous default
 * may have left behind.
 * @param provider - route id.
 * @param model - model id.
 * @returns the ordered ops.
 */
export function setDefaultOps(provider: string, model: string): SettingsPathOp[] {
  return [
    { op: 'set', path: ['provider'], value: provider },
    { op: 'set', path: ['model'], value: model },
    { op: 'unset', path: ['reasoningEffort'] },
  ]
}

/**
 * The ops that clear the default selection, used when the provider it names
 * is being deleted: leaving the selection on a missing provider breaks later
 * sessions. Clearing it falls back to the profile's built-in default.
 * @returns the ordered ops.
 */
export function clearDefaultOps(): SettingsPathOp[] {
  return [
    { op: 'unset', path: ['provider'] },
    { op: 'unset', path: ['model'] },
    { op: 'unset', path: ['reasoningEffort'] },
  ]
}

/**
 * Apply one self-service add/overwrite through the instance's own API.
 * Order: profile, then key, then default.
 * @param rpc - a call bound to this instance's own `/api`.
 * @param value - a {@link validateMyModels} value.
 */
export async function applyMyModels(rpc: ModelRpc, value: MyModelsValue): Promise<void> {
  await rpc('settings/mutate', {
    ns: 'llm-pi-ai',
    ops: [{ op: 'set', path: ['providers', value.providerId], value: value.profile }],
    expectedRevision: undefined,
  })
  if (value.apiKey !== undefined) {
    await rpc('credentials/set', { ref: providerRefName(value.providerId), value: value.apiKey })
  }
  if (value.setDefault !== undefined) {
    await rpc('settings/mutate', {
      ns: 'agent-default-model',
      ops: setDefaultOps(value.setDefault.provider, value.setDefault.model),
      expectedRevision: undefined,
    })
  }
}

/**
 * Remove one provider the way the DSH native page does: the page-managed
 * credential first, then the profile itself. Only the conventional
 * `<ID>_API_KEY` reference is unset; a hand-written environment variable is
 * left alone.
 * @param rpc - a call bound to this instance's own `/api`.
 * @param providerId - a validated route id.
 * @param profile - the stored profile at that route, or undefined.
 */
export async function applyMyModelDelete(rpc: ModelRpc, providerId: string, profile: ProviderSummary | undefined): Promise<void> {
  const ref = profile !== undefined && profile.apiKeyEnv !== '' ? profile.apiKeyEnv : undefined
  if (ref !== undefined && ref === providerRefName(providerId)) {
    await rpc('credentials/unset', { ref })
  }
  await rpc('settings/mutate', {
    ns: 'llm-pi-ai',
    ops: [{ op: 'unset', path: ['providers', providerId] }],
    expectedRevision: undefined,
  })
}
