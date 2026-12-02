// Documented behaviour: mcp.md "Changing documents" — edit, restore, remove and
// move change only the actor's worktree, each a draft until committed; paths
// that leave the worktree, enter its Git internals, pass through a link or
// that a platform could not hold are refused with nothing changed. cli.md
// "Knowledge" — history lists the accepted main's commits for a document,
// following renames, and shows it at one of them; diff compares the accepted
// main (or a commit from history) with the actor's worktree (or a commit).
// principles.md 20 — no operation discards a committed version.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { withInstallation, type TestInstallation } from '../../support/installation.ts';

const MCP = { surface: 'mcp' } as const;
const AS = { actor: 'gardener' } as const;
const worktree = (t: TestInstallation) => join(t.vault.worktrees, 'gardener');
const inWorktree = (t: TestInstallation, path: string) => join(worktree(t), ...path.split('/'));
const draft = (t: TestInstallation, path: string) => readFileSync(inWorktree(t, path), 'utf8');

/** Commits `files` on main as the owner and accepts it; returns the commit. */
function onMain(t: TestInstallation, files: Record<string, string | null>, message: string): string {
  for (const [path, content] of Object.entries(files)) {
    if (content === null) t.repo.git('rm', '-q', path);
    else t.repo.write(path, content);
  }
  t.repo.commit(message);
  const sha = t.repo.git('rev-parse', 'HEAD');
  t.accept(sha);
  return sha;
}

test('edit replaces one exact passage in the draft and shows the changed lines', withInstallation(async (t) => {
  onMain(t, { 'notes/a.md': '# A\n\nThe kettle is blue.\nThe pot is red.\n' }, 'notes');
  const edited = await t.run('edit', { path: 'notes/a.md', oldText: 'kettle is blue', newText: 'kettle is green', ...AS }, MCP);
  assert.equal(edited.status, 'ok', edited.text);
  assert.equal(draft(t, 'notes/a.md'), '# A\n\nThe kettle is green.\nThe pot is red.\n');
  assert.match(edited.text, /-The kettle is blue\./);
  assert.match(edited.text, /\+The kettle is green\./);
  assert.equal(t.repo.git('show', 'HEAD:notes/a.md'), '# A\n\nThe kettle is blue.\nThe pot is red.', 'main is untouched');

  // A second edit works on the draft, not on what read shows.
  const again = await t.run('edit', { path: 'notes/a.md', oldText: 'kettle is green', newText: 'kettle is grey', ...AS }, MCP);
  assert.equal(again.status, 'ok', again.text);
  assert.match(draft(t, 'notes/a.md'), /kettle is grey/);
}));

test('edit changes nothing when the passage is missing or occurs more than once, and says which', withInstallation(async (t) => {
  onMain(t, { 'notes/a.md': 'red\nred\nblue\n' }, 'notes');
  await t.run('edit', { path: 'notes/a.md', oldText: 'blue', newText: 'blue', ...AS }, MCP);
  const missing = await t.run('edit', { path: 'notes/a.md', oldText: 'green', newText: 'x', ...AS }, MCP);
  assert.equal(missing.status, 'refused');
  assert.match(missing.text, /not found/i);
  assert.match(missing.text, /read it with the actor/);
  const twice = await t.run('edit', { path: 'notes/a.md', oldText: 'red', newText: 'x', ...AS }, MCP);
  assert.equal(twice.status, 'refused');
  assert.match(twice.text, /2 times/);
  assert.equal(draft(t, 'notes/a.md'), 'red\nred\nblue\n');
  const absent = await t.run('edit', { path: 'notes/none.md', oldText: 'a', newText: 'b', ...AS }, MCP);
  assert.equal(absent.status, 'refused');
  assert.equal(existsSync(inWorktree(t, 'notes/none.md')), false);
  const empty = await t.run('edit', { path: 'notes/a.md', oldText: '', newText: 'b', ...AS }, MCP);
  assert.equal(empty.status, 'invalid');
}));

