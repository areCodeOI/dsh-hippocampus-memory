/**
 * Memory-hub execution layer.
 *
 * `lib/memory-hub.js` is a pure, offline decision engine: it decides WHAT to
 * read, WHAT to remember, and HOW to store it, but never touches the store.
 * This module is the only place that turns those decisions into real reads and
 * writes. It deliberately contains no LLM client, no fetch and no network I/O.
 *
 * The hub is opt-in (`memoryHub: true`). When it is off, callers use the legacy
 * auto-recall / auto-capture paths unchanged.
 */

import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { hubPlan, isTaskLike } from './memory-hub.js'
import { lexicalScore } from './scoring.js'
import { appendAutoRecall } from './auto-recall.js'
import { writeCandidates, textHash } from './auto-capture.js'

export const HUB_SOURCE = 'hippocampus-memory-hub'
export const HUB_INDEX_SOURCE = 'hippocampus-memory-index'

const GENERIC_DIRS = new Set([
  'code', 'src', 'source', 'sources', 'projects', 'project', 'repos', 'repo',
  'workspace', 'workspaces', 'work', 'dev', 'docs', 'documents', 'desktop',
  'home', 'users', 'tmp', 'temp', 'build', 'dist', '.',
])
const NAMESPACE_RE = /^[\w.\-:\u4e00-\u9fff]{1,64}$/u

function sanitizeNamespace(value) {
  const name = String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^\w.\-:\u4e00-\u9fff]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
  return NAMESPACE_RE.test(name) && name !== '.' && name !== '..' ? name : ''
}

/**
 * Derive a project namespace from a working directory.
 *
 * Prefers the enclosing Git repository name so `E:/Code/oiapi-platform/backend`
 * resolves to `oiapi-platform`. Generic container directories (`Code`, `src`,
 * …) yield '' so they fall back to the default space instead of merging every
 * project under one bucket.
 */
export function deriveNamespace(cwd) {
  const dir = String(cwd ?? '').trim()
  if (!dir) return ''
  try {
    let current = path.resolve(dir)
    for (let depth = 0; depth < 5; depth += 1) {
      if (fs.existsSync(path.join(current, '.git'))) {
        const name = sanitizeNamespace(path.basename(current))
        if (name && !GENERIC_DIRS.has(name)) return name
        break
      }
      const parent = path.dirname(current)
      if (parent === current) break
      current = parent
    }
    const name = sanitizeNamespace(path.basename(path.resolve(dir)))
    return name && !GENERIC_DIRS.has(name) ? name : ''
  } catch {
    return ''
  }
}

/** Narrow a raw user/config value to a finite number within [min, max]. */
function num(value, fallback, min, max) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, parsed))
}

/** Normalise one plugin config object into the two option bags the hub wants. */
export function hubOptionsFromConfig(config = {}) {
  const now = num(config.now, Date.now(), 0, Number.MAX_SAFE_INTEGER)
  const readThreshold = num(config.hubReadThreshold, 0.34, 0, 1)
  const writeThreshold = num(config.hubWriteThreshold, 0.55, 0, 1)
  const maxCandidates = Math.floor(num(config.hubCaptureMaxPerTurn, 2, 1, 5))
  const maxChars = Math.floor(num(config.hubRecallMaxChars, 800, 400, 4000))
  const minScore = num(config.hubRecallMinScore, 0.25, 0, 1)
  const limit = Math.floor(num(config.hubRecallLimit, 3, 1, 8))
  const common = {
    namespace: config.hubNamespace ?? config.autoCaptureNamespace ?? '',
    now,
  }
  return {
    now,
    recall: {
      ...common,
      enabled: config.autoRecall !== false,
      recallEnabled: config.autoRecall !== false,
      readThreshold,
      recallMaxChars: maxChars,
      recallMinScore: minScore,
      recallDefaultLimit: limit,
      recallMaxQueryChars: 1000,
    },
    capture: {
      ...common,
      enabled: config.hubCapture !== false,
      captureEnabled: config.hubCapture !== false,
      writeThreshold,
      captureMaxCandidates: maxCandidates,
      captureMaxFactChars: 500,
      captureMaxInputChars: 4000,
      includeAssistant: config.autoCaptureAssistant !== false,
      includeTools: config.autoCaptureToolResults !== false,
    },
  }
}

