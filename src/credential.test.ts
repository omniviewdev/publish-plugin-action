import assert from 'node:assert/strict';
import { ChildProcess, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, IncomingHttpHeaders } from 'node:http';
import { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, TestContext } from 'node:test';
import { MarketplaceAPI } from './api';
import { runCredential } from './credential';
import { uploadArtifacts } from './upload';

const requestToken = 'request-token-secret';
const archs = ['linux_amd64', 'darwin_arm64'];
const content = (arch: string) => `artifact for ${arch}`;

type Request = { method: string; path: string; headers: IncomingHttpHeaders; body: Record<string, unknown> | undefined };
// status 0 never answers.
type Answer = { status: number; body?: unknown; headers?: Record<string, string>; delayMs?: number };

// A marketplace and GitHub's ID token service in one. The nth ID token is
// `jwt-secret-n` and the nth exchanged token `omni_st_secretn`. `answer`
// overrides what a request would get.
async function marketplace(t: TestContext, answer: (request: Request, seen: Request[]) => Answer | undefined = () => undefined) {
  const requests: Request[] = [];
  let ids = 0;
  let tokens = 0;
  const server = createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    const origin = `http://${req.headers.host}`;
    const path = req.url!;
    const reply = (a: Answer) => {
      if (!a.status) return;
      setTimeout(() => {
        res.writeHead(a.status, { 'Content-Type': 'application/json', ...a.headers });
        res.end(a.body === undefined ? '' : JSON.stringify(a.body));
      }, a.delayMs ?? 0);
    };
    if (path.startsWith('/idtoken')) {
      assert.equal(req.headers.authorization, `Bearer ${requestToken}`);
      assert.equal(new URL(path, origin).searchParams.get('audience'), 'https://mkt.omniview.dev');
      return reply({ status: 200, body: { value: `jwt-secret-${++ids}` } });
    }
    if (path.startsWith('/part')) return reply({ status: 200, headers: { etag: '"part"' } });
    const request = { method: req.method!, path, headers: req.headers, body: text ? JSON.parse(text) : undefined };
    const custom = answer(request, requests);
    requests.push(request);
    if (custom) return reply(custom);
    if (path === '/v1/trust/token') {
      if (req.method === 'DELETE') return reply({ status: 204 });
      return reply({ status: 201, body: { success: true, data: {
        token: `omni_st_secret${++tokens}`, expires_at: new Date(Date.now() + 900_000).toISOString(),
      } } });
    }
    if (path.endsWith('/multipart/init')) return reply({ status: 200, body: { upload_id: 'u', part_urls: [`${origin}/part`] } });
    return reply({ status: 200, body: { data: { id: 'sub-1', status: 'pending_review' } } });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { origin, requests, idTokens: () => ids };
}

function oidcEnv(t: TestContext, origin: string) {
  const env = { ...process.env };
  process.env.ACTIONS_ID_TOKEN_REQUEST_URL = `${origin}/idtoken?api-version=2`;
  process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = requestToken;
  t.after(() => { process.env = env; });
}

function artifacts(t: TestContext, names = archs): string {
  const dir = mkdtempSync(join(tmpdir(), 'trust-action-'));
  for (const arch of names) writeFileSync(join(dir, `plugin-${arch}.tar.gz`), content(arch));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function runAction(t: TestContext, origin: string, { key, oidc = true, files, started }: {
  started?: (child: ChildProcess) => void;
  key?: string;
  oidc?: boolean;
  files?: string[];
} = {}) {
  const dir = artifacts(t, files);
  writeFileSync(join(dir, 'output'), '');
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, NODE_PATH: resolve('node_modules'), GITHUB_OUTPUT: join(dir, 'output') };
  const inputs: Record<string, string> = {
    'api-url': origin, 'publisher-slug': 'publisher', 'plugin-id': 'plugin', version: '1.2.3-rc.1',
    'artifact-path': dir, architectures: archs.join(','), ...(key ? { 'api-key': key } : {}),
  };
  for (const [name, value] of Object.entries(inputs)) env[`INPUT_${name.toUpperCase()}`] = value;
  if (oidc) {
    env.ACTIONS_ID_TOKEN_REQUEST_URL = `${origin}/idtoken?api-version=2`;
    env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = requestToken;
  }
  const child = spawn(process.execPath, [join(__dirname, 'index.js')], { cwd: dir, env });
  let log = '';
  child.stdout.on('data', (chunk) => (log += chunk));
  child.stderr.on('data', (chunk) => (log += chunk));
  started?.(child);
  const [code] = await once(child, 'close');
  return { code: code as number, log };
}

