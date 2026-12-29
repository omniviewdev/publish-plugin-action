import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

type Body = Record<string, unknown>;

// Runs the compiled action as the runner would, against a marketplace that
// stores the submission with `stored` applied over what was sent, or answers
// every request with `refusal`.
async function runAction(
  inputs: Record<string, string>,
  { files = {}, stored = {}, refusal, respond }: {
    files?: Record<string, string | Buffer>;
    stored?: Body;
    refusal?: Body;
    respond?: (path: string, origin: string) => Body;
  } = {}
): Promise<{ code: number; log: string; requests: Body[] }> {
  const dir = mkdtempSync(join(tmpdir(), 'publish-action-'));
  const requests: Body[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    if (respond) {
      res.writeHead(200, { 'Content-Type': 'application/json', ETag: '"part"' });
      res.end(JSON.stringify(respond(req.url!, `http://${req.headers.host}`)));
      return;
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Body;
    requests.push(body);
    res.writeHead(refusal ? 400 : 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(refusal ?? { data: { id: 'submission-1', ...body, ...stored } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
    writeFileSync(join(dir, 'output'), '');
    const all: Record<string, string> = {
      'api-key': 'secret-api-key',
      'api-url': `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      'publisher-slug': 'publisher',
      'plugin-id': 'plugin',
      version: 'v1.2.3',
      // No artifacts exist, so a run stops right after creating the submission.
      'artifact-path': dir,
      architectures: 'linux_amd64',
      ...inputs,
    };
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      NODE_PATH: resolve('node_modules'),
      GITHUB_OUTPUT: join(dir, 'output'),
    };
    for (const [name, value] of Object.entries(all)) env[`INPUT_${name.toUpperCase()}`] = value;
    const child = spawn(process.execPath, [join(__dirname, 'index.js')], { cwd: dir, env });
    let log = '';
    child.stdout.on('data', (chunk) => (log += chunk));
    child.stderr.on('data', (chunk) => (log += chunk));
    const [code] = await once(child, 'close');
    return { code, log, requests };
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const base = { plugin_id: 'plugin', version: '1.2.3' };
const notes = '\ufeff# Notes\r\n\r\n- `rm -rf` and $(whoami) ${HOME}\r\n- "double" \'single\' \\n\r\n- caf\u00e9 \u2014 \u65e5\u672c \ud83d\ude80\r\n\r\n';

test('sends changelog input with inner content intact', async () => {
  const { requests } = await runAction({ changelog: '- one\n\n    $(two)\n- `three`' });
  assert.deepEqual(requests[0], { ...base, changelog: '- one\n\n    $(two)\n- `three`' });
});

test('sends changelog-file byte for byte', async () => {
  const { requests, log } = await runAction({ 'changelog-file': 'NOTES.md' }, { files: { 'NOTES.md': notes } });
  assert.deepEqual(requests[0], { ...base, changelog: notes });
  assert.doesNotMatch(log, /whoami/);
});

test('sends the release channel', async () => {
  const { requests } = await runAction({ channel: 'feature-abc', version: '1.2.3-feature-abc.7.1' });
  assert.deepEqual(requests[0], { ...base, version: '1.2.3-feature-abc.7.1', channel: 'feature-abc' });
});

test('sends inclusive maximum version', async () => {
  const { requests } = await runAction({ changelog: 'Fix', 'max-ide-version': '0.13.0' });
  assert.deepEqual(requests[0], { ...base, changelog: 'Fix', max_ide_version: '0.13.0' });
});

test('publishes a prerelease without notes and sends no new keys', async () => {
  const { requests } = await runAction({ version: '1.2.3-rc.1' });
  assert.deepEqual(requests[0], { ...base, version: '1.2.3-rc.1' });
});

// Workflow commands escape newlines.
const unescape = (log: string) => log.replace(/%0A/g, '\n').replace(/%0D/g, '\r').replace(/%25/g, '%');
const example = '- Fix pod log streaming after a reconnect\n- Add a namespace filter to the events view';

for (const [name, inputs, files, problem, repair] of [
  ['nothing is passed', {}, {}, 'no release notes were passed',
    'in release-notes/v1.2.3.md, commit the file'],
  ['the version has no v', { version: '1.2.3' }, {}, 'no release notes were passed',
    'in release-notes/1.2.3.md, commit the file'],
  ['the input has only headings', { changelog: '## Fixed' }, {}, 'the changelog input has only headings',
    'in place of changelog. Build the path from the same expression as `version`'],
  ['the file has only headings', { 'changelog-file': 'NOTES.md' }, { 'NOTES.md': '# 1.2.3\n' },
    'changelog-file NOTES.md has only headings', 'Add lines like these to NOTES.md'],
  ['the file has only comments', { 'changelog-file': 'NOTES.md' }, { 'NOTES.md': '<!-- todo -->\n' },
    'changelog-file NOTES.md has only HTML comments', 'Add lines like these to NOTES.md'],
  ['the file is blank', { 'changelog-file': 'NOTES.md' }, { 'NOTES.md': ' \r\n\t\n' },
    'changelog-file NOTES.md is empty', 'Add lines like these to NOTES.md'],
] as const) {
  test(`stops a stable release before creating a submission when ${name}`, async () => {
    const { code, log, requests } = await runAction(inputs, { files });
    const message = unescape(log);
    assert.equal(code, 1);
    assert.deepEqual(requests, []);
    assert.ok(message.includes(`::error::Release notes required: plugin@1.2.3 was not published because ${problem}`), message);
    assert.ok(message.includes(example), message);
    assert.ok(message.includes(repair), message);
    assert.ok(message.includes('commit them before you tag'), message);
    if (!('changelog-file' in inputs)) {
      assert.ok(message.includes('changelog-file: release-notes/${{ github.ref_name }}.md'), message);
    }
  });
}

test('rejects a blank file for a prerelease', async () => {
  const { code, log, requests } = await runAction(
    { version: '1.2.3-rc.1', 'changelog-file': 'NOTES.md' }, { files: { 'NOTES.md': '\n' } });
  assert.equal(code, 1);
  assert.match(log, /changelog-file is blank: NOTES\.md/);
  assert.deepEqual(requests, []);
});

for (const [name, refusal, shown] of [
  ['an active submission',
    { success: false, message: 'an active submission already exists for plugin@1.2.3: draft abc. Finish it\nor withdraw it' },
    'API error 400: an active submission already exists for plugin@1.2.3: draft abc. Finish it\nor withdraw it'],
  ['a code and hint', { message: 'Release notes required', code: 'release_notes_required', hint: 'Send changelog.' },
    'API error 400: Release notes required [release_notes_required]\nSend changelog.'],
  ['a hint the message repeats', { message: 'Refused.\nSend changelog.', code: 'release_notes_required', hint: 'Send changelog.' },
    'API error 400: Refused.\nSend changelog. [release_notes_required]\n'],
] as const) {
  test(`shows the whole server answer for ${name}`, async () => {
    const { code, log } = await runAction({ changelog: 'Fix' }, { refusal });
    assert.equal(code, 1);
    const message = unescape(log);
    assert.ok(message.includes(`::error::${shown}`), log);
    if ('hint' in refusal) assert.equal(message.split(refusal.hint).length, 2, log);
  });
}

test('sends the changelog alone where the release has no data', async () => {
  const { requests } = await runAction(
    { changelog: 'Fix', 'release-file': 'release.json' }, { files: { 'release.json': '\n' } });
  assert.equal(requests[0].changelog, 'Fix');
  assert.equal('release_document' in requests[0], false);
});

test('sends the release as data, also for a candidate of it', async () => {
  const data = '{"schema":"omniview.release/v1","version":"1.2.3","changes":[]}';
  for (const version of ['v1.2.3', '1.2.3-rc.1']) {
    const { requests } = await runAction(
      { version, changelog: 'Fix', 'release-file': 'release.json' }, { files: { 'release.json': `${data}\n` } });
    assert.equal(requests[0].release_document, data);
  }
});

for (const [name, inputs, files, message] of [
  ['a release of another version', { changelog: 'Fix', 'release-file': 'r.json' }, { 'r.json': '{"version":"1.2.2"}' }, /r\.json is of version 1\.2\.2, not 1\.2\.3/],
  ['a release that is null', { changelog: 'Fix', 'release-file': 'r.json' }, { 'r.json': 'null' }, /is of version undefined/],
  ['a release that is no JSON', { changelog: 'Fix', 'release-file': 'r.json' }, { 'r.json': '# Notes' }, /release-file is not JSON: r\.json/],
  ['a missing release', { changelog: 'Fix', 'release-file': 'r.json' }, {}, /cannot read release-file.*ENOENT/],
  ['both inputs', { changelog: 'text', 'changelog-file': 'NOTES.md' }, { 'NOTES.md': 'file' }, /not both/],
  ['a missing file', { 'changelog-file': 'NOTES.md' }, {}, /cannot read changelog-file.*ENOENT/],
  ['a directory', { 'changelog-file': '.' }, {}, /cannot read changelog-file.*EISDIR/],
  ['a non-UTF-8 file', { 'changelog-file': 'NOTES.md' }, { 'NOTES.md': Buffer.from([0x61, 0xff]) }, /cannot read changelog-file/],
] as const) {
  test(`rejects ${name} before creating a submission`, async () => {
    const { code, log, requests } = await runAction(inputs, { files });
    assert.equal(code, 1);
    assert.match(log, message);
    assert.deepEqual(requests, []);
  });
}

for (const [input, field, value] of [
  ['changelog', 'changelog', 'private notes'],
  ['min-ide-version', 'min_ide_version', '0.11.0'],
  ['max-ide-version', 'max_ide_version', '0.13.0'],
] as const) {
  for (const persisted of [undefined, '', 'changed']) {
    test(`stops when the server does not persist ${input}: ${String(persisted)}`, async () => {
      const { code, log, requests } = await runAction(
        { changelog: 'private notes', [input]: value }, { stored: { [field]: persisted } });
      assert.equal(code, 1);
      assert.match(log, new RegExp(`did not persist the requested ${input}; publishing stopped before artifact upload`));
      assert.equal(requests.length, 1);
      assert.doesNotMatch(log, /private notes|secret-api-key/);
    });
  }
}

test('keeps server text from starting a workflow command', async () => {
  const { log } = await runAction(
    { changelog: 'Fix', 'wait-for-approval': 'true', 'poll-timeout': '1' },
    {
      files: { 'plugin-linux_amd64.tar.gz': 'artifact' },
      respond: (path, origin) => {
        if (path.endsWith('/multipart/init')) return { upload_id: 'upload', part_urls: [`${origin}/part`] };
        if (path.endsWith('/submissions')) return { id: 'one\n::warning::id', changelog: 'Fix' };
        return { status: path.endsWith('/submit') ? 'two\r::warning::submit' : 'three\r\n::warning::poll' };
      },
    }
  );
  assert.match(log, /Submission created: one ::warning::id/);
  assert.match(log, /Submission status: two ::warning::submit/);
  assert.match(log, /Status: three ::warning::poll/);
  assert.doesNotMatch(log, /(^|[\r\n])\s*::warning/);
});
