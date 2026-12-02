// Documents and their versions (mcp.md "Changing documents", cli.md
// "Knowledge", principle 20): write, edit, restore, remove and move change an
// actor's worktree; history and diff look back.
//
// Invariants:
//  - a change touches only the actor's worktree, as that actor, never while
//    another session holds it; it is a draft until committed, and nothing here
//    commits, rewrites or discards a commit — every committed version stays
//    where history, diff and restore reach it;
//  - every path is resolved by `worktreeLocation`: one that leaves the
//    worktree, enters its Git internals, passes through a link or names what a
//    platform cannot hold is refused with nothing changed;
//  - a commit named by a model (`at`, `from`, `to`) is a full SHA on the
//    accepted `main`'s history, so nothing unreviewed or unaccepted is ever
//    read back or brought forward;
//  - a refused or failed change leaves the worktree exactly as it was.

import { existsSync, lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { actorBranch, actorWorktreePath, ensureActorWorktree, heldByAnother, worktreeFile, worktreeLocation } from '../../actors/index.ts';
import { diffText, draftDiff, isAncestor, isSha, pathHistory, readFileAt, resolveRevision, type Git, type PathVersion } from '../../git/index.ts';
import type { AcceptedMain } from '../../integrity/index.ts';
import type { RegisteredVault } from '../../registry/index.ts';
import { err, ok, type Result } from '../../result/index.ts';
import type { OperationContext } from '../context.ts';
import { vaultRelative } from '../locate.ts';
import { fromError, invalid, succeeded } from '../messages.ts';
import type { Operation, OperationOutcome, OperationRequest, ParamSpec } from '../types.ts';
import { integer, readingFrom, text, theVault, writerOf } from './common.ts';

const CHANGING = { cli: false, command: false, mcp: true } as const;
const LOOKING_BACK = { cli: true, command: false, mcp: true, tool: 'codemode' } as const;
const PATH: ParamSpec = { name: 'path', kind: 'string', required: true, positional: true, vaultPath: true, description: 'The document, as <vault-id>:<path>' };
const ACTOR: ParamSpec = { name: 'actor', kind: 'string', surfaces: ['mcp'], required: ['mcp'], description: 'The actor to write as: one of the vault\'s actors' };
const HISTORY_LIMIT = { default: 10, max: 50 } as const;
/** Enough history to find a document's name at any commit a person would name. */
const NAME_SEARCH_DEPTH = 500;
const DIFF_LINES = 400;

type Failure = { readonly reason: string; readonly [detail: string]: unknown };

/** What every change needs: the vault, the actor it is made as, and that actor's worktree. */
interface Draft {
  readonly vault: RegisteredVault;
  readonly actor: string;
  readonly root: string;
  readonly accepted: AcceptedMain;
}

/** The actor's draft, to change: its worktree, made if missing, while no other session holds the actor. */
async function draftOf(context: OperationContext, request: OperationRequest): Promise<Result<Draft, Failure>> {
  const vault = theVault(request);
  const actor = await writerOf(context, vault, request.caller, request.params);
  if (!actor.ok) return actor;
  const hold = await heldByAnother(context.state, context.alive, vault.id, actor.value, request.caller.holder);
  if (hold !== undefined) return err({ reason: 'actor-busy', hold });
  const accepted = readingFrom(context, vault);
  if (!accepted.ok) return accepted;
  const worktree = await ensureActorWorktree(context.git, vault, accepted.value, actor.value, context.reads);
  return worktree.ok ? ok({ vault, actor: actor.value, root: worktree.value.path, accepted: accepted.value }) : worktree;
}

/**
 * What the actor has, to compare against — making nothing, since looking is
 * not changing: its worktree when it has one; else its branch; else nothing
 * yet, which is the accepted main.
 */
async function draftToCompare(
  context: OperationContext, vault: RegisteredVault, accepted: AcceptedMain, actor: string,
): Promise<Result<{ readonly worktree: string } | { readonly commit: string }, Failure>> {
  if (existsSync(actorWorktreePath(vault, actor))) {
    const worktree = await ensureActorWorktree(context.git, vault, accepted, actor, context.reads);
    return worktree.ok ? ok({ worktree: worktree.value.path }) : worktree;
  }
  const branch = await resolveRevision(context.git, vault.path, `refs/heads/${actorBranch(actor)}`);
  if (branch.ok) return ok({ commit: branch.value });
  return branch.error.reason === 'unknown-revision' ? ok({ commit: accepted.sha }) : branch;
}

/** The document `path` names in the draft: a file, never a directory or a link (which `worktreeLocation` refuses). */
function documentIn(draft: Draft, path: string): Result<string, Failure> {
  const target = worktreeLocation(draft.root, path);
  if (target === undefined) return err({ reason: 'outside-worktree', path });
  return lstatSync(target, { throwIfNoEntry: false })?.isFile() === true ? ok(target) : err({ reason: 'no-document', path });
}

const shown = (vault: RegisteredVault, path: string): string => `${vault.id}:${vaultRelative(path) ?? path}`;

/**
 * A commit a caller named, checked: a full SHA (a name such as `HEAD` or
 * `main~1` could mean something else by the time it is used) on the accepted
 * `main`'s history.
 */
async function historyCommit(git: Git, vault: RegisteredVault, accepted: AcceptedMain, sha: string): Promise<Result<string, Failure | 'malformed'>> {
  if (!isSha(sha)) return err('malformed');
  const known = await isAncestor(git, vault.path, sha, accepted.sha);
  if (!known.ok) return known.error.reason === 'unknown-revision' ? err({ reason: 'not-in-history', sha }) : known;
  return known.value ? ok(sha) : err({ reason: 'not-in-history', sha });
}

const malformedCommit = (name: string): OperationOutcome =>
  invalid(`"${name}" must be a full commit SHA, as history lists it.`);

/**
 * The document's bytes at `sha` (a commit on the accepted main's history),
 * under the name it had then — found by following it back through renames —
 * or undefined when it did not exist then.
 */
async function versionAt(git: Git, vault: RegisteredVault, accepted: AcceptedMain, path: string, sha: string): Promise<Result<Buffer | undefined, Failure>> {
  const direct = await readFileAt(git, vault.path, sha, path);
  if (direct.ok) return ok(direct.value);
  if (direct.error.reason !== 'not-found') return direct;
  const versions = await pathHistory(git, vault.path, accepted.sha, path, NAME_SEARCH_DEPTH);
  if (!versions.ok) return versions;
  // The newest change to it at or before `sha` gave it the name it had there.
  for (const version of versions.value) {
    const before = await isAncestor(git, vault.path, version.sha, sha);
    if (!before.ok) return before;
    if (!before.value) continue;
    if (version.change === 'deleted' || version.path === undefined) return ok(undefined);
    const named = await readFileAt(git, vault.path, sha, version.path);
    if (named.ok) return ok(named.value);
    return named.error.reason === 'not-found' ? ok(undefined) : named;
  }
  return ok(undefined);
}

// ── Changing documents ──────────────────────────────────────────────────────

export const writeOperation: Operation = {
  name: 'write',
  summary: 'Write a whole document in the actor\'s worktree: a new one, or a full rewrite',
  vault: 'one',
  surfaces: CHANGING,
  params: [
    PATH,
    { name: 'content', kind: 'string', required: true, description: 'Its whole new content' },
    ACTOR,
  ],
  async run(context, request) {
    const draft = await draftOf(context, request);
    if (!draft.ok) return fromError(draft.error);
    const path = text(request.params, 'path') ?? '';
    const target = worktreeFile(draft.value.root, path);
    if (target === undefined) return fromError({ reason: 'outside-worktree', path });
    const content = text(request.params, 'content') ?? '';
    writeFileSync(target, content);
    return succeeded(`Wrote ${shown(draft.value.vault, path)} in actor/${draft.value.actor}'s worktree; commit it to propose it.`, { vault: draft.value.vault.id, path: vaultRelative(path), actor: draft.value.actor, bytes: Buffer.byteLength(content) });
  },
};

/** Where `needle` occurs in `haystack`, overlapping occurrences counted. */
function occurrences(haystack: string, needle: string): number[] {
  const found: number[] = [];
  for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + 1)) found.push(at);
  return found;
}

