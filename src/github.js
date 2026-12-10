// @ts-check
// GitHub ground-truth observers — the second controller that shells out (beside
// git.js), here to `gh`. It only OBSERVES; the pure classifiers (prhealth.js,
// issuefix.js) decide. Every observed fact — mergeability, the check rollup, the
// head SHA — is GitHub's own independent computation, re-read fresh, not the acting
// agent's self-report (LLP 0002). gh failing (no remote, offline, unauthenticated)
// degrades to empty rather than throwing, so the deterministic suite stays offline.
// @ref LLP 0009#pr-health-reconciler [implements] — observe in-scope PRs/issues
import { run } from './git.js'
import { ADOPT_LABEL } from './config.js'
import { AUTOPHAGY_PREFIX } from './autophagy.js'
import { createHash } from 'node:crypto'

/** @import { PrObservation, PRBacklogObservation, BacklogPR } from './types.d.ts' */

/**
 * Record that a required read did not yield ground truth. The label is a fixed string
 * naming the observation family; raw command output (which can carry credentials) is
 * never kept. Callers that pass no collector keep the historical degrade-to-empty result.
 * @param {string[] | undefined} failures
 * @param {string} label
 * @ref LLP 0002#principle [implements] — a failed read is unknown, not empty
 */
function noteFailure(failures, label) {
  if (failures && !failures.includes(label)) failures.push(label)
}

/**
 * Parse a `gh ... --json` list: an array of objects whose `number` is a positive integer.
 * Anything else (invalid JSON, an object, a malformed row) is a failed observation.
 * @param {string} out
 * @returns {any[]}
 */
function parseNumberedList(out) {
  const arr = JSON.parse(out)
  if (!Array.isArray(arr) || !arr.every(p => p && Number.isInteger(p.number) && p.number > 0)) throw new Error('invalid list')
  return arr
}

/**
 * All open PRs, including foreign and draft heads, without a silent list cap.
 * Unknown stays unknown: an API/parse failure cannot authorize a scan or no-op.
 * @param {string} repo
 * @param {typeof run} [exec]
 * @returns {Promise<PRBacklogObservation>}
 * @ref LLP 0079#observation [implements] — paginated inventory and snapshot damping
 */
export async function observePRBacklog(repo, exec = run) {
  try {
    const pages = JSON.parse(await exec('gh', ['api', '--paginate', '--slurp',
      'repos/{owner}/{repo}/pulls?state=open&per_page=100'], repo))
    if (!Array.isArray(pages) || !pages.length || !pages.every(Array.isArray)) throw new Error('invalid pages')
    /** @type {BacklogPR[]} */
    const prs = pages.flat().map(p => {
      if (!p || !Number.isInteger(p.number) || p.number <= 0 || p.state !== 'open' ||
          ![p.html_url, p.title, p.head?.ref, p.head?.sha, p.base?.ref, p.base?.sha, p.updated_at]
            .every(v => typeof v === 'string' && v.length > 0)) throw new Error('invalid PR')
      return { number: p.number, url: p.html_url, title: p.title, head: p.head.ref,
        headSha: p.head.sha, base: p.base.ref, baseSha: p.base.sha, updatedAt: p.updated_at }
    }).sort((a, b) => a.number - b.number)
    if (new Set(prs.map(p => p.number)).size !== prs.length) throw new Error('inventory changed during pagination')
    const fingerprint = createHash('sha256').update(JSON.stringify(prs)).digest('hex')
    return { prs, fingerprint, error: null }
  } catch {
    return { prs: [], fingerprint: null, error: 'PR backlog observation unavailable — retry on a later tick' }
  }
}

// The fields reconcilePR's rungs need: mergeability, the check rollup, the head SHA
// (every downstream fact is keyed to it), the body (carries the triage/verdict markers
// and legacy review markers), the labels (`neutral:stuck` halts auto-advance;
// `neutral:adopt` triggers foreign adoption), the comment thread (carries the
// marker-signed review records — LLP 0028 — plus the stuck report and the human replies
// that unstick a held PR — same call, no extra request per tick), and — for an adopted
// PR — whether neutral can push a heal to the head branch (LLP 0025).
// @ref LLP 0025#push-access-canpush [implements] — isCrossRepository/maintainerCanModify
// @ref LLP 0027 [implements] — observe the comment thread the unstick predicate reads
// @ref LLP 0028 [implements] — observe the comment thread the review records live in
const PR_VIEW_FIELDS = 'id,number,headRefName,baseRefName,isDraft,mergeable,mergeStateStatus,statusCheckRollup,headRefOid,body,labels,isCrossRepository,maintainerCanModify,comments'

