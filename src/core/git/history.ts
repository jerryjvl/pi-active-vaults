// Reading history, diffs and file content at a given revision. Nothing here
// looks at the working tree: content that instructs or executes is read from a
// commit (the accepted `main`), so uncommitted or unaccepted edits cannot
// influence it.

import { err, ok, type Result } from '../result/index.ts';
import { failure, runChecked, runForText, runGit, type Git, type GitError } from './exec.ts';
import { resolveRevision, type Sha } from './refs.ts';
import { checkRevision, checkSha, checkTreePath } from './validate.ts';

export interface Trailer {
  readonly key: string;
  readonly value: string;
}

export interface CommitInfo {
  readonly sha: Sha;
  readonly parents: readonly Sha[];
  readonly author: { readonly name: string; readonly email: string };
  readonly date: Date;
  readonly subject: string;
  readonly message: string;
  readonly trailers: readonly Trailer[];
}

export interface FileChange {
  readonly change: 'created' | 'modified' | 'deleted' | 'renamed';
  readonly path: string;
  readonly oldPath?: string;
}

const FIELD_COUNT = 7;
// Fields are NUL-separated: a commit message can contain any text but never NUL.
const COMMIT_FORMAT = '--format=%H%x00%P%x00%an%x00%ae%x00%aI%x00%B%x00%(trailers:only,unfold)';

function parseTrailers(text: string): Trailer[] {
  return text
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => {
      const colon = line.indexOf(':');
      return { key: line.slice(0, colon), value: line.slice(colon + 1).trim() };
    });
}

function parseCommits(output: string): CommitInfo[] {
  const fields = output.split('\0');
  const commits: CommitInfo[] = [];
  for (let i = 0; i + FIELD_COUNT <= fields.length; i += FIELD_COUNT) {
    const [sha = '', parents = '', name = '', email = '', date = '', body = '', trailers = ''] = fields.slice(i, i + FIELD_COUNT);
    const message = body.trimEnd();
    commits.push({
      sha,
      parents: parents === '' ? [] : parents.split(' '),
      author: { name, email },
      date: new Date(date),
      subject: message.split('\n', 1)[0] ?? '',
      message,
      trailers: parseTrailers(trailers),
    });
  }
  return commits;
}

/** Both ends of a range as SHAs; `from` null means "from nothing". Resolving first reports an unknown end by name. */
async function rangeEnds(git: Git, repo: string, from: string | null, to: string): Promise<Result<{ from: Sha | null; to: Sha }, GitError>> {
  const toSha = await resolveRevision(git, repo, to);
  if (!toSha.ok) return toSha;
  if (from === null) return ok({ from: null, to: toSha.value });
  const fromSha = await resolveRevision(git, repo, from);
  return fromSha.ok ? ok({ from: fromSha.value, to: toSha.value }) : fromSha;
}

/** The empty tree of this repository's hash algorithm — the "before" of a first commit. */
async function emptyTree(git: Git, repo: string): Promise<Result<string, GitError>> {
  return runForText(git, ['hash-object', '-t', 'tree', '--stdin'], { cwd: repo, input: '' });
}

/** Like `rangeEnds`, but "from nothing" becomes the empty tree, which diff commands need. */
async function diffEnds(git: Git, repo: string, from: string | null, to: string): Promise<Result<{ from: string; to: Sha }, GitError>> {
  const ends = await rangeEnds(git, repo, from, to);
  if (!ends.ok) return ends;
  const before = ends.value.from === null ? await emptyTree(git, repo) : ok(ends.value.from);
  return before.ok ? ok({ from: before.value, to: ends.value.to }) : before;
}

export interface RangeOptions {
  /** Follow only first parents: a merge is one step and the commits it brought are skipped. */
  readonly firstParent?: boolean;
}

/** Commits reachable from `to` but not from `from` (or all of `to`'s history when `from` is null), oldest first. */
export async function commitsBetween(
  git: Git, repo: string, from: string | null, to: string, options: RangeOptions = {},
): Promise<Result<CommitInfo[], GitError>> {
  const ends = await rangeEnds(git, repo, from, to);
  if (!ends.ok) return ends;
  const spec = ends.value.from === null ? ends.value.to : `${ends.value.from}..${ends.value.to}`;
  const args = [
    'log', '--reverse', '--topo-order', ...(options.firstParent === true ? ['--first-parent'] : []),
    '-z', '--no-show-signature', '--encoding=UTF-8', COMMIT_FORMAT, spec, '--',
  ];
  const ran = await runChecked(git, args, { cwd: repo });
  return ran.ok ? ok(parseCommits(ran.value.stdout.toString('utf8'))) : ran;
}

