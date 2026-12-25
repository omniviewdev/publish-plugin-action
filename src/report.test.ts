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

// Answers each request with the next status; 0 never answers, and the last status repeats.
async function run(t: TestContext, statuses: number[], env: Record<string, string> = {}) {
  const requests: Request[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const status = statuses[Math.min(requests.length, statuses.length - 1)];
      requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      if (status) res.writeHead(status).end('{"tracked":true}');
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));

  // A curl in front of the real one records the arguments it was given.
  const dir = mkdtempSync(join(tmpdir(), 'report-build-'));
  const args = join(dir, 'args');
  writeFileSync(join(dir, 'curl'), '#!/usr/bin/env bash\nprintf "%s\\n" "$@" >> "$ARGS_FILE"\nPATH=$REAL_PATH exec curl "$@"\n');
  chmodSync(join(dir, 'curl'), 0o755);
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
    GITHUB_RUN_ID: '99', GITHUB_RUN_ATTEMPT: '2', GITHUB_RUN_NUMBER: '123', ...env,
  } });
  let log = '';
  child.stdout.on('data', (chunk) => (log += chunk));
  child.stderr.on('data', (chunk) => (log += chunk));
  const code = await new Promise((done) => child.on('close', done));
  assert.equal(code, 0, log);
  assert.ok(!log.includes(key), log);
  assert.ok(!readFileSync(args, 'utf8').includes(key), 'key on the curl command line');
  return { requests, log };
}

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