// The only line that may hold a secret is the one that masks it.
function assertMasked(log: string, secrets: string[]) {
  const lines = log.split(/\r?\n/);
  for (const secret of secrets) {
    const holding = lines.filter((line) => new RegExp(`${secret}(?![0-9A-Za-z])`).test(line));
    assert.ok(holding.includes(`::add-mask::${secret}`), `${secret} is not masked:\n${log}`);
    assert.deepEqual(holding.filter((line) => line !== `::add-mask::${secret}`), [], log);
  }
  assert.ok(!log.includes(requestToken), log);
}

const exchanges = (requests: Request[]) => requests.filter((r) => r.method === 'POST' && r.path === '/v1/trust/token');
const revoked = (requests: Request[]) => requests.filter((r) => r.method === 'DELETE').map((r) => r.headers['x-api-key']);
const digests = Object.fromEntries(archs.map((a) => [a, createHash('sha256').update(content(a)).digest('hex')]));

test('publishes with OIDC only, sends the digests, masks and revokes', async (t) => {
  const { origin, requests } = await marketplace(t);
  const { code, log } = await runAction(t, origin);
  assert.equal(code, 0, log);
  assert.deepEqual(exchanges(requests).map((r) => r.body), [{ token: 'jwt-secret-1', publisher: 'publisher', plugin: 'plugin' }]);
  assert.equal(exchanges(requests)[0].headers['x-api-key'], undefined);
  for (const r of requests.filter((r) => r.path !== '/v1/trust/token')) assert.equal(r.headers['x-api-key'], 'omni_st_secret1', r.path);
  assert.deepEqual(requests.find((r) => r.path.endsWith('/submit'))!.body, { artifacts: digests });
  assert.deepEqual(revoked(requests), ['omni_st_secret1']);
  assert.equal(requests.at(-1)!.method, 'DELETE');
  assertMasked(log, ['jwt-secret-1', 'omni_st_secret1']);
  // Nothing is printed between asking for the tokens and masking them.
  assert.ok(log.indexOf('::add-mask::omni_st_secret1') < log.indexOf('Publishing with a run token'), log);
});

test('publishes with a key only, without an exchange', async (t) => {
  const { origin, requests } = await marketplace(t);
  const { code, log } = await runAction(t, origin, { key: 'omni_pk_k', oidc: false });
  assert.equal(code, 0, log);
  assert.ok(requests.every((r) => r.headers['x-api-key'] === 'omni_pk_k'), requests.map((r) => r.path).join('\n'));
  assert.deepEqual(exchanges(requests), []);
  assert.deepEqual(revoked(requests), []);
  assert.deepEqual(requests.find((r) => r.path.endsWith('/submit'))!.body, { artifacts: digests });
  assert.doesNotMatch(log, /without an API key/);
});

test('uses the key when the job could also exchange, and says so', async (t) => {
  const { origin, requests, idTokens } = await marketplace(t);
  const { code, log } = await runAction(t, origin, { key: 'omni_pk_k' });
  assert.equal(code, 0, log);
  assert.match(log, /This job can publish without an API key\. Remove `api-key`\./);
  assert.equal(idTokens(), 0);
  assert.deepEqual(exchanges(requests), []);
  assert.ok(requests.every((r) => r.headers['x-api-key'] === 'omni_pk_k'));
});