/** The whole lines the replacement touched, before and after, as a small patch. */
function changedLines(before: string, at: number, oldText: string, newText: string): string {
  const start = before.lastIndexOf('\n', at - 1) + 1;
  const endAt = before.indexOf('\n', at + oldText.length);
  const end = endAt === -1 ? before.length : endAt;
  const removed = before.slice(start, end);
  const added = before.slice(start, at) + newText + before.slice(at + oldText.length, end);
  const line = before.slice(0, start).split('\n').length;
  const lines = (block: string, sign: string) => block.replace(/\r/g, '').split('\n').map((l) => `${sign}${l}`);
  return [`@@ line ${line} @@`, ...lines(removed, '-'), ...lines(added, '+')].join('\n');
}

export const editOperation: Operation = {
  name: 'edit',
  summary: 'Replace one exact passage of a document in the actor\'s worktree',
  vault: 'one',
  surfaces: CHANGING,
  params: [
    PATH,
    { name: 'oldText', kind: 'string', required: true, description: 'The exact text to replace. It must occur exactly once in the document as it is in the worktree; include surrounding text until it does' },
    { name: 'newText', kind: 'string', required: true, description: 'The text that replaces it' },
    ACTOR,
  ],
  async run(context, request) {
    let oldText = text(request.params, 'oldText') ?? '';
    let newText = text(request.params, 'newText') ?? '';
    if (oldText === '') return invalid('oldText is empty: give the exact text to replace (to write a whole document, use write).');
    const draft = await draftOf(context, request);
    if (!draft.ok) return fromError(draft.error);
    const path = text(request.params, 'path') ?? '';
    const target = documentIn(draft.value, path);
    if (!target.ok) return fromError(target.error);
    const before = readFileSync(target.value, 'utf8');
    let found = occurrences(before, oldText);
    // A document with Windows line endings is matched as a model writes text, with "\n", and keeps its own.
    if (found.length === 0 && before.includes('\r\n') && !oldText.includes('\r')) {
      oldText = oldText.replace(/\n/g, '\r\n');
      newText = newText.replace(/\r?\n/g, '\r\n');
      found = occurrences(before, oldText);
    }
    const [at] = found;
    if (at === undefined) return fromError({ reason: 'text-not-found', path: shown(draft.value.vault, path) });
    if (found.length > 1) return fromError({ reason: 'text-ambiguous', path: shown(draft.value.vault, path), count: found.length });
    writeFileSync(target.value, before.slice(0, at) + newText + before.slice(at + oldText.length));
    return succeeded(
      `Edited ${shown(draft.value.vault, path)} in actor/${draft.value.actor}'s worktree:\n${changedLines(before, at, oldText, newText)}`,
      { vault: draft.value.vault.id, path: vaultRelative(path), actor: draft.value.actor },
    );
  },
};

