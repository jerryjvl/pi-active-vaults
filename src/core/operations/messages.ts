// Outcomes and messages: the one place an error value becomes the text a
// person or model reads, and a status. A refusal — a merge policy, a guard, a
// check, a hold, the unaccepted-change pause — is `refused` (exit status 3); a
// request that does not fit the operation is `invalid` (2); anything else that
// went wrong is `failed` (1).
//
// Messages say what to do next and name no secret: error values never carry
// one, and nothing here adds a value an error did not give.

import { shellWord, stepsIn } from '../git/index.ts';
import type { Issue } from '../result/index.ts';
import type { OperationOutcome } from './types.ts';

export function succeeded(text: string, data?: unknown): OperationOutcome {
  return { status: 'ok', text, ...(data === undefined ? {} : { data }) };
}

export function refused(text: string, data?: unknown): OperationOutcome {
  return { status: 'refused', text, ...(data === undefined ? {} : { data }) };
}

export function invalid(text: string, data?: unknown): OperationOutcome {
  return { status: 'invalid', text, ...(data === undefined ? {} : { data }) };
}

export function failed(text: string, data?: unknown): OperationOutcome {
  return { status: 'failed', text, ...(data === undefined ? {} : { data }) };
}

/** Reasons that are a refusal rather than a failure. */
const REFUSALS = new Set([
  'unaccepted-change', 'policy-unmet', 'checks-failed', 'not-owner', 'not-reviewed', 'branch-moved', 'actor-busy',
  'raw-address', 'unknown-recipient', 'rate-limited', 'too-large', 'unacknowledged', 'not-main-tip', 'not-permitted',
  'no-person', 'not-a-vault-actor', 'forge-mode', 'not-forge-mode', 'not-pushable', 'shadows-builtin', 'unknown-actor', 'outside-worktree',
  'no-document', 'text-not-found', 'text-ambiguous', 'not-in-history', 'target-exists',
  'unresolved-conflicts', 'merge-in-progress',
]);

type ErrorValue = { readonly reason: string } & Record<string, unknown>;

const issueLines = (issues: unknown): string =>
  Array.isArray(issues) ? (issues as Issue[]).map((i) => `\n  ${i.path}: ${i.message}`).join('') : '';

const str = (value: unknown): string => (typeof value === 'string' || typeof value === 'number' ? String(value) : '');