/**
 * Numbers, head branches, and labels of every open PR. Used to enumerate + classify scope
 * before the per-PR health read (`viewPR`): labels are needed here so a foreign PR carrying
 * `neutral:adopt` is picked up at enumeration (LLP 0025), not just own-head branches. Empty
 * on any gh failure, which is also reported through `failures`.
 * @param {string} repo
 * @param {typeof run} [exec]
 * @param {string[]} [failures]
 * @returns {Promise<Array<{number: number, headRefName: string, labels: string[]}>>}
 */
export async function listOpenPRs(repo, exec = run, failures) {
  try {
    const out = await exec('gh', ['pr', 'list', '--state', 'open', '--json', 'number,headRefName,labels', '--limit', '200'], repo)
    return parseNumberedList(out).map(p => ({
      number: p.number,
      headRefName: p.headRefName || '',
      labels: (Array.isArray(p.labels) ? p.labels : []).map(/** @param {any} l */ l => (typeof l === 'string' ? l : l && l.name) || '')
    }))
  } catch {
    noteFailure(failures, 'open PR list')
    return []
  }
}

/**
 * MERGED PRs that carry `neutral:adopt` — the enumeration surface for the adoption
 * completion record (LLP 0031). gh filters by state+label; the labels ride along so the
 * pure classifier (`prhealth.needsAdoptedLabel`) can spot a merged adoption still missing
 * `neutral:adopted`. Empty on any gh failure.
 * @param {string} repo
 * @param {typeof run} [exec]
 * @param {string[]} [failures]
 * @returns {Promise<Array<{number: number, headRefName: string, labels: string[]}>>}
 * @ref LLP 0031 [implements] — observe merged adoptions
 */
export async function listMergedAdoptPRs(repo, exec = run, failures) {
  try {
    const out = await exec('gh', ['pr', 'list', '--state', 'merged', '--label', ADOPT_LABEL, '--json', 'number,headRefName,labels', '--limit', '200'], repo)
    return parseNumberedList(out).map(p => ({
      number: p.number,
      headRefName: p.headRefName || '',
      labels: (Array.isArray(p.labels) ? p.labels : []).map(/** @param {any} l */ l => (typeof l === 'string' ? l : l && l.name) || '')
    }))
  } catch {
    noteFailure(failures, 'merged adoption list')
    return []
  }
}

/**
 * Closed (merged or rejected) PRs in the `autophagy/` namespace, with their disposition
 * timestamps — the ground-truth anchor for the per-member idle cooldown (LLP 0047). A
 * `mergedAt` marks an accepted proposal; a `closedAt` without it, a rejected one. gh's
 * own timestamps, re-read fresh (cf. mergeability), never a self-reported ledger (LLP
 * 0002). Newest-first as gh returns them; empty on any gh failure.
 * @param {string} repo
 * @param {typeof run} [exec]
 * @param {string[]} [failures]
 * @returns {Promise<Array<{number: number, headRefName: string, mergedAt: string|null, closedAt: string|null}>>}
 * @ref LLP 0047#cooldown [implements] — disposition timestamps anchor the cooldown
 */
export async function listDisposedAutophagyPRs(repo, exec = run, failures) {
  try {
    const out = await exec('gh', ['pr', 'list', '--state', 'all', '--json', 'number,headRefName,mergedAt,closedAt', '--limit', '200'], repo)
    const arr = parseNumberedList(out)
    return arr
      .map(/** @param {any} p */ p => ({ number: p.number, headRefName: p.headRefName || '', mergedAt: p.mergedAt || null, closedAt: p.closedAt || null }))
      // Disposed ⇔ closedAt set (merged PRs carry both closedAt and mergedAt). Open PRs
      // have neither and are excluded — they are the global gate's job, not the cooldown's.
      .filter(p => p.headRefName.startsWith(AUTOPHAGY_PREFIX) && p.closedAt)
  } catch {
    // Unknown disposition history must not read as "never run" (no cooldown).
    noteFailure(failures, 'autophagy disposition history')
    return []
  }
}

