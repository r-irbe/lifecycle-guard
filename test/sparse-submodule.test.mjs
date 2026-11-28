import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const cli = fileURLToPath(new URL('../scripts/sparse-submodule.sh', import.meta.url));
const bootstrap = fileURLToPath(new URL('../scripts/init-sparse-submodules.sh', import.meta.url));
const dependency = 'vendor/dependency';
const manifestFile = '.sparse-submodules.json';
const env = {
  PATH: process.env.PATH,
  LANG: 'C',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
};

function command(program, args, cwd, data = '') {
  // Regular files retain child output on hosts that deny socket-pair reads.
  const dir = mkdtempSync(join(tmpdir(), 'sparse-child-'));
  try {
    const input = join(dir, 'input');
    const output = join(dir, 'output');
    const errors = join(dir, 'errors');
    writeFileSync(input, data);
    const stdio = [openSync(input, 'r'), openSync(output, 'w'), openSync(errors, 'w')];
    let result;
    try {
      result = spawnSync(program, args, { cwd, stdio, env });
    } finally {
      stdio.forEach(closeSync);
    }
    if (result.error) throw result.error;
    return {
      status: result.status,
      stdout: readFileSync(output, 'utf8').trimEnd(),
      stderr: readFileSync(errors, 'utf8').trimEnd(),
    };
  } finally {
    rmSync(dir, { recursive: true });
  }
}

function git(cwd, args, data) {
  const result = command('git', args, cwd, data);
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout;
}

function importCommit(repo, message, files, { gitlink, parent } = {}) {
  const start = `commit refs/heads/main\ncommitter Fixture <fixture@example.test> 1760000000 +0000\ndata ${message.length}\n${message}\n`;
  const tree = Object.entries(files).map(([path, data]) =>
    `M 100644 inline ${path}\ndata ${Buffer.byteLength(data)}\n${data}\n`,
  ).join('');
  const link = gitlink ? `M 160000 ${gitlink} ${dependency}\n` : '';
  const from = parent ? `from ${parent}\n` : '';
  git(repo, ['fast-import', '--quiet'], `${start}${from}${tree}${link}\ndone\n`);
  return git(repo, ['rev-parse', 'HEAD']);
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'sparse-lifecycle-'));
  t.after(() => rmSync(root, { recursive: true }));
  git(root, ['init', '--bare', '--initial-branch=main', 'owner.git']);
  git(root, ['init', '--initial-branch=main', 'consumer']);
  const owner = join(root, 'owner.git');
  const consumer = join(root, 'consumer');
  const module = join(consumer, dependency);
  const url = pathToFileURL(owner).href;
  git(owner, ['config', 'uploadpack.allowFilter', 'true']);
  git(owner, ['config', 'uploadpack.allowAnySHA1InWant', 'true']);
  const pin = importCommit(owner, 'first', { 'keep/file': 'first\n', 'omit/file': 'omitted\n' });
  const entry = { name: 'dependency', path: dependency, url, commit: pin, sparse_paths: ['keep'], mode: 'cone' };
  const manifest = { version: 1, entries: [entry] };
  importCommit(consumer, 'consumer', {
    '.gitmodules': `[submodule "dependency"]\n\tpath = ${dependency}\n\turl = ${url}\n`,
    [manifestFile]: `${JSON.stringify(manifest, null, 2)}\n`,
  }, { gitlink: pin });
  git(consumer, ['checkout', 'main']);
  return { owner, consumer, module, manifest, pin };
}

function run(state, ...args) {
  return command('bash', [cli, ...args], state.consumer);
}

function passes(state, ...args) {
  const result = run(state, ...args);
  assert.equal(result.status, 0, `${args.join(' ')}: ${result.stdout}${result.stderr}`);
  return result;
}

function fails(state, ...args) {
  const result = run(state, ...args);
  assert.equal(result.status, 1, `${args.join(' ')}: ${result.stdout}${result.stderr}`);
  return result;
}