/** What went wrong, for a person or a model to act on. */
export function describeError(error: ErrorValue): string {
  const e = error;
  switch (e.reason) {
    case 'unaccepted-change': {
      const status = e['status'] as { vault?: string; change?: string } | undefined;
      return `Vault "${status?.vault ?? ''}" has an unaccepted change to main (${status?.change ?? 'unknown'}), so this is paused until an owner resolves it.`;
    }
    case 'policy-unmet': {
      const verdict = e['verdict'] as { requirements?: { requirement: string; met: boolean; reasons: string[] }[] } | undefined;
      const unmet = (verdict?.requirements ?? []).filter((r) => !r.met).map((r) => `\n  ${r.requirement}: ${r.reasons.join('; ')}`);
      return `The merge policy is not satisfied:${unmet.join('')}`;
    }
    case 'checks-failed': {
      const results = (e['results'] as { name: string; result: string; evidence?: string }[] | undefined) ?? [];
      return `Not committed: these checks did not pass:${results.filter((r) => r.result !== 'pass').map((r) => `\n  ${r.name}: ${r.result}${r.evidence === undefined ? '' : ` — ${r.evidence}`}`).join('')}`;
    }
    case 'checks-not-recorded':
      return `Committed ${str(e['sha'])}, but the checks' verdicts could not be recorded; commit again or ask an owner to look.`;
    case 'actor-busy': {
      const hold = e['hold'] as { actor?: string; holder?: { session?: string; process?: { pid?: number } } } | undefined;
      return `Actor "${hold?.actor ?? ''}" is held by session ${hold?.holder?.session ?? '?'} (process ${hold?.holder?.process?.pid ?? '?'}); wait for it, or choose another actor.`;
    }
    case 'not-owner':
      return `"${str(e['approver'])}" is not an owner of this vault.`;
    case 'no-person':
      return 'No person is set for this installation (installation.person), and this is an owner act.';
    case 'not-reviewed':
      return `${str(e['approver'])} has not reviewed ${str(e['actor'])}'s proposal; run "vault review ${str(e['actor'])}" first.`;
    case 'branch-moved':
      return `The proposal moved since it was reviewed (reviewed ${str(e['reviewed'])}, now ${str(e['head'])}); review it again.`;
    case 'no-proposal':
      return `Actor "${str(e['actor'])}" has no proposal: its branch has nothing the accepted main does not.`;
    case 'unrelated-history':
      return `Actor "${str(e['actor'])}"'s branch shares no history with main.`;
    case 'unknown-actor':
      return `"${str(e['actor'])}" is not one of this vault's actors or owners.`;
    case 'no-accepted-main':
      return `Nothing has been accepted in vault "${str(e['vault'])}" yet; an owner can adopt main with "vault accept --adopt <sha>".`;
    case 'forge-mode':
      return 'This vault is reviewed in its forge; accept there, then "vault sync".';
    case 'not-forge-mode':
      return 'This vault is reviewed locally (vault.review is not forge).';
    case 'unacknowledged':
      return 'The concerns shown have changed or were not acknowledged; look at the delta again.';
    case 'not-main-tip':
      return `That is not main's tip (main is at ${str(e['tip'])}).`;
    case 'accepted-moved':
    case 'main-moved':
      return 'Main or the accepted main moved meanwhile; look again.';
    case 'main-not-checked-out':
      return 'No worktree has main checked out, so nothing can be merged into it.';
    case 'wrong-branch':
      return `The worktree ${str(e['worktree'])} is ${e['actual'] === undefined ? 'on no branch' : `on ${str(e['actual'])}`}, not ${str(e['expected'])}. Once "git status" there shows nothing uncommitted, switch it back:\n${stepsIn(str(e['worktree']), ['git status', `git switch ${str(e['expected'])}`])}`;
    case 'worktree-mismatch':
      return `The actor's worktree directory ${str(e['path'])} holds another branch.`;
    case 'outside-worktree':
      return `The path ${str(e['path'])} is not one a document can have here: it leaves the actor's worktree, enters its Git internals, passes through a link, or holds a name some platform cannot (control characters, ":", a trailing dot or space, a device name such as CON). Nothing changed.`;
    case 'no-document':
      return `There is no document ${str(e['path'])} in the actor's worktree. Nothing changed.`;
    case 'text-not-found':
      return `The text to replace was not found in ${str(e['path'])} as it is in the actor's worktree, which holds anything not yet merged and so may differ from what read shows: read it with the actor to see that copy. Nothing changed.`;
    case 'text-ambiguous':
      return `The text to replace occurs ${str(e['count'])} times in ${str(e['path'])}; include more of the text around it until it occurs once. Nothing changed.`;
    case 'not-in-history':
      return `Commit ${str(e['sha'])} is not in the accepted main's history; use one that history lists.`;
    case 'target-exists':
      return `${str(e['path'])} already exists; nothing was moved.`;
    case 'nothing-to-commit':
      return 'There is nothing to commit.';
    case 'dirty-worktree':
      return `The worktree ${str(e['repo'])} has uncommitted changes, so nothing was changed. See them, then commit them or set them aside ("git stash push -u" there; "git stash pop" brings them back) and try again:\n${stepsIn(str(e['repo']), ['git status'])}`;
    case 'conflict':
      return `The merge conflicts in: ${(e['paths'] as string[] | undefined)?.join(', ') ?? ''}; nothing was changed.`;
    case 'sync-conflict': {
      const conflict = (e['conflict'] ?? {}) as { actor?: string; paths?: string[] };
      return `actor/${conflict.actor ?? ''} conflicts with the accepted main in: ${conflict.paths?.join(', ') ?? ''}; nothing was changed. An owner merges the accepted main into it by hand, then commits with "vault commit".`;
    }
    case 'unresolved-conflicts': {
      const paths = (e['paths'] as string[] | undefined) ?? [];
      return `The merge in progress in ${str(e['repo'])} still has conflicts in: ${paths.join(', ')}; nothing was committed. Edit those files to the wanted text (no conflict markers left), stage them, and commit again:\n`
        + `${stepsIn(str(e['repo']), ['git status', `git add ${paths.map(shellWord).join(' ')}`])}\nTo back out of the merge instead:\n${stepsIn(str(e['repo']), ['git merge --abort'])}`;
    }
    case 'merge-in-progress':
      return `A merge is in progress in ${str(e['repo'])}: it is committed whole, so commit again naming no paths ("git status" there shows what it holds):\n${stepsIn(str(e['repo']), ['git status'])}`;
    case 'no-such-script':
      return `There is no script "${str(e['name'])}" on the accepted main.`;
    case 'invalid-script':
      return `Script "${str(e['name'])}" is not valid:${issueLines(e['issues'])}`;
    case 'shadows-builtin':
      return `Script "${str(e['name'])}" is named like a built-in, which it cannot replace.`;
    case 'ambiguous-script':
      return `Script "${str(e['name'])}" is defined by more than one file.`;
    case 'cannot-run':
      return `The script could not run (${str(e['detail'])}).`;
    case 'raw-address':
      return 'Notifications go only to configured aliases, never to an address.';
    case 'unknown-recipient':
      return `"${str(e['alias'])}" is not a configured recipient alias.`;
    case 'empty-subject':
      return 'The subject is empty.';
    case 'rate-limited':
      return `The hourly limit of ${str(e['perHour'])} notifications is reached.`;
    case 'delivery-failed':
      return `The transport failed: ${str(e['failure'])}.`;
    case 'not-configured':
      return `${str(e['what'])} is not configured.`;
    case 'not-found':
      return `${str(e['path']) || 'It'} was not found.`;
    case 'not-a-vault-actor':
      return `"${str(e['actor'])}" is not one of vault "${str(e['vault'])}"'s actors; through MCP, writes are made only as one of them, never as an owner.`;
    case 'not-permitted':
      return `"${str(e['operation'])}" is not permitted for vault "${str(e['vault'])}".`;
    case 'invalid':
    case 'invalid-contract':
    case 'invalid-identity':
    case 'invalid-policy':
    case 'invalid-template':
      return `Invalid:${issueLines(e['issues'])}`;
    case 'invalid-argument':
      return `Invalid ${str(e['argument'])}.`;
    case 'no-identity':
      return 'The root contract has no vault identity.';
    case 'id-mismatch':
      return `The vault is registered as "${str(e['registered'])}" but its root contract says "${str(e['declared'])}".`;
    case 'not-a-repository':
      return 'Not a Git repository.';
    case 'git-unavailable':
      return 'Git could not be run.';
    case 'unknown-revision':
      return `Unknown revision ${str(e['revision'])}.`;
    case 'ref-moved':
      return `${str(e['ref'])} moved meanwhile; try again.`;
    case 'git-failed':
      return `git ${str(e['command'])} failed${str(e['stderr']) === '' ? '' : `: ${str(e['stderr'])}`}`;
    case 'redirected':
    case 'http-error':
      return `${str(e['forge'] ?? e['role']) || 'The endpoint'} answered with status ${str(e['status'])}.`;
    case 'unreachable':
    case 'timed-out':
      return `${str(e['forge'] ?? e['role'] ?? e['command']) || 'It'} is ${e.reason === 'unreachable' ? 'unreachable' : 'not answering in time'}.`;
    case 'token':
      return `The token in ${str(e['where'])} could not be resolved.`;
    case 'no-forge':
      return `No forge is configured for host "${str(e['host'])}".`;
    case 'no-remote':
      return `The vault has no remote "${str(e['remote'])}".`;
    case 'not-proposed':
      return `The forge has no open pull request holding ${str(e['actor'])}'s proposal; propose it first.`;
    case 'not-a-template':
      return 'That repository is not a template (its root contract has no template key).';
    case 'unknown-template':
      return `No template is named "${str(e['name'])}".`;
    case 'not-empty':
      return `${str(e['path'])} is not empty.`;
    case 'invalid-person':
      return `"${str(e['person'])}" cannot be installation.person (it must be one word); name the person with --person.`;
    case 'person-given':
      return `--person only applies when the config file is created; installation.person is set in ${str(e['file'])}.`;
    case 'already-registered':
      return `A vault with id "${str(e['id'])}" is already registered.`;
    case 'path-registered':
      return `That path is already registered, as vault "${str(e['id'])}".`;
    default:
      return `Failed: ${e.reason}.`;
  }
}

/** The outcome for an error value: refused or failed, with its message. */
export function fromError(error: { readonly reason: string; readonly [detail: string]: unknown }, data?: unknown): OperationOutcome {
  const text = describeError(error as ErrorValue);
  return REFUSALS.has(error.reason) ? refused(text, data ?? { error }) : failed(text, data ?? { error });
}
