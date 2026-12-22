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
// stores the submission with `stored` applied over what was sent.
async function runAction(
  inputs: Record<string, string>,
  { files = {}, stored = {} }: { files?: Record<string, string | Buffer>; stored?: Body } = {}
): Promise<{ code: number; log: string; requests: Body[] }> {
  const dir = mkdtempSync(join(tmpdir(), 'publish-action-'));
  const requests: Body[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Body;
    requests.push(body);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: { id: 'submission-1', ...body, ...stored } }));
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
  const { requests, log } = await runAction({ changelog: '- one\n\n    $(two)\n- `three`' });
  assert.deepEqual(requests[0], { ...base, changelog: '- one\n\n    $(two)\n- `three`' });
  assert.doesNotMatch(log, /::warning/);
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
  const { requests } = await runAction({ 'max-ide-version': '0.13.0' });
  assert.deepEqual(requests[0], { ...base, max_ide_version: '0.13.0' });
});

test('sends no new keys and warns when notes are unset', async () => {
  const { requests, log } = await runAction({});
  assert.deepEqual(requests[0], base);
  assert.match(log, /::warning::This release has no notes/);
});

for (const [name, inputs, files, message] of [
  ['both inputs', { changelog: 'text', 'changelog-file': 'NOTES.md' }, { 'NOTES.md': 'file' }, /not both/],
  ['a missing file', { 'changelog-file': 'NOTES.md' }, {}, /cannot read changelog-file.*ENOENT/],
  ['a directory', { 'changelog-file': '.' }, {}, /cannot read changelog-file.*EISDIR/],
  ['a blank file', { 'changelog-file': 'NOTES.md' }, { 'NOTES.md': ' \r\n\t\n' }, /changelog-file is blank/],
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
      const { code, log, requests } = await runAction({ [input]: value }, { stored: { [field]: persisted } });
      assert.equal(code, 1);
      assert.match(log, new RegExp(`did not persist the requested ${input}; publishing stopped before artifact upload`));
      assert.equal(requests.length, 1);
      assert.doesNotMatch(log, /private notes|secret-api-key/);
    });
  }
}