/** Search + inject recalled memories. Never throws: a failed read must not block a step. */
export function executeHubRecall(store, decision, baseDecision, { namespace = '', logger } = {}) {
  if (!decision?.shouldRead || !decision.query) return baseDecision
  const targetNamespace = namespace || store.namespace
  try {
    const blocked = (name) => {
      if (name !== '*') {
        const policy = store.namespacePolicy(name)
        if (policy.archived || policy.autoRecall === false) return true
      }
      return false
    }
    if (blocked(targetNamespace)) return baseDecision
    const query = decision.query.slice(0, decision.maxQueryChars || 1000)
    const baseOptions = {
      limit: decision.limit,
      mode: 'relevance',
      // A background read must not refresh last_access_at / keep decayed
      // memories alive.
      updateAccess: false,
    }
    const seen = new Set()
    const collected = []
    const collect = (rows) => {
      for (const memory of rows) {
        if (seen.has(memory.id)) continue
        seen.add(memory.id)
        collected.push(memory)
      }
    }
    collect(store.search(query, { ...baseOptions, namespace: targetNamespace }).memories ?? [])
    // User-level preferences are cross-project by nature: a persona fact
    // learned while working on one repo still applies in another. Project
    // facts stay isolated in their own namespace.
    if (targetNamespace !== 'default' && targetNamespace !== '*' && !blocked('default')) {
      collect(store.search(query, { ...baseOptions, namespace: 'default', kinds: ['persona'] }).memories ?? [])
    }
    const memories = collected
      .filter((memory) => {
        if ((memory.score ?? 0) < decision.minScore) return false
        // Unreviewed auto-capture candidates must never reach the model.
        if (memory.metadata?.autoCapture?.review === 'pending') return false
        // One-off task instructions are not background knowledge: injecting
        // them makes the model treat an old command as a current preference.
        if (memory.metadata?.memoryHub?.taskLike === true || isTaskLike(memory.content)) return false
        // Topic gate. retrievalScore gives 27% of the score to weight/recency/
        // confidence/kind, which are topic-independent: a high-importance note
        // from another project can outrank a weak topical match. Require actual
        // lexical evidence so recall cannot drift to an unrelated subject.
        if (lexicalScore(query, memory) <= 0) return false
        if (targetNamespace !== '*') {
          if (memory.namespace === targetNamespace) return true
          const policy = store.namespacePolicy(memory.namespace)
          return !policy.archived && policy.autoRecall !== false
        }
        const policy = store.namespacePolicy(memory.namespace)
        return !policy.archived && policy.autoRecall !== false
      })
      .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
      .slice(0, decision.limit)
    if (!memories.length) return baseDecision
    try {
      store.recordAutoRecall({
        count: memories.length,
        chars: memories.reduce((total, memory) => total + String(memory.content ?? '').length, 0),
      })
      // Index entries that were actually injected count as used, so replay can
      // keep the top layer to what really helps. Separate from decay on purpose.
      if (typeof store.markHubUsed === 'function') {
        store.markHubUsed(memories.map((memory) => memory.id))
      }
    } catch {
      // usage counters are optional
    }
    return appendAutoRecall(baseDecision, memories, { maxChars: decision.maxChars })
  } catch (error) {
    logger?.(`[hippocampus] hub recall failed: ${error instanceof Error ? error.message : String(error)}`)
    return baseDecision
  }
}

/**
 * Prepend the top-layer index so the model knows what memory exists without
 * having to guess that something is searchable. Bounded and namespace-scoped;
 * a failure here must never drop the real recall payload.
 */
export function appendHubIndex(store, decision, { namespace = '', maxEntries = 8, maxChars = 600, logger } = {}) {
  if (!decision || decision.kind !== 'enter' || !Array.isArray(decision.messages)) return decision
  if (typeof store?.hubIndex !== 'function') return decision
  try {
    const spaces = [namespace || store.namespace]
    // User-level preferences are cross-project; advertise them alongside.
    if (!spaces.includes('default')) spaces.push('default')
    const text = store.hubIndex({ namespaces: spaces, maxEntries, maxChars })
    if (!text) return decision
    return {
      ...decision,
      messages: [
        ...decision.messages,
        { id: randomUUID(), role: 'user', source: { kind: HUB_INDEX_SOURCE }, content: [{ type: 'text', text }] },
      ],
    }
  } catch (error) {
    logger?.(`[hippocampus] hub index failed: ${error instanceof Error ? error.message : String(error)}`)
    return decision
  }
}

