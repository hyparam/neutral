// @ts-check
// Unknown is not empty (LLP 0002): a failed required read must never certify rest, open
// admission, recycle, or select a repo-hygiene initiative — while a healthy empty
// observation still does. Drives the real collectObserve / collectIdle / CLI paths with
// an injected exec, fully offline.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { collectIdle, idleCommand } from '../src/commands/idle.js'
import { collectObserve, observeCommand } from '../src/commands/observe.js'

/** @typedef {'repo'|'open'|'merged'|'disposed'|'history'|'issues'|'view'|'branches'} Family */

/**
 * @param {{ fail?: Family[], malformed?: Family[], prs?: any[], views?: Record<number, any> }} [cfg]
 * @returns {import('../src/git.js').run}
 */
function world({ fail = [], malformed = [], prs = [], views = {} } = {}) {
  /** @param {Family} f @param {string} ok */
  const answer = (f, ok) => {
    if (fail.includes(f)) throw new Error('boom: token=SECRET-123')
    return malformed.includes(f) ? '{not json' : ok
  }
  return async (cmd, args) => {
    if (cmd === 'git' && args[0] === 'rev-parse') return answer('repo', 'true\n')
    if (cmd === 'git' && args[0] === 'for-each-ref') return answer('branches', '')
    if (cmd === 'git') return ''
    if (cmd === 'gh' && args[0] === 'pr' && args[1] === 'list') {
      const fields = args[args.indexOf('--json') + 1]
      if (args.includes('merged')) return answer('merged', '[]')
      if (fields.includes('closedAt')) return answer('disposed', '[]')
      if (fields.includes('headRefOid')) return answer('history', '[]')
      return answer('open', JSON.stringify(prs.map(p => ({ number: p.number, headRefName: p.headRefName }))))
    }
    if (cmd === 'gh' && args[0] === 'pr' && args[1] === 'view') return answer('view', JSON.stringify(views[Number(args[2])]))
    if (cmd === 'gh' && args[0] === 'issue' && args[1] === 'list') {
      return answer('issues', JSON.stringify([{ number: 7, title: 'x', labels: [{ name: 'neutral:fix' }, { name: 'neutral:stuck' }] }]))
    }
    throw new Error('unexpected ' + cmd + ' ' + args.join(' '))
  }
}

/** @param {number} number @param {string} head */
function heldView(number, head) {
  return {
    number, headRefName: head, baseRefName: 'main', isDraft: false,
    mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', statusCheckRollup: [],
    headRefOid: 'abc1234', body: '<!-- neutral-review: abc1234 -->',
    comments: [{ author: { login: 'phil' }, body: '<!-- neutral-ship-risk: abc1234 low e4 v1 -->\nproof', createdAt: '1' }]
  }
}

/** @template T @param {(repo: string) => Promise<T>} fn */
async function inTmpRepo(fn) {
  const repo = mkdtempSync(join(tmpdir(), 'neutral-obsfail-'))
  try { return await fn(repo) } finally { rmSync(repo, { recursive: true, force: true }) }
}

/**
 * @param {any} s
 * @param {string} family
 */
function assertFailClosed(s, family) {
  assert.equal(s.idle, false)
  assert.equal(s.recycle, false)
  assert.equal(s.initiative, null)
  assert.equal(s.admission.open, false)
  assert.equal(s.admission.available, 0)
  assert.equal(s.admission.known, false)
  assert.equal(s.observationFailed, true)
  assert.ok(s.observationFailures.includes(family), `${family} in ${s.observationFailures}`)
  assert.ok(s.blockers.some((/** @type {any} */ b) => b.family === 'observation' && b.target === family && /observation-failed/.test(b.reason)))
}

const HUGE_CTX = () => 900_000

test('healthy empty observation still certifies rest (control)', () => inTmpRepo(async repo => {
  const s = await collectIdle(repo, world({ prs: [{ number: 1, headRefName: 'integration/x' }], views: { 1: heldView(1, 'integration/x') } }), HUGE_CTX)
  assert.equal(s.idle, true)
  assert.equal(s.recycle, true)
  assert.equal(s.observationFailed, false)
  assert.deepEqual(s.observationFailures, [])
  assert.equal(s.admission.known, true)
  assert.equal(s.admission.open, true)
}))

for (const [family, label] of /** @type {Array<[Family, string]>} */ ([
  ['repo', 'repository context'],
  ['open', 'open PR list'],
  ['merged', 'merged adoption list'],
  ['disposed', 'autophagy disposition history'],
  ['history', 'PR history'],
  ['issues', 'labelled issue list']
])) {
  for (const mode of ['fail', 'malformed']) {
    if (family === 'repo' && mode === 'malformed') continue
    test(`collectIdle: ${mode} ${family} read ⇒ unknown, never idle/recycle/initiative/admission`, () => inTmpRepo(async repo => {
      // A (stuck, so non-blocking) fix issue is always listed so the history read runs.
      const exec = world({ [mode === 'fail' ? 'fail' : 'malformed']: [family] })
      const s = await collectIdle(repo, exec, HUGE_CTX)
      assertFailClosed(s, label)
    }))
  }
}

