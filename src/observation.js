// @ts-check
// Unknown is not empty. A required read that fails (gh down, malformed output, not a
// git repository) is recorded as an observation failure; the tick then reports an
// `observation` blocker instead of certifying rest. Failure labels are fixed strings
// naming a family, never raw command output, so they are safe to print and bounded in
// size (one entry per family, not per record).
// @ref LLP 0002#principle [implements] — unknown observations never authorize action
import { run } from './git.js'

/**
 * Confirm `repo` is inside a git work tree, so a wrong working directory cannot look
 * like an idle repository. A thrown command is a failure; the output is not inspected.
 * @param {string} repo
 * @param {string[]} failures
 * @param {typeof run} [exec]
 * @returns {Promise<boolean>}
 */
export async function checkRepositoryContext(repo, failures, exec = run) {
  try {
    await exec('git', ['rev-parse', '--is-inside-work-tree'], repo)
    return true
  } catch {
    if (!failures.includes('repository context')) failures.push('repository context')
    return false
  }
}