/**
 * Normalize a raw `gh pr view --json` object into a stable PrObservation. Kept pure
 * (no shell) so it is unit-testable independent of gh.
 * @param {any} o
 * @returns {PrObservation}
 */
export function normalizePR(o) {
  return {
    nodeId: o.id || '',
    number: o.number,
    head: o.headRefName || '',
    base: o.baseRefName || '',
    isDraft: !!o.isDraft,
    mergeable: o.mergeable || 'UNKNOWN',
    mergeStateStatus: o.mergeStateStatus || 'UNKNOWN',
    rollup: Array.isArray(o.statusCheckRollup) ? o.statusCheckRollup : [],
    headSha: o.headRefOid || '',
    body: o.body || '',
    labels: (Array.isArray(o.labels) ? o.labels : []).map(/** @param {any} l */ l => (typeof l === 'string' ? l : l && l.name) || ''),
    // Can neutral push a heal to the head branch? A same-repo branch always; a cross-repo
    // fork only while the contributor leaves "allow edits from maintainers" on. Re-derived
    // every observation (a contributor can toggle it), never stored (LLP 0002). Only an
    // adopted foreign PR consults it (LLP 0025); own PRs are always pushable.
    // @ref LLP 0025#push-access-canpush [implements]
    canPush: !o.isCrossRepository || !!o.maintainerCanModify,
    // The comment thread carries the stuck report + the human replies that unstick a held
    // PR, recognised by their `<!-- neutral-… -->` markers (LLP 0026/0027).
    // @ref LLP 0027 [implements]
    comments: (Array.isArray(o.comments) ? o.comments : []).map(/** @param {any} c */ c => ({
      author: (c && c.author && c.author.login) || '',
      body: (c && c.body) || '',
      createdAt: (c && c.createdAt) || ''
    }))
  }
}

/**
 * Whether GitHub currently has this PR in its base branch's merge queue. The
 * mergeQueueEntry field is GraphQL-only (not exposed by `gh pr view --json`), so
 * queue-enabled repos make this small second read. Failure is conservative: not
 * queued, which lets a later idempotent enqueue retry repair a dropped entry.
 * @param {string} repo
 * @param {string} nodeId
 * @param {typeof run} [exec]
 * @returns {Promise<boolean>}
 * @ref LLP 0060#merge-queue [implements]
 */
export async function isPRQueued(repo, nodeId, exec = run) {
  if (!nodeId) return false
  const query = 'query($id:ID!){node(id:$id){... on PullRequest{mergeQueueEntry{id}}}}'
  try {
    const out = await exec('gh', ['api', 'graphql', '-f', `query=${query}`, '-F', `id=${nodeId}`], repo)
    return !!(JSON.parse(out)?.data?.node?.mergeQueueEntry?.id)
  } catch {
    return false
  }
}

/**
 * Observe queue capability for this PR's actual target, together with membership.
 * Unknown is distinct from a confirmed queue-less branch; API failures must never
 * select direct landing. Head and base bind this read to the health observation.
 * @param {string} repo
 * @param {string} nodeId
 * @param {typeof run} [exec]
 * @returns {Promise<{enabled: boolean, queued: boolean, headSha: string, base: string} | null>}
 * @ref LLP 0073#queue-observation [implements]
 */
export async function viewPRMergeQueue(repo, nodeId, exec = run) {
  if (!nodeId) return null
  const query = 'query($id:ID!){node(id:$id){... on PullRequest{headRefOid baseRefName isMergeQueueEnabled mergeQueueEntry{id}}}}'
  try {
    const out = JSON.parse(await exec('gh', ['api', 'graphql', '-f', `query=${query}`, '-F', `id=${nodeId}`], repo))
    const pr = out?.data?.node
    if (out?.errors?.length || typeof pr?.isMergeQueueEnabled !== 'boolean' ||
        typeof pr.headRefOid !== 'string' || !pr.headRefOid ||
        typeof pr.baseRefName !== 'string' || !pr.baseRefName ||
        !(pr.mergeQueueEntry === null || typeof pr.mergeQueueEntry?.id === 'string' && pr.mergeQueueEntry.id)) return null
    return {
      enabled: pr.isMergeQueueEnabled,
      queued: !!pr.mergeQueueEntry?.id,
      headSha: pr.headRefOid,
      base: pr.baseRefName
    }
  } catch {
    return null
  }
}