test('fails with neither a key nor id-token', async (t) => {
  const { origin, requests } = await marketplace(t);
  const { code, log } = await runAction(t, origin, { oidc: false });
  assert.equal(code, 1);
  assert.match(log, /::error::Give this job `permissions: id-token: write`, or set `api-key`\./);
  assert.deepEqual(requests, []);
});

test('renews after an expired run token and repeats that request once', async (t) => {
  let refused = false;
  const { origin, requests } = await marketplace(t, (r) => {
    if (refused || !r.path.endsWith('/multipart/init') || r.body!.architecture !== archs[1]) return;
    refused = true;
    return { status: 401, body: { code: 'run_token_expired', message: 'Exchange a new token.' } };
  });
  const { code, log } = await runAction(t, origin);
  assert.equal(code, 0, log);
  const inits = requests.filter((r) => r.path.endsWith('/multipart/init') && r.body!.architecture === archs[1]);
  assert.deepEqual(inits.map((r) => r.headers['x-api-key']), ['omni_st_secret1', 'omni_st_secret2']);
  assert.deepEqual(exchanges(requests).map((r) => r.body!.token), ['jwt-secret-1', 'jwt-secret-2']);
  assert.deepEqual(revoked(requests), ['omni_st_secret1', 'omni_st_secret2']);
  assertMasked(log, ['jwt-secret-1', 'jwt-secret-2', 'omni_st_secret1', 'omni_st_secret2']);
});

test('waits and tries once more after a 401 without a code', async (t) => {
  let refused = false;
  const { origin, requests } = await marketplace(t, (r) => {
    if (refused || !r.path.endsWith('/submissions')) return;
    refused = true;
    return { status: 401, body: { message: 'invalid API key' } };
  });
  const started = Date.now();
  const { code, log } = await runAction(t, origin);
  assert.equal(code, 0, log);
  assert.ok(Date.now() - started >= 5000, 'did not wait');
  assert.equal(requests.filter((r) => r.path.endsWith('/submissions')).length, 2);
  assert.equal(exchanges(requests).length, 2);
});

for (const [name, key, body, tries] of [
  ['a run token that stays refused', undefined, { code: 'run_token_invalid', message: 'no' }, 2],
  ['a 401 with another code', undefined, { code: 'api_key_refused', message: 'no' }, 1],
  ['a refused API key', 'omni_pk_k', { message: 'no' }, 1],
] as const) {
  test(`fails after ${tries} request(s) for ${name}`, async (t) => {
    const { origin, requests } = await marketplace(t, (r) =>
      r.path.endsWith('/submissions') ? { status: 401, body } : undefined);
    const { code, log } = await runAction(t, origin, { key });
    assert.equal(code, 1);
    assert.match(log, /API error 401: no/);
    assert.equal(requests.filter((r) => r.path.endsWith('/submissions')).length, tries);
  });
}

test('does not follow a redirect with a run token', async (t) => {
  const { origin, requests } = await marketplace(t, (r) =>
    r.path.endsWith('/submissions') ? { status: 307, headers: { Location: '/elsewhere' } } : undefined);
  const { code, log } = await runAction(t, origin);
  assert.equal(code, 1, log);
  assert.match(log, /API error 307/);
  assert.ok(!requests.some((r) => r.path === '/elsewhere'), 'the token was forwarded');
});

test('still follows a redirect with an API key', async (t) => {
  const { origin, requests } = await marketplace(t, (r) =>
    r.path.endsWith('/submissions') ? { status: 307, headers: { Location: '/elsewhere' } } : undefined);
  const { code, log } = await runAction(t, origin, { key: 'omni_pk_k', oidc: false });
  assert.equal(code, 0, log);
  assert.ok(requests.some((r) => r.path === '/elsewhere'));
});

const unavailable = { status: 503, headers: { 'Retry-After': '0' }, body: { code: 'trust_issuer_unavailable', message: 'Try again.' } };

