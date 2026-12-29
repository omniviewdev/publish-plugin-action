import * as core from '@actions/core';
import * as fs from 'fs';
import { setTimeout as sleep } from 'timers/promises';
import { TextDecoder } from 'util';
import { MarketplaceAPI, oneLine } from './api';
import { apiKeyCredential, Credential, runCredential } from './credential';
import { releaseNotesProblem, releaseNotesReason, releaseNotesRequired } from './releaseNotes';
import { uploadArtifacts } from './upload';
import { pollForApproval } from './poll';

function readText(input: string, file: string): string {
  try {
    // Fail on invalid UTF-8 instead of publishing replacement characters.
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(file));
  } catch (error) {
    throw new Error(`cannot read ${input}: ${(error as Error).message}`);
  }
}

// Returns '' when the release has no notes. File content is returned untrimmed.
function readChangelog(file: string): string {
  const text = core.getInput('changelog');
  if (!file) return text;
  if (text) throw new Error('set changelog or changelog-file, not both');
  return readText('changelog-file', file);
}

// The server checks what is in it. Here it only has to be one release, of this version or of the one it is a candidate of.
function readRelease(file: string, version: string): string {
  if (!file) return '';
  const text = readText('release-file', file).trim();
  // What `document` prints of a version whose notes were written by hand.
  if (!text) {
    core.info(`release-file ${file} is empty: only the changelog is sent.`);
    return '';
  }
  let named: unknown;
  try {
    named = (JSON.parse(text) as { version?: unknown } | null)?.version;
  } catch {
    throw new Error(`release-file is not JSON: ${file}`);
  }
  if (named !== version && named !== version.split('-')[0]) {
    throw new Error(`release-file ${file} is of version ${oneLine(String(named))}, not ${version}`);
  }
  return text;
}

// The API key when one is set, else a token for this run alone.
function chooseCredential(apiUrl: string, publisher: string, plugin: string): Credential {
  const apiKey = core.getInput('api-key');
  const canExchange = !!(process.env.ACTIONS_ID_TOKEN_REQUEST_URL && process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN);
  if (apiKey) {
    if (canExchange) core.info('This job can publish without an API key. Remove `api-key`.');
    return apiKeyCredential(apiKey);
  }
  if (!canExchange) {
    throw new Error('Give this job `permissions: id-token: write`, or set `api-key`.');
  }
  // Never taken from api-url, which may be a private address of the marketplace.
  const audience = core.getInput('oidc-audience') || 'https://mkt.omniview.dev';
  const credential = runCredential({ apiUrl, audience, publisher, plugin });
  revokeOnCancel(credential);
  return credential;
}

// A cancelled job gets SIGINT, then SIGTERM 7.5 seconds later, and `finally`
// does not run. The revoke gets two seconds.
function revokeOnCancel(credential: Credential): void {
  let ending = false;
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]] as const) {
    process.on(signal, () => {
      if (ending) return;
      ending = true;
      void Promise.race([credential.end(), sleep(2000)]).finally(() => process.exit(code));
    });
  }
}

async function run(): Promise<void> {
  let credential: Credential | undefined;
  try {
    // Read inputs
    const apiUrl = core.getInput('api-url');
    const publisherSlug = core.getInput('publisher-slug', { required: true });
    const pluginId = core.getInput('plugin-id', { required: true });
    const version = core.getInput('version', { required: true }).replace(/^v/, '');
    const channel = core.getInput('channel');
    if (channel && (!/^feature-[a-z][a-z0-9-]{0,30}[a-z0-9]$/.test(channel) ||
      !new RegExp(`^(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)-${channel}\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)$`).test(version))) {
      throw new Error('invalid channel or version for channel');
    }
    const minIdeVersion = core.getInput('min-ide-version');
    const maxIdeVersion = core.getInput('max-ide-version');
    const changelogFile = core.getInput('changelog-file');
    const changelog = readChangelog(changelogFile);
    const notesReason = releaseNotesRequired(version, channel) ? releaseNotesReason(changelog) : null;
    if (notesReason) {
      throw new Error(releaseNotesProblem(notesReason, pluginId, version, changelogFile, core.getInput('version')));
    }
    if (changelogFile && !changelog.trim()) {
      throw new Error(`changelog-file is blank: ${changelogFile}`);
    }
    const release = readRelease(core.getInput('release-file'), version);
    const artifactPath = core.getInput('artifact-path', { required: true });
    const architectures = core
      .getInput('architectures', { required: true })
      .split(',')
      .map((a) => a.trim())
      .filter(Boolean);
    const waitForApproval = core.getInput('wait-for-approval') === 'true';
    const pollTimeout = parseInt(core.getInput('poll-timeout'), 10) || 600;

    if (architectures.length === 0) {
      throw new Error('At least one architecture must be specified');
    }

    core.info(`API URL: ${apiUrl}`);
    core.info(`Publisher: ${publisherSlug}, Plugin: ${pluginId}, Version: ${version}`);
    core.info(`Architectures: ${architectures.join(', ')}`);
    core.info(`Artifact path: ${artifactPath}`);

    credential = chooseCredential(apiUrl, publisherSlug, pluginId);
    const api = new MarketplaceAPI(apiUrl, credential);

    // Step 1: Create submission
    core.info(`Creating submission for ${pluginId}@${version}...`);
    const submission = await api.createSubmission({
      publisherSlug, pluginId, version, channel, changelog, release, minIdeVersion, maxIdeVersion,
    });
    const submissionId = submission.id;
    core.setOutput('submission-id', submissionId);
    core.info(`  Submission created: ${oneLine(submissionId)}`);

    // Step 2: Upload artifacts using bounded multipart requests
    core.info('Uploading artifacts...');
    const digests = await uploadArtifacts(artifactPath, pluginId, architectures, api, submissionId);

    // Step 3: Submit for review
    core.info('Submitting for review...');
    const result = await api.submitForReview(submissionId, digests);
    core.info(`  Submission status: ${oneLine(result.status)}`);

    // Step 4: Optionally poll for approval
    if (waitForApproval) {
      const finalStatus = await pollForApproval(api, submissionId, pollTimeout);
      core.setOutput('status', finalStatus);

      if (finalStatus === 'rejected') {
        core.setFailed(`Submission was rejected`);
      } else {
        core.info(`Submission ${finalStatus}`);
      }
    } else {
      core.setOutput('status', result.status);
      core.info('Submission submitted for review. Use wait-for-approval to poll for result.');
    }
  } catch (error) {
    if (error instanceof Error) {
      core.setFailed(error.message);
    } else {
      core.setFailed('An unexpected error occurred');
    }
  } finally {
    await credential?.end();
  }
}

run();