export const restoreOperation: Operation = {
  name: 'restore',
  summary: 'Put back a document as it was at a commit from its history, as a new change in the actor\'s worktree',
  vault: 'one',
  surfaces: CHANGING,
  params: [
    PATH,
    { name: 'at', kind: 'string', required: true, description: 'The commit, a full SHA as history lists it' },
    ACTOR,
  ],
  async run(context, request) {
    const draft = await draftOf(context, request);
    if (!draft.ok) return fromError(draft.error);
    const { vault, accepted, root, actor } = draft.value;
    const path = text(request.params, 'path') ?? '';
    const target = worktreeLocation(root, path);
    if (target === undefined) return fromError({ reason: 'outside-worktree', path });
    const at = text(request.params, 'at') ?? '';
    const commit = await historyCommit(context.git, vault, accepted, at);
    if (!commit.ok) return commit.error === 'malformed' ? malformedCommit('at') : fromError(commit.error);
    const version = await versionAt(context.git, vault, accepted, vaultRelative(path) ?? path, commit.value);
    if (!version.ok) return fromError(version.error);
    const now = lstatSync(target, { throwIfNoEntry: false });
    if (version.value === undefined) {
      if (now === undefined) return succeeded(`${shown(vault, path)} did not exist at ${at}, and does not now; nothing changed.`, { vault: vault.id, path: vaultRelative(path), actor, removed: false });
      if (!now.isFile()) return fromError({ reason: 'no-document', path });
      unlinkSync(target);
      return succeeded(`${shown(vault, path)} did not exist at ${at}, so it is removed from actor/${actor}'s worktree.`, { vault: vault.id, path: vaultRelative(path), actor, removed: true });
    }
    if (now !== undefined && !now.isFile()) return fromError({ reason: 'no-document', path });
    const file = worktreeFile(root, path);
    if (file === undefined) return fromError({ reason: 'outside-worktree', path });
    writeFileSync(file, version.value);
    return succeeded(`Restored ${shown(vault, path)} in actor/${actor}'s worktree to how it was at ${at}; commit it to propose it.`, { vault: vault.id, path: vaultRelative(path), actor, at });
  },
};