for (const status of [503, 429]) {
  test(`exchanges again after ${status}, with a new GitHub token`, async (t) => {
    const { origin, requests } = await marketplace(t, (r, seen) =>
      r.method === 'POST' && r.path === '/v1/trust/token' && !exchanges(seen).length ? { ...unavailable, status } : undefined);
    const { code, log } = await runAction(t, origin);
    assert.equal(code, 0, log);
    assert.deepEqual(exchanges(requests).map((r) => r.body!.token), ['jwt-secret-1', 'jwt-secret-2']);
    assertMasked(log, ['jwt-secret-1', 'jwt-secret-2', 'omni_st_secret1']);
  });
}

for (const [name, answer, tries, shown] of [
  ['three 503 answers', unavailable, 3, /API error 503: Try again\. \[trust_issuer_unavailable\]/],
  ['a refusal', { status: 403, body: { code: 'trust_not_matched', message: 'No trusted workflow matches.', hint: 'Add it under Trust.' } }, 1,
    /API error 403: No trusted workflow matches\. \[trust_not_matched\]%0AAdd it under Trust\./],
  ['an unauthorized answer', { status: 401, body: { code: 'trust_token_invalid', message: 'Not valid.' } }, 1, /API error 401: Not valid\./],
  ['a success without a token', { status: 201, body: { data: {} } }, 1, /returned no usable token/],
  ['a token with a line break', { status: 201, body: { data: { token: 'omni_st_bad\nvalue', expires_at: '2030-01-01T00:00:00Z' } } }, 1,
    /returned no usable token/],
  ['a redirect', { status: 307, headers: { Location: '/elsewhere' } }, 3, /could not be reached/],
] as const) {
  test(`fails the exchange on ${name}`, async (t) => {
    const { origin, requests } = await marketplace(t, (r) => (r.path === '/v1/trust/token' ? answer : undefined));
    const { code, log } = await runAction(t, origin);
    assert.equal(code, 1, log);
    assert.match(log, shown);
    assert.equal(requests.length, tries, requests.map((r) => r.path).join('\n'));
    assert.ok(requests.every((r) => r.path === '/v1/trust/token'));
    assert.doesNotMatch(log.replace(/^::add-mask::.*$/gm, ''), /jwt-secret|omni_st_/);
  });
}

for (const [name, revoke] of [['revoke succeeds', 204], ['revoke fails too', 500]] as const) {
  test(`revokes the token after a failed publish when ${name}`, async (t) => {
    const { origin, requests } = await marketplace(t, (r) => (r.method === 'DELETE' ? { status: revoke } : undefined));
    const { code, log } = await runAction(t, origin, { files: [] });
    assert.equal(code, 1);
    assert.match(log, /::error::ENOENT/);
    assert.deepEqual(revoked(requests), ['omni_st_secret1']);
  });
}

test('renews between two architectures when the token runs low', async (t) => {
  let now = Date.parse('2026-01-01T00:00:00Z');
  t.mock.method(Date, 'now', () => now);
  const { origin, requests } = await marketplace(t, (r, seen) => {
    // The first upload takes long enough to leave less than two minutes.
    if (r.path.endsWith('/multipart/complete') && r.body!.architecture === archs[0]) now += 800_000;
    if (r.method === 'POST' && r.path === '/v1/trust/token') {
      const n = exchanges(seen).length + 1;
      return { status: 201, body: { data: { token: `omni_st_secret${n}`, expires_at: new Date(now + 900_000).toISOString() } } };
    }
    return undefined;
  });
  oidcEnv(t, origin);

  const credential = runCredential({ apiUrl: `${origin}/`, audience: 'https://mkt.omniview.dev', publisher: 'publisher', plugin: 'plugin' });
  const sent = await uploadArtifacts(artifacts(t), 'plugin', archs, new MarketplaceAPI(origin, credential), 'sub-1');
  await credential.end();
  assert.deepEqual(sent, digests);
  assert.deepEqual(
    requests.filter((r) => r.path.includes('/multipart/')).map((r) => `${r.body!.architecture} ${r.headers['x-api-key']}`),
    // The clock moves as the first completion arrives, after its token was chosen.
    [`${archs[0]} omni_st_secret1`, `${archs[0]} omni_st_secret1`, `${archs[1]} omni_st_secret2`, `${archs[1]} omni_st_secret2`]);
  assert.deepEqual(revoked(requests), ['omni_st_secret1', 'omni_st_secret2']);
});