test('edit matches a document with Windows line endings and keeps them', withInstallation(async (t) => {
  onMain(t, { 'notes/a.md': 'one\r\ntwo\r\nthree\r\n' }, 'notes');
  const edited = await t.run('edit', { path: 'notes/a.md', oldText: 'one\ntwo', newText: 'one\n2', ...AS }, MCP);
  assert.equal(edited.status, 'ok', edited.text);
  assert.equal(draft(t, 'notes/a.md'), 'one\r\n2\r\nthree\r\n');
}));

test('history lists a document\'s commits newest first, following a move, and shows it at one of them', withInstallation(async (t) => {
  const first = onMain(t, { 'a.md': 'one\n' }, 'Start a');
  onMain(t, { 'other.md': 'x\n' }, 'Unrelated');
  const second = onMain(t, { 'a.md': 'one\ntwo\n' }, 'Grow a');
  t.repo.git('mv', 'a.md', 'b.md');
  const moved = onMain(t, {}, 'Move a to b');
  const listed = await t.run('history', { path: 'b.md' });
  assert.equal(listed.status, 'ok', listed.text);
  const shas = (listed.data as { versions: { sha: string }[] }).versions.map((v) => v.sha);
  assert.deepEqual(shas, [moved, second, first]);
  assert.match(listed.text, /Move a to b/);
  assert.match(listed.text, /Start a/);
  assert.doesNotMatch(listed.text, /Unrelated/);

  const old = await t.run('history', { path: 'b.md', at: first });
  assert.equal(old.status, 'ok', old.text);
  assert.match(old.text, /^one\n/);
  const limited = await t.run('history', { path: 'b.md', limit: 1 });
  assert.equal((limited.data as { versions: unknown[] }).versions.length, 1);
  const vault = await t.run('history', {});
  assert.match(vault.text, /Unrelated/);
}));