/**
 * Commits reachable from any of `revisions` whose trailer `key` (compared
 * case-insensitively, its last occurrence, as Git reads trailers) is exactly
 * `value`, newest first, each once. Git's search narrows the log; the
 * trailers decide, so a mention in a message or a longer value never counts.
 */
export async function commitsWithTrailer(
  git: Git, repo: string, revisions: readonly string[], key: string, value: string,
): Promise<Result<CommitInfo[], GitError>> {
  for (const revision of revisions) {
    const checked = checkRevision(revision);
    if (!checked.ok) return checked;
  }
  if (revisions.length === 0) return ok([]);
  const args = [
    'log', '--topo-order', '-z', '--no-show-signature', '--encoding=UTF-8', '--regexp-ignore-case', '--fixed-strings',
    `--grep=${key}: ${value}`, COMMIT_FORMAT, ...new Set(revisions), '--',
  ];
  const ran = await runChecked(git, args, { cwd: repo });
  if (!ran.ok) return ran;
  const wanted = key.toLowerCase();
  return ok(parseCommits(ran.value.stdout.toString('utf8')).filter((c) => c.trailers.findLast((t) => t.key.toLowerCase() === wanted)?.value === value));
}

const STATUS: Readonly<Record<string, FileChange['change']>> = { A: 'created', M: 'modified', T: 'modified', D: 'deleted' };

/** Files that differ between two revisions, with renames detected. `from` null means "from nothing". */
export async function changedPaths(git: Git, repo: string, from: string | null, to: string): Promise<Result<FileChange[], GitError>> {
  const ends = await diffEnds(git, repo, from, to);
  if (!ends.ok) return ends;
  const args = ['diff-tree', '-r', '-z', '--name-status', '-M', '--no-commit-id', ends.value.from, ends.value.to];
  const ran = await runChecked(git, args, { cwd: repo });
  if (!ran.ok) return ran;
  const tokens = ran.value.stdout.toString('utf8').split('\0');
  const changes: FileChange[] = [];
  for (let i = 0; i < tokens.length - 1; ) {
    const status = tokens[i++] ?? '';
    if (status.startsWith('R')) {
      const oldPath = tokens[i++] ?? '';
      changes.push({ change: 'renamed', path: tokens[i++] ?? '', oldPath });
    } else {
      changes.push({ change: STATUS[status[0] ?? ''] ?? 'modified', path: tokens[i++] ?? '' });
    }
  }
  return ok(changes);
}

/** How every patch is made: renames found, plain prefixes, and no external program or filter run. */
export const DIFF_FLAGS = ['--no-ext-diff', '--no-textconv', '--no-color', '-M', '--src-prefix=a/', '--dst-prefix=b/'] as const;

/** One commit in a document's history (or the repository's), and what it did to the document. */
export interface PathVersion {
  readonly sha: Sha;
  readonly date: Date;
  readonly author: string;
  readonly subject: string;
  /** With a path: what this commit did to the document, and its name then. */
  readonly change?: FileChange['change'];
  readonly path?: string;
  readonly oldPath?: string;
}

const STATUS_LETTERS: Readonly<Record<string, FileChange['change']>> = { ...STATUS, R: 'renamed', C: 'created' };

/**
 * The commits reachable from `revision` that changed `path` — following it
 * back through renames — or any file when no path is given; newest first, at
 * most `limit`. Each carries what it did to the document and the document's
 * name in it, so an earlier version can be read under the name it had.
 */
export async function pathHistory(
  git: Git, repo: string, revision: string, path: string | undefined, limit: number,
): Promise<Result<PathVersion[], GitError>> {
  const rev = checkRevision(revision);
  if (!rev.ok) return rev;
  if (path !== undefined) {
    const checked = checkTreePath(path);
    if (!checked.ok) return checked;
  }
  const count = Math.max(1, Math.floor(limit));
  // NUL-separated fields; with a path, each commit's are followed by "\n<status>",
  // its name(s), each NUL-terminated (a rename names both).
  const args = [
    'log', '--topo-order', '-z', '--no-show-signature', '--encoding=UTF-8', '--format=%H%x00%aI%x00%an%x00%s', `--max-count=${count}`,
    ...(path === undefined ? [] : ['--follow', '--name-status', '-M']), rev.value, '--', ...(path === undefined ? [] : [path]),
  ];
  const ran = await runChecked(git, args, { cwd: repo });
  if (!ran.ok) return ran;
  const tokens = ran.value.stdout.toString('utf8').split('\0');
  const versions: PathVersion[] = [];
  for (let i = 0; i + 4 <= tokens.length; ) {
    const [sha = '', date = '', author = '', subject = ''] = tokens.slice(i, i + 4);
    i += 4;
    const status = tokens[i]?.startsWith('\n') === true ? tokens[i++]?.trim() ?? '' : '';
    if (sha.trim() === '') break;
    const base = { sha, date: new Date(date), author, subject };
    if (status === '') {
      versions.push(base);
      continue;
    }
    const change = STATUS_LETTERS[status[0] ?? ''] ?? 'modified';
    if (status.startsWith('R') || status.startsWith('C')) {
      const oldPath = tokens[i++] ?? '';
      versions.push({ ...base, change, path: tokens[i++] ?? '', ...(status.startsWith('R') ? { oldPath } : {}) });
    } else {
      versions.push({ ...base, change, path: tokens[i++] ?? '' });
    }
  }
  return ok(versions);
}