// A server that is still being replaced does not have the route yet.
for (const [name, missing, body, waits, succeeds] of [
  ['old pods answer four times', 4, undefined, [5000, 10000, 10000, 15000], true],
  ['old pods answer every time', 99, undefined, [5000, 10000, 10000, 15000], false],
  ['the 404 has a code', 99, { code: 'not_found', message: 'no' }, [], false],
] as const) {
  test(`exchange after 404 when ${name}`, async (t) => {
    const { origin, requests } = await marketplace(t, (r, seen) =>
      r.path === '/v1/trust/token' && exchanges(seen).length < missing ? { status: 404, body } : undefined);
    oidcEnv(t, origin);
    const slept: number[] = [];
    const credential = runCredential({ apiUrl: origin, audience: 'https://mkt.omniview.dev', publisher: 'publisher',
      plugin: 'plugin', sleep: async (ms) => { slept.push(ms); } });
    if (succeeds) assert.equal(await credential.header(), 'omni_st_secret1');
    else await assert.rejects(credential.header(), /API error 404/);
    assert.deepEqual(slept, [...waits]);
    assert.equal(exchanges(requests).length, waits.length + 1);
  });
}

// Sends `signal` once `ready` holds, and says how long the process took to end.
async function interrupted(t: TestContext, origin: string, ready: () => boolean, signal: NodeJS.Signals) {
  let sent = 0;
  const result = await runAction(t, origin, {
    started: (child) => {
      const poll = setInterval(() => {
        if (!ready()) return;
        clearInterval(poll);
        sent = Date.now();
        child.kill(signal);
      }, 20);
      child.on('close', () => clearInterval(poll));
    },
  });
  return { ...result, took: Date.now() - sent };
}

for (const [signal, exit] of [['SIGINT', 130], ['SIGTERM', 143]] as const) {
  test(`revokes the run token on ${signal}`, async (t) => {
    const { origin, requests } = await marketplace(t, (r) => (r.path.endsWith('/submissions') ? { status: 0 } : undefined));
    const { code, log, took } = await interrupted(t, origin, () => requests.some((r) => r.path.endsWith('/submissions')), signal);
    assert.equal(code, exit, log);
    assert.deepEqual(revoked(requests), ['omni_st_secret1']);
    assert.ok(took < 2000, `${took} ms`);
  });
}

test('ends soon after a signal when the revoke hangs', async (t) => {
  const { origin, requests } = await marketplace(t, (r) =>
    r.path.endsWith('/submissions') || r.method === 'DELETE' ? { status: 0 } : undefined);
  const { code, took } = await interrupted(t, origin, () => requests.some((r) => r.path.endsWith('/submissions')), 'SIGINT');
  assert.equal(code, 130);
  assert.ok(took < 4000, `${took} ms`);
});

test('revokes a token that arrives after the signal', async (t) => {
  const { origin, requests } = await marketplace(t, (r) =>
    r.method === 'POST' && r.path === '/v1/trust/token'
      ? { status: 201, delayMs: 500, body: { data: { token: 'omni_st_late', expires_at: '2099-01-01T00:00:00Z' } } }
      : undefined);
  const { code, log } = await interrupted(t, origin, () => requests.length === 1, 'SIGINT');
  assert.equal(code, 130, log);
  assert.deepEqual(revoked(requests), ['omni_st_late']);
  assert.ok(!requests.some((r) => r.path.endsWith('/submissions')), 'published after the signal');
});

// A re-run after a cancelled job finds the draft that the earlier attempt made.
const exists = { success: false, code: 'active_submission_exists', message: 'a draft of plugin@1.2.3-rc.1 exists',
  hint: 'Withdraw it.', submission_id: 'draft-1', resumable: true };
