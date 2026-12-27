import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, IncomingHttpHeaders } from 'node:http';
import { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { test, TestContext } from 'node:test';

const script = resolve(process.cwd(), 'report-build/report.sh');
const key = 'omni_pk_secret';

type Request = { method?: string; url?: string; headers: IncomingHttpHeaders; body: string };
type Reply = [status: number, body: unknown, headers?: Record<string, string>];

// Answers each request with the next status; 0 never answers, and the last status repeats.
// `reply` answers instead when it returns something.
async function run(t: TestContext, statuses: number[], env: Record<string, string> = {},
  reply: (request: Request, seen: Request[]) => Reply | undefined = () => undefined) {
  const requests: Request[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const request = { method: req.method, url: req.url, headers: req.headers, body };
      const [status, answer, headers] = reply(request, requests) ??
        [statuses[Math.min(requests.length, statuses.length - 1)], { tracked: true }];
      requests.push(request);
      if (status) res.writeHead(status, headers).end(JSON.stringify(answer));
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));

  // A curl in front of the real one records the arguments it was given.
  const dir = mkdtempSync(join(tmpdir(), 'report-build-'));
  const args = join(dir, 'args');
  for (const command of ['curl', 'jq']) {
    writeFileSync(join(dir, command), `#!/usr/bin/env bash\nprintf "%s\\n" "$@" >> "$ARGS_FILE"\nPATH=$REAL_PATH exec ${command} "$@"\n`);
    chmodSync(join(dir, command), 0o755);
  }
  // Waits are recorded, not sat through.
  const sleeps = join(dir, 'sleeps');
  writeFileSync(sleeps, '');
  writeFileSync(join(dir, 'sleep'), `#!/usr/bin/env bash\necho "$1" >> "${sleeps}"\n`);
  chmodSync(join(dir, 'sleep'), 0o755);
  writeFileSync(args, '');
  t.after(() => {
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const child = spawn('bash', [script], { env: {
    ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}`, REAL_PATH: process.env.PATH, ARGS_FILE: args,
    API_KEY: key, API_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
    PUBLISHER_SLUG: 'acme', PLUGIN_ID: 'kube', BUILD_STATE: 'failed', FAILED_JOB: 'build',
    GITHUB_REF: 'refs/heads/feature/ui-next', GITHUB_REF_NAME: 'feature/ui-next', GITHUB_SHA: 'a'.repeat(40),
    GITHUB_RUN_ID: '99', GITHUB_RUN_ATTEMPT: '2', GITHUB_RUN_NUMBER: '123', GITHUB_EVENT_PATH: '',
    // ORIGIN in a value stands for the server's address.
    ...Object.fromEntries(Object.entries(env).map(([name, value]) =>
      [name, value.replace('ORIGIN', `http://127.0.0.1:${(server.address() as AddressInfo).port}`)])),
  } });
  let log = '';
  child.stdout.on('data', (chunk) => (log += chunk));
  child.stderr.on('data', (chunk) => (log += chunk));
  const code = await new Promise((done) => child.on('close', done));
  assert.equal(code, 0, log);
  assert.ok(!log.includes(key), log);
  assert.ok(!readFileSync(args, 'utf8').includes(key), 'key on the curl command line');
  assert.doesNotMatch(readFileSync(args, 'utf8'), /request-secret|jwt-secret|omni_st_/, 'token on a command line');
  assert.doesNotMatch(log.replace(/^::add-mask::.*$/gm, ''), /request-secret|jwt-secret|omni_st_/);
  return { requests, log, slept: readFileSync(sleeps, 'utf8').split('\n').filter(Boolean).map(Number) };
}

const keyless = {
  API_KEY: '', OIDC_AUDIENCE: 'https://mkt.omniview.dev',
  ACTIONS_ID_TOKEN_REQUEST_URL: 'ORIGIN/idtoken?v=2', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'request-secret',
};

// GitHub's ID token service and the exchange, which answers with `exchange` in turn.
function trust(...exchange: Reply[]) {
  return (request: Request, seen: Request[]): Reply | undefined => {
    if (request.url!.startsWith('/idtoken')) return [200, { value: `jwt-secret-${seen.length}` }];
    if (request.url !== '/v1/trust/token') return undefined;
    if (request.method === 'DELETE') return [204, ''];
    const tried = seen.filter((r) => r.url === '/v1/trust/token').length;
    return exchange[Math.min(tried, exchange.length - 1)];
  };
}

const issued: Reply = [201, { success: true, data: { token: 'omni_st_runtoken' } }];
const shape = (requests: Request[]) => requests.map((r) => `${r.method} ${r.url!.split('?')[0]}`);
const put = 'PUT /v1/publishers/acme/plugins/kube/builds/99/2';

test('reports with an exchanged token, masks it and revokes it', async (t) => {
  const { requests, log } = await run(t, [200], keyless, trust(issued));
  assert.deepEqual(shape(requests), ['GET /idtoken', 'POST /v1/trust/token', put, 'DELETE /v1/trust/token']);
  assert.equal(requests[0].url, '/idtoken?v=2&audience=https%3A%2F%2Fmkt.omniview.dev');
  assert.equal(requests[0].headers.authorization, 'bearer request-secret');
  assert.deepEqual(JSON.parse(requests[1].body), { token: 'jwt-secret-0', publisher: 'acme', plugin: 'kube' });
  assert.equal(requests[2].headers['x-api-key'], 'omni_st_runtoken');
  assert.equal(requests[3].headers['x-api-key'], 'omni_st_runtoken');
  assert.equal(log, '::add-mask::jwt-secret-0\n::add-mask::omni_st_runtoken\n');
});

test('exchanges again after 503, with a new GitHub token', async (t) => {
  const { requests } = await run(t, [200], keyless, trust([503, {}], issued));
  assert.deepEqual(shape(requests),
    ['GET /idtoken', 'POST /v1/trust/token', 'GET /idtoken', 'POST /v1/trust/token', put, 'DELETE /v1/trust/token']);
  assert.notEqual(JSON.parse(requests[1].body).token, JSON.parse(requests[3].body).token);
});

for (const [name, answer, tries, shown] of [
  ['refused', [403, { code: 'trust_not_matched', message: 'No trust.\n::warning::injected' }], 1,
    /HTTP 403 trust_not_matched No trust\. ::warning::injected\n/],
  ['unavailable', [503, {}], 3, /HTTP 503/],
  ['answered with nonsense', [201, 'not an object'], 1, /HTTP 201/],
] as const) {
  test(`exits 0 and sends no report when the exchange is ${name}`, async (t) => {
    const { requests, log } = await run(t, [200], keyless, trust([answer[0], answer[1]]));
    assert.equal(requests.filter((r) => r.url === '/v1/trust/token').length, tries);
    assert.ok(!shape(requests).includes(put));
    assert.match(log, /::warning::build report \(failed\) was not sent: the token exchange failed/);
    assert.match(log, shown);
    assert.doesNotMatch(log, /^::warning::injected/m);
  });
}

const oldPod: Reply = [404, {}];
for (const [name, replies, waits, sends] of [
  ['old pods answer four times', [oldPod, oldPod, oldPod, oldPod, issued], [5, 10, 10, 15], true],
  ['old pods answer every time', [oldPod], [5, 10, 10, 15], false],
  ['the 404 has a code', [[404, { code: 'not_found' }] as Reply], [], false],
] as const) {
  test(`exchange after 404 when ${name}`, async (t) => {
    const { requests, log, slept } = await run(t, [200], keyless, trust(...replies));
    assert.deepEqual(slept, [...waits]);
    assert.equal(requests.filter((r) => r.method === 'POST').length, waits.length + 1);
    assert.equal(shape(requests).includes(put), sends);
    if (!sends) assert.match(log, /token exchange failed: HTTP 404/);
  });
}

for (const [name, header, waits] of [
  ['as long as Retry-After asks', '7', [7, 7]],
  ['no longer than 15 seconds', '3600', [15, 15]],
  ['a second when Retry-After is a date', 'Wed, 21 Oct 2026 07:28:00 GMT', [1, 1]],
] as const) {
  test(`waits ${name} before exchanging again`, async (t) => {
    const { slept } = await run(t, [200], keyless, trust([503, {}, { 'Retry-After': header }]));
    assert.deepEqual(slept, [...waits]);
  });
}

test('waits as Retry-After asks before repeating the report', async (t) => {
  let puts = 0;
  const { slept } = await run(t, [200], {}, () => (puts++ ? undefined : [429, {}, { 'Retry-After': '4' }]));
  assert.deepEqual(slept, [4]);
});

test('says that trusted publishing is turned off, without trying again', async (t) => {
  const { requests, log, slept } = await run(t, [200], keyless, trust([404, { code: 'trust_disabled' }]));
  assert.equal(requests.filter((r) => r.method === 'POST').length, 1);
  assert.deepEqual(slept, []);
  assert.match(log, /trusted publishing is turned off on this marketplace\. Set `api-key`\./);
});

test('exits 0 when the exchange never answers', async (t) => {
  const { requests, log } = await run(t, [200], { ...keyless, REPORT_TIMEOUT: '1' }, trust([0, '']));
  assert.ok(!shape(requests).includes(put));
  assert.match(log, /token exchange failed: HTTP 000/);
});

test('exits 0 when GitHub gives no ID token', async (t) => {
  const { requests, log } = await run(t, [200], keyless, () => [500, {}]);
  assert.equal(requests.length, 1);
  assert.match(log, /::warning::.*GitHub gave no ID token/);
});

test('exits 0 with advice when there is neither a key nor id-token', async (t) => {
  const { requests, log } = await run(t, [200], { API_KEY: '', ACTIONS_ID_TOKEN_REQUEST_URL: '', ACTIONS_ID_TOKEN_REQUEST_TOKEN: '' });
  assert.deepEqual(requests, []);
  assert.match(log, /::warning::.*permissions: id-token: write.*api-key/);
});

test('revokes the token when the report itself fails', async (t) => {
  const { requests, log } = await run(t, [403], keyless, trust(issued));
  assert.deepEqual(shape(requests), ['GET /idtoken', 'POST /v1/trust/token', put, 'DELETE /v1/trust/token']);
  assert.match(log, /did not get through: HTTP 403/);
});

test('sends the build and stays quiet', async (t) => {
  const { requests, log } = await run(t, [200]);
  assert.equal(log, '');
  assert.equal(requests.length, 1);
  const [request] = requests;
  assert.equal(request.method, 'PUT');
  assert.equal(request.url, '/v1/publishers/acme/plugins/kube/builds/99/2');
  assert.equal(request.headers['x-api-key'], key);
  assert.deepEqual(JSON.parse(request.body), {
    run_number: 123, branch: 'feature/ui-next', commit: 'a'.repeat(40), state: 'failed', failed_job: 'build',
  });
});

const titles: [string, object, string | undefined][] = [
  ['the first line of the head commit', { head_commit: { message: 'feat: "it" $(id) (#686)\r\n\nbody' } }, 'feat: "it" $(id) (#686)'],
  ['a long line with its pull request', { head_commit: { message: `${'é'.repeat(400)} (#7)` } }, `${'é'.repeat(280)} (#7)`],
  ['a long line without one', { head_commit: { message: 'a'.repeat(400) } }, 'a'.repeat(280)],
  ['no title without a head commit', { inputs: {} }, undefined],
];

for (const [name, event, title] of titles) {
  test(`sends ${name}`, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'report-event-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, 'event.json');
    writeFileSync(path, JSON.stringify(event));
    const { requests } = await run(t, [200], { GITHUB_EVENT_PATH: path });
    assert.equal(JSON.parse(requests[0].body).title, title);
  });
}

test('notes an unknown route once', async (t) => {
  const { requests, log } = await run(t, [404]);
  assert.equal(requests.length, 1);
  assert.match(log, /^::notice::.*HTTP 404/);
});

test('tries again after a server error', async (t) => {
  const { requests, log } = await run(t, [500, 200]);
  assert.equal(requests.length, 2);
  assert.equal(log, '');
});

test('does not repeat a refused request', async (t) => {
  const { requests, log } = await run(t, [403]);
  assert.equal(requests.length, 1);
  assert.match(log, /^::warning::.*HTTP 403/);
});

test('gives up after three timeouts with a warning', async (t) => {
  const { requests, log } = await run(t, [0], { REPORT_TIMEOUT: '1' });
  assert.equal(requests.length, 3);
  assert.match(log, /^::warning::.*HTTP 000/);
});

test('does nothing for a ref that is not a branch', async (t) => {
  const { requests, log } = await run(t, [200], { GITHUB_REF: 'refs/tags/v1.0.0', GITHUB_REF_NAME: 'v1.0.0' });
  assert.equal(requests.length, 0);
  assert.equal(log, '');
});
