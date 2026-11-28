/** Unit coverage of the model configuration, presets, and policy mirror. */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  apiKeyError,
  applyMyModelDelete,
  clearDefaultOps,
  isProviderId,
  parseModelIds,
  providerRefName,
  setDefaultOps,
  summarizeModelConfig,
  validateModelConfig,
  validateMyModels,
  type ModelRpc,
} from '../src/model-config.ts'
import { parseModelPolicy, policyFromColumn, readModelPolicy, writeModelPolicy } from '../src/model-policy.ts'
import { listPresets, presetById } from '../src/provider-presets.ts'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** One scratch directory. */
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-login-models-'))
  roots.push(dir)
  return dir
}

describe('provider presets', () => {
  it('lists the catalog presets and resolves one by id', () => {
    expect(listPresets().length).toBeGreaterThanOrEqual(8)
    expect(presetById('deepseek')?.name).toBe('DeepSeek')
    expect(presetById('missing')).toBeUndefined()
  })

  it('derives the credential reference from the route id', () => {
    expect(providerRefName('deepseek')).toBe('DEEPSEEK_API_KEY')
    expect(providerRefName('my-gw')).toBe('MY_GW_API_KEY')
  })
})

describe('administrator model configuration', () => {
  it('accepts a complete configuration and rejects malformed fields', () => {
    const ok = validateModelConfig({
      providerId: 'my-gw', api: 'openai-completions', baseURL: 'https://gw.example/v1',
      modelId: 'm1', modelName: '', apiKey: 'sk-test', setDefault: 'on',
    })
    expect(ok.ok).toBe(true)
    if (!ok.ok) return
    expect(ok.value.modelName).toBe('m1')
    expect(ok.value.setDefault).toBe(true)
    expect(validateModelConfig({ providerId: 'Bad', baseURL: 'https://x', modelId: 'm' }).ok).toBe(false)
    expect(validateModelConfig({ providerId: 'ok', baseURL: 'ftp://x', modelId: 'm' }).ok).toBe(false)
    expect(validateModelConfig({ providerId: 'ok', baseURL: 'https://x', modelId: '' }).ok).toBe(false)
  })

  it('reads providers and the default out of settings/describe', () => {
    const summary = summarizeModelConfig({
      namespaces: [
        {
          ns: 'llm-pi-ai',
          value: {
            providers: {
              deepseek: {
                api: 'openai-completions',
                baseURL: 'https://api.deepseek.com',
                apiKeyEnv: 'DEEPSEEK_API_KEY',
                models: [{ id: 'deepseek-v4-flash', name: 'Flash' }, { bad: true }],
              },
            },
          },
        },
        { ns: 'agent-default-model', value: { provider: 'deepseek', model: 'deepseek-v4-flash' } },
      ],
    })
    expect(summary.providers).toEqual([{
      id: 'deepseek',
      api: 'openai-completions',
      baseURL: 'https://api.deepseek.com',
      apiKeyEnv: 'DEEPSEEK_API_KEY',
      models: ['deepseek-v4-flash'],
    }])
    expect(summary.defaultModel).toEqual({ provider: 'deepseek', model: 'deepseek-v4-flash' })
    expect(summarizeModelConfig(undefined)).toEqual({ providers: [] })
  })
})