const earlierDraft = (draft: object, refusal: object = exists) => (r: Request): Answer | undefined => {
  if (r.method === 'POST' && r.path.endsWith('/submissions')) return { status: 409, body: refusal };
  if (r.method === 'GET' && r.path === '/v1/submissions/draft-1') return { status: 200, body: { data: { id: 'draft-1', ...draft } } };
  return undefined;
};

test('continues a resumable draft: uploads every file again and submits it', async (t) => {
  const { origin, requests } = await marketplace(t, earlierDraft({ status: 'draft' }));
  const { code, log } = await runAction(t, origin);
  assert.equal(code, 0, log);
  assert.deepEqual(requests.filter((r) => r.path.endsWith('/multipart/init')).map((r) => `${r.path} ${r.body!.architecture}`),
    archs.map((a) => `/v1/submissions/draft-1/multipart/init ${a}`));
  assert.deepEqual(requests.find((r) => r.path === '/v1/submissions/draft-1/submit')!.body, { artifacts: digests });
  assert.match(log, /Continuing the draft of an earlier attempt: draft-1/);
});

for (const [name, refusal] of [
  ['it is not resumable', { ...exists, resumable: false }],
  ['the server does not say', { ...exists, resumable: undefined }],
  ['the ID would change the path', { ...exists, submission_id: '../trust/token' }],
  ['the code is another', { ...exists, code: 'conflict' }],
] as const) {
  test(`fails with the server's words when ${name}`, async (t) => {
    const { origin, requests } = await marketplace(t, earlierDraft({}, refusal));
    const { code, log } = await runAction(t, origin);
    assert.equal(code, 1, log);
    assert.match(log, /::error::API error 409: a draft of plugin@1\.2\.3-rc\.1 exists \[\w+\]%0AWithdraw it\./);
    assert.ok(!requests.some((r) => r.method === 'GET' || r.path.includes('/multipart/')));
  });
}

test('does not continue a draft with other release notes', async (t) => {
  const { origin, requests } = await marketplace(t, earlierDraft({ changelog: 'old' }));
  const credential = runCredential({ apiUrl: origin, audience: 'https://mkt.omniview.dev', publisher: 'publisher', plugin: 'plugin' });
  oidcEnv(t, origin);
  await assert.rejects(new MarketplaceAPI(origin, credential).createSubmission(
    { publisherSlug: 'publisher', pluginId: 'plugin', version: '1.2.3', changelog: 'new' }),
    /draft of an earlier attempt has another changelog/);
  assert.ok(!requests.some((r) => r.path.includes('/multipart/')));
});

// An old draft must not be published with notes or limits that this run did not ask for.
for (const [name, field, input] of [
  ['release notes', 'changelog', 'changelog'],
  ['a minimum version', 'min_ide_version', 'min-ide-version'],
  ['a maximum version', 'max_ide_version', 'max-ide-version'],
] as const) {
  test(`does not continue a draft with ${name} when this run sends none`, async (t) => {
    const { origin, requests } = await marketplace(t, earlierDraft({ status: 'draft', [field]: 'old' }));
    const { code, log } = await runAction(t, origin);
    assert.equal(code, 1, log);
    assert.match(log, new RegExp(`draft of an earlier attempt has another ${input}`));
    assert.ok(!requests.some((r) => r.path.includes('/multipart/')));
  });
}

test('continues a draft whose empty fields are spelled out', async (t) => {
  const { origin } = await marketplace(t, earlierDraft({ status: 'draft', changelog: '', min_ide_version: null }));
  const { code, log } = await runAction(t, origin);
  assert.equal(code, 0, log);
});

test('fails at once when trusted publishing is turned off', async (t) => {
  const { origin, requests } = await marketplace(t, (r) =>
    r.path === '/v1/trust/token' ? { status: 404, body: { code: 'trust_disabled', message: 'Not found' } } : undefined);
  const { code, log } = await runAction(t, origin);
  assert.equal(code, 1, log);
  assert.match(log, /::error::Token exchange failed: trusted publishing is turned off on this marketplace\. Set `api-key`\. \[trust_disabled\]/);
  assert.equal(requests.length, 1);
});