/**
 * The patch between two revisions (or trees), for people and models to read,
 * limited to `paths` when given. External diff programs and text conversion
 * filters from configuration or attributes are switched off: reading a change
 * must not run anything.
 */
export async function diffText(git: Git, repo: string, from: string | null, to: string, paths: readonly string[] = []): Promise<Result<string, GitError>> {
  for (const path of paths) {
    const checked = checkTreePath(path);
    if (!checked.ok) return checked;
  }
  const ends = await diffEnds(git, repo, from, to);
  if (!ends.ok) return ends;
  const args = ['diff', ...DIFF_FLAGS, ends.value.from, ends.value.to, '--', ...paths];
  const ran = await runChecked(git, args, { cwd: repo });
  return ran.ok ? ok(ran.value.stdout.toString('utf8')) : ran;
}

/** The modes a file can have in a tree. */
export const TREE_MODES = { file: '100644', executable: '100755', symlink: '120000' } as const;

export interface TreeEntry {
  /** Slash-separated, from the root of the tree. */
  readonly path: string;
  /** One of `TREE_MODES`. */
  readonly mode: string;
  /** The blob's object name: the content hash of this exact content. */
  readonly sha: Sha;
  /** The blob's size in bytes. */
  readonly size: number;
}

/** Every file in the revision's tree, or only those under the directory `under`; submodules are not files. */
export async function listTree(git: Git, repo: string, revision: string, under?: string): Promise<Result<TreeEntry[], GitError>> {
  if (under !== undefined) {
    const checked = checkTreePath(under);
    if (!checked.ok) return checked;
  }
  const sha = await resolveRevision(git, repo, revision);
  if (!sha.ok) return sha;
  const args = ['ls-tree', '-r', '-z', '--long', '--full-tree', sha.value, ...(under === undefined ? [] : ['--', under])];
  const ran = await runChecked(git, args, { cwd: repo });
  if (!ran.ok) return ran;
  // Each record is "<mode> <type> <object> <size>\t<path>", the size padded with spaces.
  const entries: TreeEntry[] = [];
  for (const record of ran.value.stdout.toString('utf8').split('\0')) {
    const tab = record.indexOf('\t');
    const [mode = '', type = '', object = '', size = ''] = record.slice(0, tab).split(/ +/);
    if (tab > 0 && type === 'blob') entries.push({ path: record.slice(tab + 1), mode, sha: object, size: Number(size) });
  }
  return ok(entries);
}

// What `cat-file --batch` prints before each blob's content ("<object> blob <size>\n")
// and after it ("\n"), bounded generously, so a chunk's output is known before it runs.
const BATCH_OVERHEAD_BYTES = 128;

/**
 * The content of each blob, by object name: many files for a few processes
 * rather than one each, which is what makes reading a whole tree affordable.
 * The blobs are read in chunks whose output fits the output limit; a single
 * blob larger than the limit is `output-too-large`, as reading it alone is.
 */
export async function readBlobs(git: Git, repo: string, blobs: readonly Pick<TreeEntry, 'sha' | 'size'>[]): Promise<Result<Map<Sha, Buffer>, GitError>> {
  const wanted = new Map<Sha, number>();
  for (const { sha, size } of blobs) {
    // Object names are the whole input: one that is not a full SHA could be a revision expression.
    const checked = checkSha(sha);
    if (!checked.ok) return checked;
    wanted.set(sha, size);
  }
  const chunks: Sha[][] = [];
  let room = 0;
  for (const [sha, size] of wanted) {
    const needs = size + BATCH_OVERHEAD_BYTES;
    if (chunks.length === 0 || needs > room) {
      chunks.push([]);
      room = git.maxOutputBytes;
    }
    chunks.at(-1)?.push(sha);
    room -= needs;
  }
  const found = new Map<Sha, Buffer>();
  for (const chunk of chunks) {
    const args = ['cat-file', '--batch'];
    const ran = await runChecked(git, args, { cwd: repo, input: `${chunk.join('\n')}\n` });
    if (!ran.ok) return ran;
    const read = parseBatch(ran.value.stdout, chunk, found);
    if (!read.ok) return err(failure(args, { ...ran.value, stderr: read.error }));
  }
  return ok(found);
}