export const removeOperation: Operation = {
  name: 'remove',
  summary: 'Remove a document from the actor\'s worktree',
  vault: 'one',
  surfaces: CHANGING,
  params: [PATH, ACTOR],
  async run(context, request) {
    const draft = await draftOf(context, request);
    if (!draft.ok) return fromError(draft.error);
    const path = text(request.params, 'path') ?? '';
    const target = documentIn(draft.value, path);
    if (!target.ok) return fromError(target.error);
    unlinkSync(target.value);
    return succeeded(`Removed ${shown(draft.value.vault, path)} from actor/${draft.value.actor}'s worktree; restore brings back any committed version.`, { vault: draft.value.vault.id, path: vaultRelative(path), actor: draft.value.actor });
  },
};

export const moveOperation: Operation = {
  name: 'move',
  summary: 'Move a document to a new path in the actor\'s worktree',
  vault: 'one',
  surfaces: CHANGING,
  params: [
    PATH,
    { name: 'to', kind: 'string', required: true, vaultPath: true, description: 'Its new path, as <vault-id>:<path>; nothing may be there yet' },
    ACTOR,
  ],
  async run(context, request) {
    const draft = await draftOf(context, request);
    if (!draft.ok) return fromError(draft.error);
    const path = text(request.params, 'path') ?? '';
    const to = text(request.params, 'to') ?? '';
    const source = documentIn(draft.value, path);
    if (!source.ok) return fromError(source.error);
    const destination = worktreeLocation(draft.value.root, to);
    if (destination === undefined) return fromError({ reason: 'outside-worktree', path: to });
    if (lstatSync(destination, { throwIfNoEntry: false }) !== undefined) return fromError({ reason: 'target-exists', path: shown(draft.value.vault, to) });
    const made = worktreeFile(draft.value.root, to);
    if (made === undefined) return fromError({ reason: 'outside-worktree', path: to });
    renameSync(source.value, made);
    return succeeded(`Moved ${shown(draft.value.vault, path)} to ${shown(draft.value.vault, to)} in actor/${draft.value.actor}'s worktree.`, { vault: draft.value.vault.id, path: vaultRelative(path), to: vaultRelative(to), actor: draft.value.actor });
  },
};

// ── Looking back ────────────────────────────────────────────────────────────

function versionLine(version: PathVersion): string {
  const when = `${version.date.toISOString().slice(0, 16).replace('T', ' ')}Z`;
  const what = version.change === undefined ? '' : version.change === 'renamed' ? ` (moved from ${version.oldPath ?? '?'})` : ` (${version.change})`;
  return `${version.sha} ${when} ${version.author} — ${version.subject}${what}`;
}

