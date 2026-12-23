// The runner reads a line of the log that starts with `::` as a command, so
// server text is printed without line breaks.
export function oneLine(text: string): string {
  return String(text).replace(/[\r\n]+/g, ' ');
}

export class MarketplaceAPI {
  private baseUrl: string;
  private apiKey: string;

  constructor(baseUrl: string, apiKey: string) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.apiKey = apiKey;
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const headers: Record<string, string> = {
      'X-API-Key': this.apiKey,
      'Content-Type': 'application/json',
    };

    const res = await fetch(url, {
      method,
      headers,
      body: body != null ? JSON.stringify(body) : undefined,
    });

    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;

    if (!res.ok) {
      let msg = String(json.error || json.message || json.detail || `Request failed (${res.status})`);
      if (json.code) msg += ` [${json.code}]`;
      // The server usually repeats the hint in the message.
      if (typeof json.hint === 'string' && !msg.includes(json.hint)) msg += `\n${json.hint}`;
      throw new Error(`API error ${res.status}: ${msg}`);
    }

    return ('data' in json ? json.data : json) as T;
  }

  async createSubmission({
    publisherSlug,
    pluginId,
    version,
    channel,
    changelog,
    minIdeVersion,
    maxIdeVersion,
  }: {
    publisherSlug: string;
    pluginId: string;
    version: string;
    channel?: string;
    changelog?: string;
    minIdeVersion?: string;
    maxIdeVersion?: string;
  }): Promise<{ id: string }> {
    // Fields an older server could silently drop: each one sent must come back unchanged.
    const persisted = [
      ['changelog', 'changelog', changelog],
      ['min-ide-version', 'min_ide_version', minIdeVersion],
      ['max-ide-version', 'max_ide_version', maxIdeVersion],
    ].filter(([, , value]) => value) as [input: string, field: string, value: string][];
    const submission = await this.request<{ id: string } & Record<string, unknown>>(
      'POST',
      `/v1/publishers/${publisherSlug}/submissions`,
      {
        plugin_id: pluginId,
        version,
        ...Object.fromEntries(persisted.map(([, field, value]) => [field, value])),
        ...(channel ? { channel } : {}),
      }
    );
    for (const [input, field, value] of persisted) {
      if (submission[field] !== value) {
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

  async submitForReview(submissionId: string): Promise<{ id: string; status: string }> {
    return this.request('POST', `/v1/submissions/${submissionId}/submit`);
  }

  async getSubmission(submissionId: string): Promise<{ id: string; status: string }> {
    return this.request('GET', `/v1/submissions/${submissionId}`);
  }
}
