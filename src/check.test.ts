import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { test, TestContext } from 'node:test';

const script = (name: string) => resolve(process.cwd(), 'check', name);

function folder(t: TestContext, files: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'check-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

function program(path: string, body: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(path, 0o755);
}

type Finding = { stage: string; rule: string; severity: string; message: string; file?: string; line?: number; hint?: string };
const report = (findings: Finding[], stages: object[] = []) => JSON.stringify({
  format: 'omniview.check-report/v1', subject: { id: 'notes', version: '0.1.0' },
  verdict: findings.some((f) => f.severity === 'error') ? 'fail' : 'pass', stages, findings,
});

// Runs check.js with an ov that says `stdout` and ends with `status`.
function check(t: TestContext, stdout: string, status: number, env: Record<string, string> = {}, stderr = '',
  help = '--publish') {
  const dir = folder(t, { out: stdout, err: stderr });
  program(join(dir, 'ov'), `case "$*" in *--help*) echo '${help}'; exit 0;; esac
env > '${dir}/env'; printf '%s\\n' "$@" > '${dir}/args'; cat '${dir}/out'; cat '${dir}/err' >&2; exit ${status}`);
  writeFileSync(join(dir, 'output'), '');
  writeFileSync(join(dir, 'summary'), '');
  const run = spawnSync(process.execPath, [script('check.js')], { encoding: 'utf8', env: {
    PATH: process.env.PATH, OV: join(dir, 'ov'), PLUGIN_PATH: '.', GITHUB_WORKSPACE: process.cwd(),
    GITHUB_OUTPUT: join(dir, 'output'), GITHUB_STEP_SUMMARY: join(dir, 'summary'), ...env,
  } });
  return {
    status: run.status, stdout: run.stdout,
    lines: commands(run.stdout),
    args: () => readFileSync(join(dir, 'args'), 'utf8').trim().split('\n'),
    env: () => readFileSync(join(dir, 'env'), 'utf8'),
    output: readFileSync(join(dir, 'output'), 'utf8'), summary: readFileSync(join(dir, 'summary'), 'utf8'),
  };
}

// The lines that the runner takes as commands: those that start with `::` or hold `##[`, outside a stop-commands block.
function commands(stdout: string) {
  const found: string[] = [];
  let resume = '';
  for (const line of stdout.split(/\r\n|\r|\n/)) {
    if (resume) {
      if (line === resume) resume = '';
      continue;
    }
    const stop = /^::stop-commands::(.+)$/.exec(line);
    if (stop) resume = `::${stop[1]}::`;
    else if (line.trimStart().startsWith('::') || line.includes('##[')) found.push(line);
  }
  assert.equal(resume, '', 'the commands are resumed');
  return found;
}

const unescape = (text: string) => text.replace(/%0D/g, '\r').replace(/%0A/g, '\n').replace(/%3A/g, ':')
  .replace(/%2C/g, ',').replace(/%25/g, '%');

test('a hostile text stays one annotation and reads as it was written', (t) => {
  const message = 'first\r\n::set-output name=id::x\n%0A::error::no ##[add-mask]y 100%';
  const run = check(t, report([{ stage: 'go', rule: 'go.test', severity: 'error', file: 'pkg/a:b,c.go', line: 7,
    message, hint: 'Run go test.' }]), 1, {}, '::add-mask::from stderr\n');
  assert.equal(run.status, 1);
  assert.equal(run.lines.length, 1);
  const match = /^::error file=([^,]*),line=7,title=go\.test::(.*)$/.exec(run.lines[0]);
  assert.ok(match, run.lines[0]);
  assert.equal(unescape(match[1]), 'pkg/a:b,c.go');
  assert.equal(unescape(match[2]), `${message} Fix: Run go test.`);
  assert.match(run.stdout, /from stderr/);
});

test('a finding stands at its file in the repository', (t) => {
  const run = check(t, report([
    { stage: 'ui', rule: 'ui.type', severity: 'error', file: 'ui/src/page.tsx', line: 8, message: 'no' },
    { stage: 'publish', rule: 'publish.licence', severity: 'warning', message: 'none' },
  ]), 1, { PLUGIN_PATH: './plugins/notes/' });
  assert.deepEqual(run.lines, [
    '::error file=plugins/notes/ui/src/page.tsx,line=8,title=ui.type::no',
    '::warning title=publish.licence::none',
  ]);
  assert.deepEqual(run.args(), ['plugin', 'check', '--format', 'json', '--', './plugins/notes/']);
});

test('warnings do not fail, and the id of the plugin is an output', (t) => {
  const run = check(t, report([{ stage: 'ui', rule: 'ui.no-admission', severity: 'warning', message: 'w' }]), 0,
    { PUBLISH: 'true' });
  assert.equal(run.status, 0);
  assert.match(run.stdout, /^pass \(findings: 1, errors: 0\)$/m);
  assert.equal(run.output, 'id=notes\n');
  assert.deepEqual(run.args(), ['plugin', 'check', '--format', 'json', '--publish', '--', '.']);
});

test('--source-maps is passed to an ov that has it', (t) => {
  for (const [help, has] of [['--publish --source-maps', true], ['--publish', false]] as const) {
    const run = check(t, report([]), 0, { SOURCE_MAPS: 'true' }, '', help);
    assert.equal(run.args().includes('--source-maps'), has);
  }
});

// The check runs the plugin's tests, in a job that may hold the right to publish.
test('the plugin\'s programs are not handed what asks GitHub for a token', (t) => {
  const run = check(t, report([]), 0,
    { ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'secret', ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token', KEEP: 'kept' });
  assert.equal(run.status, 0);
  assert.doesNotMatch(run.env(), /ACTIONS_ID_TOKEN_REQUEST/);
  assert.match(run.env(), /^KEEP=kept$/m);
});

test('what is no clean report never passes', (t) => {
  const cases: [string, number, number, RegExp][] = [
    [report([{ stage: 'go', rule: 'go.vet', severity: 'error', message: 'v' }]), 0, 1, /title=go\.vet/],
    ['', 0, 1, /no report/],
    ['panic: boom\n::set-output name=id::x', 2, 2, /no report/],
    ['{"error":{"code":"check_failed","message":"no plugin.yaml"}}', 5, 5, /no plugin\.yaml/],
    ['{"format":"omniview.check-report/v2","findings":[]}', 0, 1, /no report/],
    [report([], [{ stage: 'go', state: 'not-run', reason: 'go is not installed' }]), 5, 5, /go: go is not installed/],
  ];
  for (const [stdout, status, want, says] of cases) {
    const run = check(t, stdout, status);
    assert.equal(run.status, want, stdout);
    assert.equal(run.lines.length, 1, run.stdout);
    assert.match(run.lines[0], says);
    assert.equal(run.lines[0].startsWith('::error'), true);
  }
});

test('the summary holds every finding in a block that no text closes', (t) => {
  const findings = Array.from({ length: 12 }, (_, i) => ({ stage: 'go', rule: 'go.test', severity: 'error',
    message: i ? `m${i}` : '```\n<img src=x>' }));
  const run = check(t, report(findings), 1);
  const fence = /^(`{4,})$/m.exec(run.summary)?.[1];
  assert.ok(fence, run.summary);
  assert.equal(run.summary.split(`\n${fence}\n`).length, 3);
  assert.match(run.summary, /go\.test: m11/);
});

// Runs plan.sh in a plugin with `files`, and gives its outputs.
function plan(t: TestContext, files: Record<string, string>, env: Record<string, string> = {}) {
  const dir = folder(t, { ...files, output: '' });
  const run = spawnSync('bash', [script('plan.sh')], { cwd: dir, encoding: 'utf8', env: {
    PATH: process.env.PATH, PLUGIN_PATH: '.', NODE_VERSION: '', PNPM_VERSION: '', GITHUB_OUTPUT: join(dir, 'output'),
    ...env,
  } });
  assert.equal(run.status, 0, run.stderr);
  return Object.fromEntries(readFileSync(join(dir, 'output'), 'utf8').trim().split('\n')
    .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
}

test('the tools are those that the files of the plugin name', (t) => {
  const pkg = JSON.stringify({ packageManager: 'pnpm@12.14.0', engines: { node: '>=22' } });
  assert.deepEqual(plan(t, { 'go.mod': 'module x\n', 'ui/package.json': pkg, 'ui/pnpm-lock.yaml': '' }), {
    'go-file': './go.mod', 'go-version': '', ui: 'true', 'pnpm-file': './ui/package.json', 'pnpm-version': '',
    'node-file': './ui/package.json', 'node-version': '', lock: './ui/pnpm-lock.yaml',
  });
  assert.deepEqual(plan(t, { 'ui/package.json': '{}' }), {
    'go-file': '', 'go-version': 'stable', ui: 'true', 'pnpm-file': 'package.json', 'pnpm-version': '10',
    'node-file': '', 'node-version': '24', lock: '',
  });
  const asked = plan(t, { 'ui/package.json': pkg, '.nvmrc': '22\n' }, { NODE_VERSION: '26', PNPM_VERSION: '9' });
  assert.equal(asked['node-version'], '26');
  assert.equal(asked['node-file'], '');
  assert.equal(asked['pnpm-version'], '9');
  assert.equal(asked['pnpm-file'], 'package.json');
  assert.equal(plan(t, { 'ui/package.json': pkg, '.nvmrc': '22\n' })['node-file'], './.nvmrc');
});

// Runs ov.sh with a go and a git that only write down what they are asked.
function ov(t: TestContext, files: Record<string, string>, pinnedHelp: string, sourceMaps = 'false') {
  const dir = folder(t, { ...files, output: '', calls: '' });
  program(join(dir, 'bin/go'), `echo "go $*" >> '${dir}/calls'
case "$1" in
env) exit 0 ;;
list) case "$*" in *Dir*) echo '${dir}/module' ;; *) echo v9.9.9 ;; esac ;;
mod) echo "goenv=$GOENV sumdb=$GOSUMDB private=$GOPRIVATE nosumdb=$GONOSUMDB" >> '${dir}/calls' ;;
build) while [ "$1" != -o ]; do shift; done
  if grep -q 'go build -C ./tools/ov' <(tail -n 1 '${dir}/calls'); then help='${pinnedHelp}'; else help='--publish'; fi
  mkdir -p "$(dirname "$2")"; printf '#!/usr/bin/env bash\\necho "%s"\\n' "$help" > "$2"; chmod +x "$2" ;;