export const historyOperation: Operation = {
  name: 'history',
  summary: 'The versions of a document (or of the vault) on the accepted main, newest first; or the document as it was at one of them',
  vault: 'one',
  surfaces: LOOKING_BACK,
  params: [
    { ...PATH, required: false },
    { name: 'limit', kind: 'integer', description: `How many versions to list (default ${HISTORY_LIMIT.default}, at most ${HISTORY_LIMIT.max})` },
    { name: 'at', kind: 'string', description: 'A commit from the list, a full SHA: show the document as it was there' },
  ],
  async run(context, request) {
    const vault = theVault(request);
    const accepted = readingFrom(context, vault);
    if (!accepted.ok) return fromError(accepted.error);
    const path = text(request.params, 'path');
    const at = text(request.params, 'at');
    if (at !== undefined) {
      if (path === undefined) return invalid('Name the document (path) to show as it was at that commit.');
      const commit = await historyCommit(context.git, vault, accepted.value, at);
      if (!commit.ok) return commit.error === 'malformed' ? malformedCommit('at') : fromError(commit.error);
      const version = await versionAt(context.git, vault, accepted.value, path, commit.value);
      if (!version.ok) return fromError(version.error);
      if (version.value === undefined) return fromError({ reason: 'not-found', path: `${shown(vault, path)} at ${at}` });
      const content = version.value.toString('utf8');
      return succeeded(content, { vault: vault.id, path, at, content });
    }
    const limit = Math.min(HISTORY_LIMIT.max, Math.max(1, integer(request.params, 'limit') ?? HISTORY_LIMIT.default));
    const versions = await pathHistory(context.git, vault.path, accepted.value.sha, path, limit);
    if (!versions.ok) return fromError(versions.error);
    const what = path === undefined ? `vault "${vault.id}"` : shown(vault, path);
    const body = versions.value.length === 0
      ? `No commit on the accepted main changes ${what}.`
      : `${what}, newest first (history at: <commit> shows a version; diff compares; restore brings one back):\n${versions.value.map(versionLine).join('\n')}`;
    return succeeded(body, { vault: vault.id, ...(path === undefined ? {} : { path }), versions: versions.value });
  },
};

export const diffOperation: Operation = {
  name: 'diff',
  summary: 'What changed, as a unified diff: by default from the accepted main to the actor\'s worktree, its draft included',
  vault: 'one',
  surfaces: LOOKING_BACK,
  params: [
    { ...PATH, required: false },
    { name: 'from', kind: 'string', description: 'A commit from history (a full SHA) to compare from, instead of the accepted main' },
    { name: 'to', kind: 'string', description: 'A commit from history (a full SHA) to compare to, instead of the actor\'s worktree' },
    { name: 'actor', kind: 'string', surfaces: ['mcp'], description: 'The actor whose worktree to compare, when no "to" is given' },
  ],
  async run(context, request) {
    const vault = theVault(request);
    const accepted = readingFrom(context, vault);
    if (!accepted.ok) return fromError(accepted.error);
    const path = text(request.params, 'path');
    const paths = path === undefined ? [] : [vaultRelative(path) ?? path];
    const ends: Record<'from' | 'to', string | undefined> = { from: text(request.params, 'from'), to: text(request.params, 'to') };
    for (const end of ['from', 'to'] as const) {
      const named = ends[end];
      if (named === undefined) continue;
      const commit = await historyCommit(context.git, vault, accepted.value, named);
      if (!commit.ok) return commit.error === 'malformed' ? malformedCommit(end) : fromError(commit.error);
    }
    const from = ends.from ?? accepted.value.sha;
    let patch: Result<string, Failure>;
    let against: string;
    if (ends.to !== undefined) {
      patch = await diffText(context.git, vault.path, from, ends.to, paths);
      against = ends.to;
    } else {
      if (request.caller.surface === 'mcp' && text(request.params, 'actor') === undefined) {
        return invalid('Name the actor whose worktree to compare (actor), or a commit to compare to (to).');
      }
      const actor = await writerOf(context, vault, request.caller, request.params);
      if (!actor.ok) return fromError(actor.error);
      const draft = await draftToCompare(context, vault, accepted.value, actor.value);
      if (!draft.ok) return fromError(draft.error);
      patch = 'worktree' in draft.value
        ? await draftDiff(context.git, draft.value.worktree, from, paths)
        : await diffText(context.git, vault.path, from, draft.value.commit, paths);
      against = `actor/${actor.value}'s worktree`;
    }
    if (!patch.ok) return fromError(patch.error);
    const lines = patch.value.split('\n');
    const cut = lines.length > DIFF_LINES;
    const body = patch.value === ''
      ? `No differences from ${from} to ${against}.`
      : `${cut ? lines.slice(0, DIFF_LINES).join('\n') : patch.value.trimEnd()}${cut ? `\n[cut at ${DIFF_LINES} of ${lines.length} lines: name a path to see less]` : ''}`;
    return succeeded(body, { vault: vault.id, from, to: ends.to ?? against, diff: patch.value });
  },
};