/** Persist hub candidates through the shared, leased auto-capture writer. */
export function executeHubCapture(store, decision, { limit = 2, sourceSession = null, step = null, seen = null, namespace = '', now = Date.now(), logger, autoApprove = true } = {}) {
  if (!decision?.shouldWrite || !decision.candidates?.length) {
    return { captured: 0, candidates: [], skipped: decision?.reason ?? 'hub-no-candidate', trusted: 0, review: 0 }
  }
  const sources = Array.isArray(decision.sources) ? decision.sources : []
  const keys = sources.map((source) => textHash(String(source?.text ?? '')))
  const key = textHash(keys.join('|') || decision.candidates.map((item) => item.content).join('|'))
  if (seen instanceof Map && (seen.has(key) || keys.every((k) => seen.has(k)))) {
    return { captured: 0, candidates: [], skipped: 'duplicate-step', trusted: 0, review: 0 }
  }
  const limited = decision.candidates.slice(0, Math.max(1, limit))
  // Autonomy: a high-confidence, explicitly-anchored fact written by a human
  // takes effect immediately and can be recalled in the very next turn. Only
  // weaker / machine-derived candidates stay in the human review queue.
  // This is deterministic: no model, no network, no manual step on the hot path.
  const isTrusted = (candidate) =>
    autoApprove &&
    candidate.role === 'user' &&
    candidate.taskLike !== true &&
    Number(candidate.confidence) >= 0.85 &&
    Number(candidate.score) >= decision.writeThreshold &&
    (candidate.kind === 'persona' || candidate.kind === 'semantic')
  const trusted = limited.filter(isTrusted).length
  const review = limited.length - trusted
  try {
    const result = writeCandidates(store, limited, {
      namespace: namespace || decision.candidates[0]?.namespace || '',
      limit,
      sourceSession,
      step,
      seen,
      now,
      key,
      seenKeys: keys,
      decorate: (candidate) => ({
        // Hub decisions classify into persona/semantic/episodic/buffer rather
        // than always episodic.
        tags: [...new Set([...(candidate.tags ?? []), 'memory-hub', 'auto-capture'])],
        metadata: {
          autoCapture: {
            review: isTrusted(candidate) ? 'approved' : 'pending',
            role: candidate.role ?? 'user',
            step,
            cue: candidate.cue,
            personaLike: candidate.personaLike,
            capturedAt: now,
            engine: 'memory-hub',
            hubVersion: 1,
          },
          memoryHub: {
            version: 1,
            deterministic: true,
            llm: false,
            taskLike: candidate.taskLike === true,
            autoApproved: isTrusted(candidate),
            score: candidate.score,
            reason: candidate.reason,
            signals: (candidate.signals ?? []).map((signal) => signal.name),
            writeThreshold: decision.writeThreshold,
          },
        },
      }),
    })
    return { ...result, trusted, review }
  } catch (error) {
    logger?.(`[hippocampus] hub capture failed: ${error instanceof Error ? error.message : String(error)}`)
    return { captured: 0, candidates: limited, skipped: 'error', trusted, review }
  }
}

/**
 * One pre-step turn: plan → read → write. Returns the (possibly augmented)
 * agent decision plus a compact, log-safe summary for the host plugin.
 */
export function runMemoryHub(store, messages, baseDecision, config = {}, context = {}) {
  const options = hubOptionsFromConfig({ ...config, now: context.now ?? Date.now() })
  // Spread `options.now` into the top level too: hubPlan() reads it as `at`.
  const plan = hubPlan(messages, { ...options, now: options.now })
  const projectNamespace = config.hubNamespace || config.autoCaptureNamespace || ''
  // Recall reads the project space; persona facts still come from `default`.
  const namespace = projectNamespace || config.autoRecallNamespace || config.hubNamespace || ''
  const finalDecision = executeHubRecall(store, plan.recall, baseDecision, {
    namespace,
    logger: context.logger,
  })
  // The index is the always-loaded layer; recall bodies only follow a query.
  const withIndex = config.hubIndex === false
    ? finalDecision
    : appendHubIndex(store, finalDecision, {
      namespace,
      maxEntries: Math.floor(num(config.hubIndexMaxEntries, 8, 1, 40)),
      maxChars: Math.floor(num(config.hubIndexMaxChars, 600, 200, 4000)),
      logger: context.logger,
    })
  const capture = executeHubCapture(store, plan.capture, {
    limit: options.capture.captureMaxCandidates,
    namespace: projectNamespace,
    sourceSession: context.sourceSession ?? null,
    step: context.step ?? null,
    seen: context.seen,
    now: options.now,
    logger: context.logger,
    autoApprove: config.hubAutoApprove !== false,
  })
  return {
    decision: withIndex,
    plan,
    capture,
    summary: {
      engine: 'memory-hub',
      llm: false,
      deterministic: true,
      read: plan.recall.shouldRead,
      readScore: plan.recall.score,
      readSuppressedBy: plan.recall.suppressedBy,
      write: plan.capture.shouldWrite,
      writeScore: plan.capture.score,
      captured: capture.captured ?? 0,
      trusted: capture.trusted ?? 0,
      review: capture.review ?? 0,
      candidates: plan.capture.candidates.length,
      suppressed: plan.capture.suppressed.length,
    },
  }
}

/** Stable hash helper re-exported for callers that keep their own seen map. */
export function hubSeenKey(messages = []) {
  return createHash('sha256')
    .update(messages.map((message) => String(message?.id ?? '')).join('|'))
    .digest('hex')
    .slice(0, 24)
}
