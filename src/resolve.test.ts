import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const script = resolve(process.cwd(), 'resolve-channel/resolve.sh');

const git = (cwd: string, ...args: string[]) => execFileSync(
  'git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'tag.gpgSign=false', '-c', 'commit.gpgSign=false', ...args],
  { cwd, stdio: 'ignore' },
);

// Runs the script for branch in the repository cwd, with a channel index that has feature/abc in status.
function run(dir: string, cwd: string, branch: string, status = 'active', compute = 'true') {
  const fixture = join(dir, 'channels.json');
  const output = join(dir, 'output');
  writeFileSync(fixture, JSON.stringify({ channels: [{ channel: 'feature-abc', branch: 'feature/abc', status }] }));
  writeFileSync(output, '');
  const result = spawnSync('bash', [script], { cwd, encoding: 'utf8', env: {
    ...process.env, GITHUB_REF: `refs/heads/${branch}`, GITHUB_OUTPUT: output,
    CHANNEL_KIND: 'host', CHANNELS_URL: `file://${fixture}`, COMPUTE_VERSION: compute,
    GITHUB_RUN_NUMBER: '7', GITHUB_RUN_ATTEMPT: '1',
  } });
  return { result, output: readFileSync(output, 'utf8') };
}

function fixtureRepository(body: (dir: string, repository: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'channel-resolve-'));
  const repository = join(dir, 'repository');
  try {
    execFileSync('git', ['init', '-b', 'feature/abc', repository], { stdio: 'ignore' });
    git(repository, 'commit', '--allow-empty', '-m', 'initial');
    body(dir, repository);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('resolves only promoted channels of a repository with stable tags', () => fixtureRepository((dir, repository) => {
  const missing = run(dir, repository, 'feature/abc');
  assert.notEqual(missing.result.status, 0);
  assert.match(missing.result.stdout, /no stable vX.Y.Z tag/);
  git(repository, 'tag', 'v0.4.0');
  git(repository, 'tag', 'v0.5.0');
  const active = run(dir, repository, 'feature/abc');
  assert.equal(active.result.status, 0, active.result.stderr);
  assert.match(active.output, /enabled=true\nchannel=feature-abc\nversion=0\.5\.1-feature-abc\.7\.1/);
  assert.doesNotMatch(run(dir, repository, 'main').output, /enabled=true/);
  assert.doesNotMatch(run(dir, repository, 'feature/abc', 'archived').output, /enabled=true/);
}));

test('counts on from a patch tagged outside the branch', () => fixtureRepository((dir, repository) => {
  git(repository, 'tag', 'v0.23.0');
  git(repository, 'checkout', '-b', 'release/0.23');
  git(repository, 'commit', '--allow-empty', '-m', 'patch');
  git(repository, 'tag', '-a', 'v0.23.1', '-m', 'patch');
  git(repository, 'checkout', 'feature/abc');
  const resolved = run(dir, repository, 'feature/abc');
  assert.equal(resolved.result.status, 0, resolved.result.stderr);
  assert.match(resolved.output, /\nversion=0\.23\.2-feature-abc\.7\.1\n/);
}));

test('counts no prerelease and no tag of another scheme', () => fixtureRepository((dir, repository) => {
  for (const tag of ['v0.9.0', 'v0.10.0', 'v9.0.0-rc.1', 'v9.0.0+build', 'sdk/v9.0.0', '@scope/package@9.0.0', '9.0.0', 'v9.0']) {
    git(repository, 'tag', tag);
  }
  assert.match(run(dir, repository, 'feature/abc').output, /\nversion=0\.10\.1-feature-abc\.7\.1\n/);
}));

test('refuses to number a build from a shallow clone, which lacks tags', () => fixtureRepository((dir, repository) => {
  git(repository, 'tag', 'v0.5.0');
  git(repository, 'commit', '--allow-empty', '-m', 'next');
  const shallow = join(dir, 'shallow');
  execFileSync('git', ['clone', '--depth', '1', `file://${repository}`, shallow], { stdio: 'ignore' });
  const computed = run(dir, shallow, 'feature/abc');
  assert.notEqual(computed.result.status, 0);
  assert.match(computed.result.stdout, /fetch-depth: 0/);
  assert.doesNotMatch(computed.output, /enabled=true/);

  // A caller that names its own version needs no history.
  const named = run(dir, shallow, 'feature/abc', 'active', 'false');
  assert.equal(named.result.status, 0, named.result.stderr);
  assert.match(named.output, /enabled=true\nchannel=feature-abc\nversion=\n$/);
}));