esac`);
  const run = spawnSync('bash', [script('ov.sh')], { cwd: dir, encoding: 'utf8', env: {
    PATH: `${join(dir, 'bin')}${delimiter}${process.env.PATH}`, PLUGIN_PATH: '.', RUNNER_TEMP: join(dir, 'temp'),
    GITHUB_OUTPUT: join(dir, 'output'), SOURCE_MAPS: sourceMaps,
    // A runner's own settings must not keep the release from being checked.
    GOSUMDB: 'off', GOPRIVATE: 'github.com/omniviewdev/*', GONOSUMDB: 'github.com',
  } });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(readFileSync(join(dir, 'output'), 'utf8'), `ov=${join(dir, 'temp')}/ov/ov\n`);
  return { stdout: run.stdout, calls: readFileSync(join(dir, 'calls'), 'utf8') };
}

// The release is taken as a module, which the checksum database vouches for, and not as a clone of a tag.
const newest = /go mod download github\.com\/omniviewdev\/plugin-sdk@v9\.9\.9\ngoenv=off sumdb=sum\.golang\.org private= nosumdb=\n(.*\n)*go build -C .*\/module -o /;

test('ov is the one that tools/ov pins, else the newest release', (t) => {
  const pinned = ov(t, { 'tools/ov/go.mod': 'module x\n' }, '--publish');
  assert.match(pinned.calls, /go build -C \.\/tools\/ov .*github\.com\/omniviewdev\/plugin-sdk\/cmd\/ov/);
  assert.doesNotMatch(pinned.calls, /go mod download/);

  const none = ov(t, {}, '');
  assert.match(none.calls, newest);
  assert.doesNotMatch(none.stdout, /::warning/);

  const old = ov(t, { 'tools/ov/go.mod': 'module x\n' }, 'Use: ov plugin [command]');
  assert.match(old.calls, newest);
  assert.match(old.stdout, /^::warning file=tools\/ov\/go\.mod::/m);
});

test('a pinned ov that cannot check a build with source maps is not used for one', (t) => {
  const without = ov(t, { 'tools/ov/go.mod': 'module x\n' }, '--publish', 'true');
  assert.match(without.calls, newest);
  assert.match(without.stdout, /^::warning file=tools\/ov\/go\.mod::/m);

  const has = ov(t, { 'tools/ov/go.mod': 'module x\n' }, '--publish --source-maps', 'true');
  assert.doesNotMatch(has.calls, /go mod download/);
});

// The script of a step of the publish workflow, run as the runner runs one.
function step(t: TestContext, name: string, env: Record<string, string>, files: Record<string, string> = {}) {
  const lines = readFileSync(resolve(process.cwd(), '.github/workflows/build-and-publish.yml'), 'utf8').split('\n');
  const named = lines.findIndex((line) => line.trim() === `- name: ${name}`);
  assert.ok(named >= 0, name);
  const body: string[] = [];
  for (let i = lines.findIndex((line, at) => at > named && line.trim() === 'run: |') + 1;
    lines[i] === '' || lines[i]?.startsWith('          '); i++) body.push(lines[i].slice(10));
  const dir = folder(t, { ...files, output: '' });
  const run = spawnSync('bash', ['-e', '-c', body.join('\n')], { cwd: dir, encoding: 'utf8', env: {
    PATH: process.env.PATH, GITHUB_OUTPUT: join(dir, 'output'), RUNNER_TEMP: join(dir, 'temp'), ...env,
  } });
  return { dir, status: run.status, stdout: run.stdout, output: readFileSync(join(dir, 'output'), 'utf8') };
}

test('a version that is no semantic version is refused before anything is built', (t) => {
  for (const [given, clean] of [['v1.2.3', '1.2.3'], ['0.1.0-rc.1+build.05', '0.1.0-rc.1+build.05'],
    ['10.0.0-alpha-1.0', '10.0.0-alpha-1.0']]) {
    assert.equal(step(t, 'Strip version prefix', { VERSION: given }).output, `clean=${clean}\n`);
  }
  for (const given of ['not-a-version', '1.2', 'v01.2.3', '1.2.3-01', '1.2.3-', 'vv1.2.3', '1.2.3\nclean=9.9.9', '']) {
    const run = step(t, 'Strip version prefix', { VERSION: given });
    assert.notEqual(run.status, 0, given);
    assert.equal(run.output, '', given);
  }
});

// Runs the pack step with an ov that writes the archives named.
function pack(t: TestContext, id: string, written: string[]) {
  const ov = folder(t);
  program(join(ov, 'ov'), `env > '${ov}/env'; while [ "$1" != --out ]; do shift; done