test('history, diff and restore take only commits on the accepted main\'s history', withInstallation(async (t) => {
  onMain(t, { 'a.md': 'one\n' }, 'Start a');
  t.repo.write('a.md', 'unaccepted\n');
  t.repo.commit('not accepted');
  const unaccepted = t.repo.git('rev-parse', 'HEAD');
  t.repo.git('reset', '-q', '--hard', 'HEAD~1');
  for (const [name, params] of [
    ['history', { path: 'a.md', at: unaccepted }],
    ['diff', { path: 'a.md', from: unaccepted, ...AS }],
    ['restore', { path: 'a.md', at: unaccepted, ...AS }],
  ] as const) {
    const outcome = await t.run(name, params, MCP);
    assert.equal(outcome.status, 'refused', `${name}: ${outcome.text}`);
    assert.match(outcome.text, /not in the accepted main's history/);
  }
  for (const at of ['HEAD', '--output=/tmp/x', 'main~1']) {
    const outcome = await t.run('history', { path: 'a.md', at });
    assert.equal(outcome.status, 'invalid', at);
  }
}));

test('diff shows the draft against the accepted main, new documents included, or between two commits', withInstallation(async (t) => {
  const first = onMain(t, { 'a.md': 'one\n' }, 'Start a');
  const second = onMain(t, { 'a.md': 'one\ntwo\n' }, 'Grow a');
  await t.run('write', { path: 'new.md', content: 'fresh\n', ...AS }, MCP);
  await t.run('edit', { path: 'a.md', oldText: 'two', newText: 'three', ...AS }, MCP);
  const draftDiff = await t.run('diff', AS, MCP);
  assert.equal(draftDiff.status, 'ok', draftDiff.text);
  assert.match(draftDiff.text, /\+fresh/);
  assert.match(draftDiff.text, /-two\n\+three/);
  const onePath = await t.run('diff', { path: 'a.md', ...AS }, MCP);
  assert.doesNotMatch(onePath.text, /fresh/);
  const between = await t.run('diff', { path: 'a.md', from: first, to: second });
  assert.match(between.text, /\+two/);
  assert.doesNotMatch(between.text, /three/);
  const noActor = await t.run('diff', {}, { surface: 'mcp', caller: { surface: 'mcp' } });
  assert.equal(noActor.status, 'invalid');
}));

test('diff for an actor with no worktree yet makes none, and no branch: looking is not changing', withInstallation(async (t) => {
  onMain(t, { 'a.md': 'one\n' }, 'Start a');
  const looked = await t.run('diff', AS, MCP);
  assert.equal(looked.status, 'ok', looked.text);
  assert.match(looked.text, /No differences/);
  assert.equal(existsSync(worktree(t)), false);
  assert.equal(t.repo.git('branch', '--list', 'actor/gardener'), '');
}));

test('restore brings back an earlier version as a draft, and removes a document that did not exist then', withInstallation(async (t) => {
  const before = onMain(t, { 'other.md': 'x\n' }, 'Before a');
  const first = onMain(t, { 'a.md': 'one\n' }, 'Start a');
  onMain(t, { 'a.md': 'one\ntwo\n' }, 'Grow a');
  const restored = await t.run('restore', { path: 'a.md', at: first, ...AS }, MCP);
  assert.equal(restored.status, 'ok', restored.text);
  assert.equal(draft(t, 'a.md'), 'one\n');
  const gone = await t.run('restore', { path: 'a.md', at: before, ...AS }, MCP);
  assert.equal(gone.status, 'ok', gone.text);
  assert.equal(existsSync(inWorktree(t, 'a.md')), false);
  assert.match(gone.text, /did not exist/);
}));

test('remove and move change only the draft; move never replaces a document', withInstallation(async (t) => {
  onMain(t, { 'a.md': 'A\n', 'b.md': 'B\n', 'dir/c.md': 'C\n' }, 'docs');
  const moved = await t.run('move', { path: 'a.md', to: 'notes/a.md', ...AS }, MCP);
  assert.equal(moved.status, 'ok', moved.text);
  assert.equal(existsSync(inWorktree(t, 'a.md')), false);
  assert.equal(draft(t, 'notes/a.md'), 'A\n');
  const over = await t.run('move', { path: 'b.md', to: 'notes/a.md', ...AS }, MCP);
  assert.equal(over.status, 'refused');
  assert.equal(draft(t, 'b.md'), 'B\n');

  const removed = await t.run('remove', { path: 'b.md', ...AS }, MCP);
  assert.equal(removed.status, 'ok', removed.text);
  assert.equal(existsSync(inWorktree(t, 'b.md')), false);
  for (const path of ['b.md', 'dir']) {
    const refused = await t.run('remove', { path, ...AS }, MCP);
    assert.equal(refused.status, 'refused', path);
  }
  assert.equal(draft(t, 'dir/c.md'), 'C\n');
  assert.equal(t.repo.git('show', 'HEAD:a.md'), 'A', 'main is untouched');
}));

test('every changing operation refuses a path out of the worktree, into Git, through a link, or unholdable, changing nothing', withInstallation(async (t) => {
  onMain(t, { 'a.md': 'A\n' }, 'docs');
  await t.run('write', { path: 'keep.md', content: 'x', ...AS }, MCP);
  const bad = [
    '../outside.md', '/etc/passwd', 'C:/x.md', 'notes/../../escape.md', '.git/config', 'notes/.GIT/x.md',
    'bad\u0001name.md', 'other:a.md', 'notes./a.md', 'a.md ', 'CON', 'notes/aux.md', 'lpt1.txt',
  ];
  const calls = (path: string): [string, Record<string, unknown>][] => [
    ['write', { path, content: 'x', ...AS }],
    ['edit', { path, oldText: 'A', newText: 'B', ...AS }],
    ['restore', { path, at: t.repo.git('rev-parse', 'HEAD'), ...AS }],
    ['remove', { path, ...AS }],
    ['move', { path, to: 'moved.md', ...AS }],
    ['move', { path: 'a.md', to: path, ...AS }],
  ];
  for (const path of bad) {
    for (const [name, params] of calls(path)) {
      const outcome = await t.run(name, params, MCP);
      assert.equal(outcome.status, 'refused', `${name} ${JSON.stringify(params)}: ${outcome.text}`);
    }
  }
  assert.equal(draft(t, 'a.md'), 'A\n');
  assert.equal(existsSync(inWorktree(t, 'moved.md')), false);

  if (process.platform !== 'win32') {
    mkdirSync(join(t.dir.path, 'elsewhere'));
    writeFileSync(join(t.dir.path, 'elsewhere', 'a.md'), 'A\n');
    symlinkSync(join(t.dir.path, 'elsewhere'), inWorktree(t, 'link'));
    for (const [name, params] of calls('link/a.md')) {
      const outcome = await t.run(name, params, MCP);
      assert.equal(outcome.status, 'refused', `${name} through a link: ${outcome.text}`);
    }
    assert.equal(readFileSync(join(t.dir.path, 'elsewhere', 'a.md'), 'utf8'), 'A\n');
    symlinkSync(inWorktree(t, 'a.md'), inWorktree(t, 'alias.md'));
    const viaLink = await t.run('remove', { path: 'alias.md', ...AS }, MCP);
    assert.equal(viaLink.status, 'refused', 'a link itself is not a document');
  }
}));

test('no regrets: after edits, a removal and a move are committed, every committed version can still be seen and restored', withInstallation(async (t) => {
  const first = onMain(t, { 'notes/a.md': 'version one\n' }, 'One');
  await t.run('edit', { path: 'notes/a.md', oldText: 'one', newText: 'two', ...AS }, MCP);
  assert.equal((await t.run('commit', { message: 'Two', ...AS }, MCP)).status, 'ok');
  await t.run('move', { path: 'notes/a.md', to: 'notes/b.md', ...AS }, MCP);
  assert.equal((await t.run('commit', { message: 'Moved', ...AS }, MCP)).status, 'ok');
  await t.run('remove', { path: 'notes/b.md', ...AS }, MCP);
  assert.equal((await t.run('commit', { message: 'Removed', ...AS }, MCP)).status, 'ok');
  const branch = t.repo.git('rev-parse', 'refs/heads/actor/gardener');
  t.repo.git('merge', '-q', '--ff-only', branch);
  t.accept(branch);

  const listed = await t.run('history', { path: 'notes/b.md' });
  assert.deepEqual((listed.data as { versions: { subject: string }[] }).versions.map((v) => v.subject), ['Removed', 'Moved', 'Two', 'One']);
  const restored = await t.run('restore', { path: 'notes/a.md', at: first, ...AS }, MCP);
  assert.equal(restored.status, 'ok', restored.text);
  assert.equal(draft(t, 'notes/a.md'), 'version one\n');
}));

test('read with an actor shows its own copy: a draft, or a commit not yet merged, which read alone does not', withInstallation(async (t) => {
  onMain(t, { 'a.md': 'merged\n' }, 'Start a');
  await t.run('write', { path: 'new.md', content: 'committed, not merged\n', ...AS }, MCP);
  assert.equal((await t.run('commit', { message: 'New', ...AS }, MCP)).status, 'ok');
  await t.run('edit', { path: 'a.md', oldText: 'merged', newText: 'draft', ...AS }, MCP);

  assert.equal((await t.run('read', { path: 'new.md' }, MCP)).status, 'failed', 'not on the accepted main');
  const committed = await t.run('read', { path: 'new.md', ...AS }, MCP);
  assert.equal(committed.status, 'ok', committed.text);
  assert.match(committed.text, /^committed, not merged\n/);
  assert.match(committed.text, /as in actor\/gardener's worktree/);
  assert.match((await t.run('read', { path: 'a.md', ...AS }, MCP)).text, /^draft\n/);
  assert.match((await t.run('read', { path: 'a.md' }, MCP)).text, /^merged\n/);

  for (const path of ['../outside.md', '.git/config', 'other:a.md']) {
    assert.equal((await t.run('read', { path, ...AS }, MCP)).status, 'refused', path);
  }
}));

test('read with an actor that has no worktree yet reads the accepted main, and makes nothing', withInstallation(async (t) => {
  onMain(t, { 'a.md': 'merged\n' }, 'Start a');
  const read = await t.run('read', { path: 'a.md', ...AS }, MCP);
  assert.match(read.text, /^merged\n/);
  assert.equal(existsSync(worktree(t)), false);
  assert.equal(t.repo.git('branch', '--list', 'actor/gardener'), '');
}));
