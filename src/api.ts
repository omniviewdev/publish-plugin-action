import type { Credential } from './credential';

// The runner reads a line of the log that starts with `::` as a command, so
// server text is printed without line breaks.
export function oneLine(text: string): string {
  return String(text).replace(/[\r\n]+/g, ' ');
}

export function problemMessage(json: Record<string, unknown>, status: number): string {
  let msg = String(json.error || json.message || json.detail || `Request failed (${status})`);
  if (json.code) msg += ` [${json.code}]`;
  // The server usually repeats the hint in the message.
  if (typeof json.hint === 'string' && !msg.includes(json.hint)) msg += `\n${json.hint}`;
  return msg;
}

export class APIError extends Error {
  constructor(status: number, readonly body: Record<string, unknown>) {
    super(`API error ${status}: ${problemMessage(body, status)}`);
  }
}

export class MarketplaceAPI {
  private baseUrl: string;
  private credential: Credential;

  constructor(baseUrl: string, credential: Credential) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.credential = credential;
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const payload = body != null ? JSON.stringify(body) : undefined;
    const send = async () => {
      const res = await fetch(url, {
        method,
        headers: { 'X-API-Key': await this.credential.header(), 'Content-Type': 'application/json' },
        body: payload,
        redirect: this.credential.redirect,
      });
      return { res, json: (await res.json().catch(() => ({}))) as Record<string, unknown> };
    };

    let { res, json } = await send();
    // Authentication runs before the request is handled, so it is safe to send it
    // once more. A 401 without a code comes from a server that does not know run
    // tokens yet; give the rollout a moment.
    if (res.status === 401 && (!json.code || String(json.code).startsWith('run_token_')) &&
      (await this.credential.renew(json.code ? 0 : 5000))) {
      ({ res, json } = await send());
    }

    if (!res.ok) {
      throw new APIError(res.status, json);
    }

    return ('data' in json ? json.data : json) as T;
  }

  async createSubmission({
    publisherSlug,
    pluginId,
    version,
    channel,
    changelog,
    release,
    minIdeVersion,
    maxIdeVersion,
  }: {
    publisherSlug: string;
    pluginId: string;
    version: string;
    channel?: string;
    changelog?: string;
    release?: string;
    minIdeVersion?: string;
    maxIdeVersion?: string;
  }): Promise<{ id: string }> {
    // Fields an older server could silently drop: each one sent must come back unchanged.
    const fields: [input: string, field: string, value: string | undefined][] = [
      ['changelog', 'changelog', changelog],
      ['release-file', 'release_document', release],
      ['min-ide-version', 'min_ide_version', minIdeVersion],
      ['max-ide-version', 'max_ide_version', maxIdeVersion],
    ];
    const persisted = fields.filter(([, , value]) => value);
    type Submission = { id: string } & Record<string, unknown>;
    let resumed = false;
    const submission = await this.request<Submission>(
      'POST',
      `/v1/publishers/${publisherSlug}/submissions`,
      {
        plugin_id: pluginId,
        version,
        ...Object.fromEntries(persisted.map(([, field, value]) => [field, value])),
        ...(channel ? { channel } : {}),
      }
    ).catch((error: unknown) => {
      // An earlier attempt of this run left a draft, and the server lets this one finish it.
      const body = error instanceof APIError ? error.body : {};
      const id = body.submission_id;
      if (body.code !== 'active_submission_exists' || body.resumable !== true ||
        typeof id !== 'string' || !/^[0-9A-Za-z_-]+$/.test(id)) {
        throw error;
      }
      resumed = true;
      console.log(`Continuing the draft of an earlier attempt: ${id}`);
      return this.request<Submission>('GET', `/v1/submissions/${id}`);
    });
    // An earlier attempt's draft must hold exactly what this run asks for, also
    // where that is nothing.
    for (const [input, field, value] of resumed ? fields : persisted) {
      if ((submission[field] || '') !== (value || '')) {
        if (resumed) {
          throw new Error(`The draft of an earlier attempt has another ${input}. Withdraw it and publish again.`);
        }
        throw new Error(
          `Marketplace did not persist the requested ${input}; publishing stopped before artifact upload. ` +
            `Use a marketplace server that supports ${field}.`
        );
      }
    }
    return submission;
  }

  async initMultipart(submissionId: string, architecture: string, partCount: number): Promise<{ upload_id: string; part_urls: string[] }> {
    return this.request('POST', `/v1/submissions/${submissionId}/multipart/init`, {
      architecture, part_count: partCount,
    });
  }

  async completeMultipart(submissionId: string, architecture: string, uploadId: string, parts: { part_number: number; etag: string }[]): Promise<void> {
    await this.request('POST', `/v1/submissions/${submissionId}/multipart/complete`, {
      architecture, upload_id: uploadId, parts,
    });
  }

  async abortMultipart(submissionId: string, architecture: string, uploadId: string): Promise<void> {
    await this.request('POST', `/v1/submissions/${submissionId}/multipart/abort`, {
      architecture, upload_id: uploadId,
    });
  }

  // artifacts maps each architecture to the SHA-256 of the file that was sent.
  async submitForReview(submissionId: string, artifacts?: Record<string, string>): Promise<{ id: string; status: string }> {
    return this.request('POST', `/v1/submissions/${submissionId}/submit`, artifacts && { artifacts });
  }

  async getSubmission(submissionId: string): Promise<{ id: string; status: string }> {
    return this.request('GET', `/v1/submissions/${submissionId}`);
  }
}