mkdir -p "$2"; for name in ${written.join(' ')}; do echo "$name" > "$2/$name"; done`);
  const run = step(t, 'Package artifacts', {
    OV: join(ov, 'ov'), FOUND_ID: id, PLUGIN_ID: id, PLUGIN_PATH: '.', VERSION: '1.0.0', SOURCE_MAPS: 'false',
    ARCHITECTURES: 'linux_amd64, darwin_arm64', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'secret',
  });
  assert.equal(run.status, 0, run.stdout);
  assert.doesNotMatch(readFileSync(join(ov, 'env'), 'utf8'), /ACTIONS_ID_TOKEN_REQUEST/);
  return (arch: string) => readFileSync(join(run.dir, 'artifacts', `${id}-${arch}.tar.gz`), 'utf8').trim();
}

test('the artifacts are named for each platform that is published', (t) => {
  // A backend: one archive for each binary, and one for the system that packs, which is not published.
  const backend = pack(t, 'notes', ['notes-linux_amd64.tar.gz', 'notes-darwin_arm64.tar.gz', 'notes-linux_arm64.tar.gz']);
  assert.equal(backend('darwin_arm64'), 'notes-darwin_arm64.tar.gz');
  // No backend: ov writes one archive, without a platform in its name.
  const dataOnly = pack(t, 'data-only', ['data-only.tar.gz']);
  assert.equal(dataOnly('linux_amd64'), 'data-only.tar.gz');
  assert.equal(dataOnly('darwin_arm64'), 'data-only.tar.gz');
});