describe('user self-service validation', () => {
  it('accepts a preset with its key and derives the profile', () => {
    const parsed = validateMyModels({ kind: 'preset', presetId: 'deepseek', apiKey: 'sk-abc123' }, undefined)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.value.providerId).toBe('deepseek')
    expect(parsed.value.profile).toEqual({ apiKeyEnv: 'DEEPSEEK_API_KEY', displayName: 'DeepSeek' })
    expect(parsed.value.apiKey).toBe('sk-abc123')
  })

  it('requires a key for a preset', () => {
    const parsed = validateMyModels({ kind: 'preset', presetId: 'deepseek', apiKey: '' }, undefined)
    expect(parsed.ok).toBe(false)
    expect(!parsed.ok && parsed.error).toContain('API')
  })

  it('accepts a custom provider, parses its models, and keeps an existing key reference', () => {
    const parsed = validateMyModels({
      kind: 'custom', providerId: 'my-gw', displayName: 'My GW', api: 'openai-completions',
      baseURL: 'https://gw.example/v1', models: 'm1, m2\nm3', apiKey: '',
    }, { id: 'my-gw', api: '', baseURL: '', apiKeyEnv: 'MY_GW_API_KEY', models: [] })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.value.profile['models']).toEqual([{ id: 'm1' }, { id: 'm2' }, { id: 'm3' }])
    expect(parsed.value.profile['apiKeyEnv']).toBe('MY_GW_API_KEY')
    expect(parsed.value.apiKey).toBeUndefined()
  })

  it('validates the default model against the custom list', () => {
    const bad = validateMyModels({
      kind: 'custom', providerId: 'my-gw', baseURL: 'https://gw.example/v1', models: 'm1',
      setDefault: 'true', defaultModel: 'm2',
    }, undefined)
    expect(bad.ok).toBe(false)
    const good = validateMyModels({
      kind: 'custom', providerId: 'my-gw', baseURL: 'https://gw.example/v1', models: 'm1',
      setDefault: 'true', defaultModel: 'm1',
    }, undefined)
    expect(good.ok).toBe(true)
    if (good.ok) expect(good.value.setDefault).toEqual({ provider: 'my-gw', model: 'm1' })
  })

  it('rejects quoted or environment-line API keys', () => {
    expect(apiKeyError('sk-abc')).toBeUndefined()
    expect(apiKeyError('')).toBe('请输入 API 密钥')
    expect(apiKeyError('"sk-abc"')).toContain('格式错误')
    expect(apiKeyError('DEEPSEEK_API_KEY=sk-abc')).toContain('格式错误')
    expect(apiKeyError('sk-abc def')).toContain('格式错误')
  })

  it('parses provider ids and model lists', () => {
    expect(isProviderId('deepseek')).toBe(true)
    expect(isProviderId('Deep')).toBe(false)
    expect(parseModelIds('a, b；c\nd')).toEqual(['a', 'b', 'c', 'd'])
    expect(parseModelIds('')).toEqual([])
  })

  it('builds the default-model ops and deletes only the managed key', async () => {
    expect(setDefaultOps('p', 'm')).toEqual([
      { op: 'set', path: ['provider'], value: 'p' },
      { op: 'set', path: ['model'], value: 'm' },
      { op: 'unset', path: ['reasoningEffort'] },
    ])
    expect(clearDefaultOps()).toEqual([
      { op: 'unset', path: ['provider'] },
      { op: 'unset', path: ['model'] },
      { op: 'unset', path: ['reasoningEffort'] },
    ])
    const calls: { method: string; args: Record<string, unknown> }[] = []
    const rpc: ModelRpc = async (method, args) => {
      calls.push({ method, args })
      return undefined
    }
    await applyMyModelDelete(rpc, 'deepseek', { id: 'deepseek', api: '', baseURL: '', apiKeyEnv: 'DEEPSEEK_API_KEY', models: [] })
    expect(calls.map(call => call.method)).toEqual(['credentials/unset', 'settings/mutate'])
    calls.length = 0
    await applyMyModelDelete(rpc, 'deepseek', undefined)
    expect(calls.map(call => call.method)).toEqual(['settings/mutate'])
  })
})

describe('model policy mirror', () => {
  it('fails closed and round-trips an explicit allow', async () => {
    const dir = scratch()
    expect(parseModelPolicy('{"allowSelfService":true}')).toBe(true)
    expect(parseModelPolicy('{"allowSelfService":false}')).toBe(false)
    expect(parseModelPolicy('not json')).toBe(false)
    expect(parseModelPolicy({ allowSelfService: true })).toBe(false)
    expect(policyFromColumn(1)).toBe(true)
    expect(policyFromColumn('1')).toBe(true)
    expect(policyFromColumn(0)).toBe(false)
    expect(await readModelPolicy(dir)).toBe(false)
    await writeModelPolicy(dir, true)
    expect(await readModelPolicy(dir)).toBe(true)
    expect(JSON.parse(readFileSync(join(dir, 'dsh-login-model-policy.json'), 'utf8'))).toMatchObject({ allowSelfService: true })
    await writeModelPolicy(dir, false)
    expect(await readModelPolicy(dir)).toBe(false)
  })
})