/**
 * Full health observation for one PR, or null if gh fails.
 * @param {string} repo
 * @param {number} n
 * @param {typeof run} [exec]
 * @returns {Promise<PrObservation | null>}
 */
export async function viewPR(repo, n, exec = run) {
  try {
    const out = await exec('gh', ['pr', 'view', String(n), '--json', PR_VIEW_FIELDS], repo)
    const o = JSON.parse(out)
    if (!o || typeof o !== 'object' || o.number !== n) return null
    return normalizePR(o)
  } catch {
    return null
  }
}

/**
 * Open issues carrying a label, with their labels flattened to name strings. The
 * label is the authorization gate (LLP 0009): no label, no observation. Empty on
 * gh failure.
 * @param {string} repo
 * @param {string} label
 * @param {typeof run} [exec]
 * @param {string[]} [failures]
 * @returns {Promise<Array<{number: number, title: string, labels: string[]}>>}
 */
export async function listLabelledIssues(repo, label, exec = run, failures) {
  try {
    const out = await exec('gh', ['issue', 'list', '--state', 'open', '--label', label, '--json', 'number,title,labels', '--limit', '200'], repo)
    return parseNumberedList(out).map(i => ({
      number: i.number,
      title: i.title || '',
      labels: (i.labels || []).map(/** @param {any} l */ l => (typeof l === 'string' ? l : l.name) || '')
    }))
  } catch {
    noteFailure(failures, 'labelled issue list')
    return []
  }
}

/**
 * Open PRs with their bodies, for `Fixes #N` scanning (does an attempt already link
 * this issue?). Empty on gh failure.
 * @param {string} repo
 * @param {typeof run} [exec]
 * @returns {Promise<Array<{number: number, body: string, headRefName: string}>>}
 */
export async function listOpenPRBodies(repo, exec = run) {
  try {
    const out = await exec('gh', ['pr', 'list', '--state', 'open', '--json', 'number,body,headRefName', '--limit', '200'], repo)
    const arr = JSON.parse(out)
    return (Array.isArray(arr) ? arr : []).map(p => ({ number: p.number, body: p.body || '', headRefName: p.headRefName || '' }))
  } catch {
    return []
  }
}

/** @param {unknown} value @returns {import('./types.d.ts').PullRequestHistory['state']} */
function normalizePRState(value) {
  const state = String(value || '').toUpperCase()
  if (state === 'CLOSED' || state === 'MERGED') return state
  return 'OPEN'
}

/**
 * All PR dispositions with the exact head each PR carried. This is lifecycle
 * ground truth, not a ledger: a merged exact integration head is shipped, while a
 * closed-unmerged exact fix head is no longer an active attempt. Failure returns an
 * empty history, conservatively leaving branch-derived work visible, and is reported
 * through `failures` so a tick that needed it cannot certify rest.
 * @param {string} repo
 * @param {typeof run} [exec]
 * @param {string[]} [failures]
 * @returns {Promise<import('./types.d.ts').PullRequestHistory[]>}
 * @ref LLP 0063#exact-head-retirement [implements]
 */
export async function listPRHistory(repo, exec = run, failures) {
  try {
    const fields = 'number,body,headRefName,headRefOid,state'
    const out = await exec('gh', ['pr', 'list', '--state', 'all', '--json', fields, '--limit', '1000'], repo)
    return parseNumberedList(out).map(p => ({
      number: p.number,
      body: p.body || '',
      head: p.headRefName || '',
      headSha: p.headRefOid || '',
      state: normalizePRState(p.state)
    }))
  } catch {
    noteFailure(failures, 'PR history')
    return []
  }
}
