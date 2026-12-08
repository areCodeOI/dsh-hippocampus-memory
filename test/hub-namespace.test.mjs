import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, test } from 'node:test'
import { MemoryStore } from '../lib/store.js'
import { deriveNamespace, executeHubRecall, runMemoryHub } from '../lib/hub-runner.js'

const dirs = []
const stores = []
function makeStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-ns-'))
  dirs.push(dir)
  const store = new MemoryStore({ dbPath: path.join(dir, 'memory.db') })
  stores.push(store)
  return store
}
afterEach(() => {
  for (const s of stores.splice(0)) { try { s.close() } catch {} }
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

function user(text) {
  return { id: 'u', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }
}

test('namespace: deriveNamespace picks the git repo name, not a generic container', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-repo-'))
  dirs.push(root)
  const repo = path.join(root, 'oiapi-platform')
  const backend = path.join(repo, 'backend', 'src')
  fs.mkdirSync(backend, { recursive: true })
  fs.mkdirSync(path.join(repo, '.git'))
  assert.equal(deriveNamespace(backend), 'oiapi-platform')
  assert.equal(deriveNamespace(repo), 'oiapi-platform')

  // A bare container directory must not become a bucket for every project.
  const container = path.join(root, 'Code')
  fs.mkdirSync(container, { recursive: true })
  assert.equal(deriveNamespace(container), '')
  assert.equal(deriveNamespace(''), '')
  assert.equal(deriveNamespace(undefined), '')
})

test('recall: a high-importance memory from another topic is not injected', () => {
  const store = makeStore()
  // Topic-independent score terms alone used to push this into the top 4.
  store.add({ content: 'QRealy 进度（2026-12-06）：M1 骨架与 M2 首批 39 个功能已完成并真机验证。', kind: 'semantic', importance: 9, confirmed: true })
  store.add({ content: 'OIAPI 的 Go 网关只做入口、反向代理、限流与转发，不做业务鉴权。', kind: 'semantic', importance: 5, confirmed: true })
  const decision = { shouldRead: true, query: 'oiapi 网关 配置', limit: 4, minScore: 0, maxChars: 800, maxQueryChars: 1000 }
  const base = { kind: 'enter', messages: [user('oiapi 网关 配置')] }
  const result = executeHubRecall(store, decision, base, { namespace: 'default' })
  const injected = result.messages[1]?.content?.[0]?.text ?? ''
  assert.match(injected, /网关/)
  assert.doesNotMatch(injected, /QRealy/, 'an unrelated high-weight memory must not leak in')
})

test('namespace: project facts stay isolated while persona stays global', () => {
  const store = makeStore()
  store.add({ content: 'oiapi-platform 的接口配置页在 390px 下会溢出。', kind: 'semantic', importance: 6, namespace: 'oiapi-platform', confirmed: true })
  store.add({ content: 'QRealy 的设置页代理改为点击入口。', kind: 'semantic', importance: 9, namespace: 'qrealy', confirmed: true })
  store.add({ content: '用户偏好用简体中文回答，并且要求先给结论。', kind: 'persona', importance: 9, namespace: 'default', confirmed: true })

  const decision = { shouldRead: true, query: 'oiapi 接口配置页 溢出 简体中文 回答', limit: 5, minScore: 0, maxChars: 900, maxQueryChars: 1000 }
  const result = executeHubRecall(store, decision, { kind: 'enter', messages: [user('x')] }, { namespace: 'oiapi-platform' })
  const injected = result.messages[1]?.content?.[0]?.text ?? ''
  assert.match(injected, /配置页/)
  assert.match(injected, /简体中文/, 'persona must remain cross-project')
  assert.doesNotMatch(injected, /QRealy/, 'another project must stay isolated')
})

test('namespace: hub writes land in the derived project space', () => {
  const store = makeStore()
  const messages = [user('记住：我的项目统一使用 PostgreSQL 16，不要用 MySQL。')]
  runMemoryHub(store, messages, { kind: 'enter', messages }, {
    memoryHub: true, hubNamespace: 'oiapi-platform', hubWriteThreshold: 0,
  }, { seen: new Map(), step: 1, now: 1000 })
  assert.ok(store.search('PostgreSQL', { namespace: 'oiapi-platform', mode: 'recent', updateAccess: false }).count >= 1)
  assert.equal(store.search('PostgreSQL', { namespace: 'default', mode: 'recent', updateAccess: false }).count, 0)
})

test('settings: a row saved by an older build migrates to the new defaults', () => {
  const store = makeStore()
  // Exactly what the previous build persisted: no `version`, old defaults.
  store.db.prepare("INSERT INTO meta (key, value) VALUES ('memory_hub_settings', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(
    JSON.stringify({ enabled: true, recallLimit: 4, recallMaxChars: 1200, recallMinScore: 0.18 }),
  )
  const migrated = store.hubSettings()
  assert.equal(migrated.recallLimit, 3)
  assert.equal(migrated.recallMaxChars, 800)
  assert.equal(migrated.recallMinScore, 0.25)
  assert.equal(migrated.enabled, true, 'an explicit toggle must survive migration')

  // An operator's deliberate choice must NOT be overwritten.
  const other = makeStore()
  other.setHubSettings({ recallLimit: 6, recallMinScore: 0.4 }, {})
  const kept = other.hubSettings()
  assert.equal(kept.recallLimit, 6)
  assert.equal(kept.recallMinScore, 0.4)
})