test('bootstraps a clean pinned cone and supports repeated init', (t) => {
  const state = fixture(t);
  fails(state, 'check');
  const setup = command(bootstrap, [], state.consumer);
  assert.equal(setup.status, 0, setup.stderr);
  passes(state, 'init');
  passes(state, 'check');
  passes(state, 'audit');
  assert.equal(git(state.module, ['rev-parse', 'HEAD']), state.pin);
  assert.equal(readFileSync(join(state.module, 'keep/file'), 'utf8'), 'first\n');
  assert.equal(existsSync(join(state.module, 'omit')), false);
});

test('refuses to fix dirty or untracked submodule content', (t) => {
  const state = fixture(t);
  passes(state, 'init');
  writeFileSync(join(state.module, 'keep/file'), 'local edit');
  fails(state, 'audit');
  fails(state, 'sync');
  assert.equal(readFileSync(join(state.module, 'keep/file'), 'utf8'), 'local edit');
  git(state.module, ['checkout', '--', 'keep/file']);
  writeFileSync(join(state.module, 'untracked'), 'local file');
  fails(state, 'check');
});

test('detects cone and SHA drift and sync restores the declared state', (t) => {
  const state = fixture(t);
  passes(state, 'init');
  git(state.module, ['sparse-checkout', 'set', '--cone', 'omit']);
  fails(state, 'audit');
  passes(state, 'sync');
  assert.equal(git(state.module, ['sparse-checkout', 'list']), 'keep');
  const next = importCommit(state.owner, 'second', { 'keep/file': 'second\n' }, { parent: state.pin });
  git(state.module, ['fetch', 'origin', 'main']);
  git(state.module, ['checkout', '--detach', next]);
  fails(state, 'check');
  passes(state, 'sync');
  assert.equal(git(state.module, ['rev-parse', 'HEAD']), state.pin);
});

test('bump stages the manifest and gitlink together at a published owner commit', (t) => {
  const state = fixture(t);
  passes(state, 'init');
  const next = importCommit(state.owner, 'second', { 'keep/file': 'second\n' }, { parent: state.pin });
  passes(state, 'bump', 'dependency', next);
  passes(state, 'sync');
  passes(state, 'check');
  const indexedManifest = JSON.parse(git(state.consumer, ['show', `:${manifestFile}`]));
  assert.equal(indexedManifest.entries[0].commit, next);
  assert.equal(git(state.consumer, ['rev-parse', `:${dependency}`]), next);
  assert.equal(git(state.module, ['rev-parse', 'HEAD']), next);
  assert.equal(readFileSync(join(state.module, 'keep/file'), 'utf8'), 'second\n');
});

test('fails closed when the manifest is missing, invalid or disagrees with the index', (t) => {
  const state = fixture(t);
  const manifest = join(state.consumer, manifestFile);
  rmSync(manifest);
  fails(state, 'init');
  writeFileSync(manifest, 'invalid');
  fails(state, 'check');
  state.manifest.entries[0].commit = '0'.repeat(40);
  writeFileSync(manifest, JSON.stringify(state.manifest));
  fails(state, 'audit');
  assert.equal(existsSync(join(state.module, '.git')), false);
});

test('bootstraps from a linked consumer worktree with a separate module Git directory', (t) => {
  const state = fixture(t);
  passes(state, 'init');
  const linked = join(dirname(state.consumer), 'linked');
  git(state.consumer, ['worktree', 'add', '--detach', linked]);
  passes({ consumer: linked }, 'init');
  const firstGitDir = git(state.module, ['rev-parse', '--absolute-git-dir']);
  const linkedGitDir = git(join(linked, dependency), ['rev-parse', '--absolute-git-dir']);
  assert.notEqual(linkedGitDir, firstGitDir);
  passes(state, 'check');
});

test('reports rejected partial-clone transport and refuses to reuse its full clone on retry', (t) => {
  const state = fixture(t);
  git(state.owner, ['config', 'uploadpack.allowFilter', 'false']);
  fails(state, 'init');
  fails(state, 'check');
  fails(state, 'init');
});