test('collectIdle: a PR whose health read fails stays in the decision as unknown', () => inTmpRepo(async repo => {
  const exec = world({
    prs: [{ number: 1, headRefName: 'integration/x' }, { number: 2, headRefName: 'integration/y' }],
    views: { 1: heldView(1, 'integration/x'), 2: undefined }
  })
  const s = await collectIdle(repo, exec, HUGE_CTX)
  assertFailClosed(s, 'PR health read')
}))

test('collectIdle: a PR view with the wrong number is rejected, not trusted', () => inTmpRepo(async repo => {
  const exec = world({ prs: [{ number: 1, headRefName: 'integration/x' }], views: { 1: heldView(99, 'integration/x') } })
  assertFailClosed(await collectIdle(repo, exec, HUGE_CTX), 'PR health read')
}))

test('collectIdle: every observation failing together stays fail-closed', () => inTmpRepo(async repo => {
  const exec = world({ fail: ['repo', 'open', 'merged', 'disposed', 'history', 'issues', 'branches'] })
  const s = await collectIdle(repo, exec, HUGE_CTX)
  assert.equal(s.idle, false)
  assert.equal(s.recycle, false)
  assert.equal(s.initiative, null)
  assert.equal(s.admission.open, false)
  assert.ok(s.observationFailures.length >= 5)
}))

test('collectIdle: failure output never carries raw command text', () => inTmpRepo(async repo => {
  const s = await collectIdle(repo, world({ fail: ['open', 'disposed'] }), HUGE_CTX)
  assert.ok(!JSON.stringify(s).includes('SECRET-123'))
}))

test('collectIdle: known blockers and used slots are retained alongside the uncertainty', () => inTmpRepo(async repo => {
  const exec = world({ fail: ['disposed'], prs: [{ number: 1, headRefName: 'integration/x' }], views: { 1: { ...heldView(1, 'integration/x'), body: '' } } })
  const s = await collectIdle(repo, exec, HUGE_CTX)
  assertFailClosed(s, 'autophagy disposition history')
  assert.ok(s.blockers.some((/** @type {any} */ b) => b.target === 'pr#1'), 'real PR blocker kept')
  assert.equal(s.admission.used, 1, 'known used slots reported as a lower bound')
}))

test('collectIdle: a later healthy observation recovers (no stale failure state)', () => inTmpRepo(async repo => {
  assertFailClosed(await collectIdle(repo, world({ fail: ['open'] }), HUGE_CTX), 'open PR list')
  const s = await collectIdle(repo, world(), HUGE_CTX)
  assert.equal(s.idle, true)
  assert.equal(s.observationFailed, false)
}))

test('collectIdle: failed disposition history does not turn unknown cooldown into never-run cleanup', () => inTmpRepo(async repo => {
  const healthy = await collectIdle(repo, world(), () => 1)
  assert.equal(healthy.initiative, 'cleanup')
  const failed = await collectIdle(repo, world({ fail: ['disposed'] }), () => 1)
  assert.equal(failed.initiative, null)
}))

test('collectObserve: failure is a gap, never neutral, with admission closed', () => inTmpRepo(async repo => {
  const o = await collectObserve(repo, world({ fail: ['open'] }))
  assert.equal(o.neutral, false)
  assert.equal(o.observationFailed, true)
  assert.equal(o.admission.open, false)
  assert.ok(o.gaps.some(g => g.family === 'observation'))
  const ok = await collectObserve(repo, world())
  assert.equal(ok.neutral, true)
  assert.deepEqual(ok.observationFailures, [])
}))

/**
 * @param {() => Promise<number>} fn
 * @returns {Promise<{ code: number, out: string }>}
 */
async function captureStdout(fn) {
  const real = process.stdout.write
  let out = ''
  // Only the CLI's own string writes are captured; the test runner's buffers pass through.
  process.stdout.write = /** @type {any} */ ((/** @type {any} */ chunk, /** @type {any[]} */ ...rest) => {
    if (typeof chunk === 'string') { out += chunk; return true }
    return real.call(process.stdout, chunk, ...rest)
  })
  try {
    return { code: await fn(), out }
  } finally {
    process.stdout.write = real
  }
}

test('CLI: observe and idle exit 2 with JSON reporting the uncertainty; healthy runs exit 0', () => inTmpRepo(async repo => {
  const bad = await captureStdout(() => observeCommand(repo, ['--json'], world({ fail: ['issues'] })))
  assert.equal(bad.code, 2)
  const badJson = JSON.parse(bad.out)
  assert.equal(badJson.neutral, false)
  assert.deepEqual(badJson.observationFailures, ['labelled issue list'])

  const badIdle = await captureStdout(() => idleCommand(repo, ['--json'], world({ fail: ['repo'] }), HUGE_CTX))
  assert.equal(badIdle.code, 2)
  const idleJson = JSON.parse(badIdle.out)
  assert.equal(idleJson.idle, false)
  assert.equal(idleJson.recycle, false)
  assert.equal(idleJson.initiative, null)
  assert.ok(!badIdle.out.includes('SECRET-123'))

  const text = await captureStdout(() => idleCommand(repo, [], world({ fail: ['open'] }), HUGE_CTX))
  assert.equal(text.code, 2)
  assert.match(text.out, /observation failed: open PR list/)

  assert.equal((await captureStdout(() => idleCommand(repo, ['--json'], world(), HUGE_CTX))).code, 0)
  assert.equal((await captureStdout(() => observeCommand(repo, ['--json'], world()))).code, 0)
}))
