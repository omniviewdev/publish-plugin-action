'use strict';
// Runs `ov plugin check --format json` and shows each finding on its line of the pull request.
// The texts of a report come from the plugin's files and tools: none of them may be read as a command of the runner.
const { spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { appendFileSync } = require('node:fs');
const { relative, resolve, sep } = require('node:path');

const env = process.env;
const folder = env.PLUGIN_PATH || '.';
const workspace = env.GITHUB_WORKSPACE || process.cwd();
// ov runs the plugin's tests and build: they get nothing to ask GitHub for a token with. It is no wall inside one job,
// but no program is handed one.
const childEnv = Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith('ACTIONS_ID_TOKEN_')));

const data = (text) => String(text).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const property = (text) => data(text).replace(/:/g, '%3A').replace(/,/g, '%2C');

function annotate(level, message, properties = {}) {
  const list = Object.entries(properties).map(([name, value]) => `${name}=${property(value)}`).join(',');
  process.stdout.write(`::${level}${list && ` ${list}`}::${data(message)}\n`);
}

// Writes text that may hold anything to the log, with the runner's commands off.
function log(text) {
  if (!text) return;
  const resume = randomUUID();
  process.stdout.write(`::stop-commands::${resume}\n${text}${text.endsWith('\n') ? '' : '\n'}::${resume}::\n`);
}

function ov(args) {
  return spawnSync(env.OV, args, { encoding: 'utf8', maxBuffer: 64 << 20, env: childEnv });
}

function parse(stdout) {
  try {
    return JSON.parse(stdout);
  } catch {
    return undefined;
  }
}

function place(finding) {
  const properties = {};
  if (finding.file) {
    properties.file = relative(workspace, resolve(folder, finding.file)).split(sep).join('/');
    if (finding.line > 0) properties.line = finding.line;
  }
  properties.title = finding.rule;
  return properties;
}

const verdictOf = (report) => (['pass', 'fail', 'unverified'].includes(report.verdict) ? report.verdict : 'unknown');

function summarize(report, lines) {
  if (!env.GITHUB_STEP_SUMMARY) return;
  // A block is closed only by a fence at least as long as the one that opened it.
  const text = lines.join('\n').slice(0, 900_000);
  const fence = '`'.repeat(Math.max(3, ...(text.match(/`+/g) ?? []).map((run) => run.length)) + 1);
  appendFileSync(env.GITHUB_STEP_SUMMARY, `### ov plugin check: ${verdictOf(report)}\n\n${fence}\n${text}\n${fence}\n`);
}

function main() {
  const args = ['plugin', 'check', '--format', 'json'];
  if (env.PUBLISH === 'true') args.push('--publish');
  // An older ov has no flag for it, and then refuses a build with source maps by name.
  if (env.SOURCE_MAPS === 'true' && ov(['plugin', 'check', '--help']).stdout?.includes('--source-maps')) {
    args.push('--source-maps');
  }
  const run = ov([...args, '--', folder]);
  log(run.stderr);
  const report = parse(run.stdout);
  const status = run.status ?? 1;

  if (report?.format !== 'omniview.check-report/v1' || !Array.isArray(report.findings)) {
    log(run.stdout);
    const why = report?.error?.message ?? run.error?.message ?? `ov plugin check gave no report (status ${status}).`;
    annotate('error', why, { title: 'ov plugin check' });
    return status || 1;
  }

  const lines = [];
  let errors = 0;
  for (const finding of report.findings) {
    const level = finding.severity === 'error' || finding.severity === 'warning' ? finding.severity : 'notice';
    if (level === 'error') errors++;
    const message = finding.hint ? `${finding.message} Fix: ${finding.hint}` : finding.message;
    const at = place(finding);
    annotate(level, message, at);
    const where = at.file ? `${at.file}${at.line ? `:${at.line}` : ''}: ` : '';
    lines.push(`${where}${level} ${finding.rule}: ${message}`);
  }
  const unrun = (report.stages ?? []).filter((stage) => stage.state === 'not-run')
    .map((stage) => `${stage.stage}: ${stage.reason}`);
  if (unrun.length) lines.push(`not run: ${unrun.join('; ')}`);
  // Without an error, the status says that a stage which was asked for could not run.
  if (status && !errors) {
    annotate('error', `A stage could not run. Not run: ${unrun.join('; ')}`, { title: 'ov plugin check' });
  }
  lines.push(`${verdictOf(report)} (findings: ${report.findings.length}, errors: ${errors})`);
  // GitHub shows ten annotations of a level for a step; the log and the summary hold all of them.
  log(lines.join('\n'));
  summarize(report, lines);

  const id = report.subject?.id;
  if (env.GITHUB_OUTPUT && /^[a-z0-9][a-z0-9._-]*$/i.test(id ?? '')) appendFileSync(env.GITHUB_OUTPUT, `id=${id}\n`);
  return status || (errors ? 1 : 0);
}

process.exitCode = main();
