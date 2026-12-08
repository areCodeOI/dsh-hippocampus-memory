import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, test } from 'node:test'
import {
  HUB_DEFAULTS,
  analyzeText,
  classifyFact,
  decideCapture,
  isTaskLike,
} from '../lib/memory-hub.js'
import { MemoryStore } from '../lib/store.js'
import { executeHubRecall } from '../lib/hub-runner.js'

const dirs = []
const stores = []
function makeStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-reg-'))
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

test('regression: low-score clauses are NOT dragged in by one strong clause', () => {
  const text = '记住：我的项目统一使用 PostgreSQL 16。其他的呢开源项目有没有。'
  const decision = decideCapture([user(text)], { writeThreshold: 0.55 })
  assert.ok(decision.candidates.length >= 1)
  for (const c of decision.candidates) {
    assert.ok(c.score >= 0.55, `candidate "${c.content}" score=${c.score} must meet the write threshold`)
  }
  assert.ok(
    decision.suppressed.some((s) => s.reason === 'below-write-threshold'),
    'the weak clause must be explicitly suppressed',
  )
})

test('regression: task instructions are not promoted to persona/semantic', () => {
  const samples = [
    'Implement: a small Rust table lyric_pins (track_id PK, source_id, payload, created_at)',
    'Build a REAL second Tauri window named "lyric": transparent, decorations false',
    'Do not break the existing window-geometry debounce logic (when maximized it must only write)',
    'Working dir E:/Code/win. Find the task on the board whose subject starts with P0',
    '改完必须跑 npm run lint:colors',
    'Use PATH=/e/oiapi-testbench/tools/node-v22.23.4-win-x64:$PATH for node/npm/tauri CLI.',
  ]
  for (const text of samples) {
    assert.equal(isTaskLike(text), true, `should be task-like: ${text}`)
    const c = classifyFact(analyzeText(text), 'user')
    assert.ok(c.kind !== 'persona' && c.kind !== 'semantic', `task prompt became ${c.kind}: ${text}`)
    assert.equal(c.taskLike, true)
    assert.ok(c.importance <= 4, `task importance ${c.importance} too high: ${text}`)
  }
})

test('regression: stable preferences still reach persona and are not task-like', () => {
  for (const text of ['记住：我对花生严重过敏，永远不要给我含花生的食物。', '我喜欢用深色模式，以后都用 pnpm。']) {
    assert.equal(isTaskLike(text), false, `should be durable preference: ${text}`)
    const c = classifyFact(analyzeText(text), 'user')
    assert.equal(c.kind, 'persona')
    assert.ok(c.importance >= 8)
  }
})

test('regression: technical "always-on-top" no longer reads as a stable preference', () => {
  const a = analyzeText('If ANY step fails, degrade gracefully to a normal always-on-top window above the taskbar.')
  assert.equal(Object.prototype.hasOwnProperty.call(a.scores, 'preference'), false)
  assert.equal(Object.prototype.hasOwnProperty.call(a.scores, 'explicit'), false)
})

test('regression: recall defaults are quieter', () => {
  assert.equal(HUB_DEFAULTS.recallDefaultLimit, 3)
  assert.equal(HUB_DEFAULTS.recallMaxChars, 800)
  assert.equal(HUB_DEFAULTS.recallMinScore, 0.25)
})

test('regression: legacy auto-approved task prompts are never injected', () => {
  const store = makeStore()
  // Shape produced by the old hub: persona@10, approved, no taskLike metadata.
  store.add({
    content: 'Implement: a small Rust table lyric_pins (track_id PK, source_id, payload) with a real migration.',
    kind: 'persona',
    importance: 10,
    confirmed: true,
    metadata: { autoCapture: { review: 'approved' }, memoryHub: { autoApproved: true } },
  })
  store.add({
    content: '用户决定项目统一使用 pnpm 管理依赖。',
    kind: 'semantic',
    importance: 8,
    confirmed: true,
  })
  const decision = { shouldRead: true, query: '用户决定项目统一使用 pnpm 管理依赖', limit: 4, minScore: 0, maxChars: 800, maxQueryChars: 1000 }
  const base = { kind: 'enter', messages: [{ id: 'u', role: 'user', content: [{ type: 'text', text: '项目依赖？' }] }] }
  const result = executeHubRecall(store, decision, base, { namespace: 'default' })
  assert.equal(result.messages.length, 2, 'only the durable fact should be injected')
  assert.doesNotMatch(result.messages[1].content[0].text, /Implement/)
  assert.match(result.messages[1].content[0].text, /pnpm/)
})