/** Reads `cat-file --batch` output for `shas`, in order, into `into`; otherwise why it cannot be read. */
function parseBatch(output: Buffer, shas: readonly Sha[], into: Map<Sha, Buffer>): Result<void, string> {
  let at = 0;
  for (const sha of shas) {
    const newline = output.indexOf(0x0a, at);
    if (newline < 0) return err(`no output for ${sha}`);
    const [object = '', type = '', size = ''] = output.subarray(at, newline).toString('utf8').split(' ');
    // A blob the tree names but the repository lacks is a broken repository, never an empty file.
    if (object !== sha || type !== 'blob') return err(`${sha} ${type === '' ? 'missing' : `is ${type}`}`);
    const start = newline + 1;
    const end = start + Number(size);
    if (!Number.isSafeInteger(end) || end >= output.length) return err(`output for ${sha} is cut short`);
    into.set(sha, output.subarray(start, end));
    at = end + 1;
  }
  return ok(undefined);
}

/** Every file in the revision's tree, as slash-separated paths. */
export async function listFiles(git: Git, repo: string, revision: string): Promise<Result<string[], GitError>> {
  const entries = await listTree(git, repo, revision);
  return entries.ok ? ok(entries.value.map((e) => e.path)) : entries;
}

const MISSING_PATH = /Not a valid object name|bad file|does not exist in|exists on disk, but not in/i;

/** A file's bytes as committed in `revision`. */
export async function readFileAt(git: Git, repo: string, revision: string, path: string): Promise<Result<Buffer, GitError>> {
  const checked = checkTreePath(path);
  if (!checked.ok) return checked;
  const sha = await resolveRevision(git, repo, revision);
  if (!sha.ok) return sha;
  const args = ['cat-file', 'blob', `${sha.value}:${path}`];
  const ran = await runGit(git, args, { cwd: repo });
  if (!ran.ok) return ran;
  if (ran.value.exitCode === 0) return ok(ran.value.stdout);
  return err(MISSING_PATH.test(ran.value.stderr) ? { reason: 'not-found', path } : failure(args, ran.value));
}

/** A file's UTF-8 text as committed in `revision`, or undefined when the revision has no such file. */
export async function readTextAt(git: Git, repo: string, revision: string, path: string): Promise<Result<string | undefined, GitError>> {
  const read = await readFileAt(git, repo, revision, path);
  if (read.ok) return ok(read.value.toString('utf8'));
  return read.error.reason === 'not-found' ? ok(undefined) : read;
}

/** Whether `path` is a file or a directory in `revision`; `''` is the root directory. */
export async function pathTypeAt(
  git: Git, repo: string, revision: string, path: string,
): Promise<Result<'file' | 'directory' | undefined, GitError>> {
  const sha = await resolveRevision(git, repo, revision);
  if (!sha.ok) return sha;
  if (path === '') return ok('directory');
  const checked = checkTreePath(path);
  if (!checked.ok) return checked;
  const args = ['cat-file', '-t', `${sha.value}:${path}`];
  const ran = await runGit(git, args, { cwd: repo });
  if (!ran.ok) return ran;
  if (ran.value.exitCode !== 0) return MISSING_PATH.test(ran.value.stderr) ? ok(undefined) : err(failure(args, ran.value));
  const type = ran.value.stdout.toString('utf8').trim();
  return ok(type === 'tree' ? 'directory' : type === 'blob' ? 'file' : undefined);
}

/** The latest commit on `revision`'s first-parent history that added `path` — a merge, for what an accept brought — if any. */
export async function lastAdded(git: Git, repo: string, revision: string, path: string): Promise<Result<Sha | undefined, GitError>> {
  const checked = checkTreePath(path);
  if (!checked.ok) return checked;
  const sha = await resolveRevision(git, repo, revision);
  if (!sha.ok) return sha;
  const text = await runForText(git, ['log', '--first-parent', '--diff-filter=A', '--format=%H', '-n', '1', sha.value, '--', path], { cwd: repo });
  if (!text.ok) return text;
  return ok(text.value === '' ? undefined : text.value);
}
