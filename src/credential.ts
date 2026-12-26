import * as core from '@actions/core';
import { setTimeout as sleep } from 'timers/promises';
import { oneLine, problemMessage } from './api';

// A run token is replaced when less than this is left of it.
const RENEW_BEFORE_MS = 120_000;
const EXCHANGE_TRIES = 3;

/** What the action sends in the X-API-Key header. */
export interface Credential {
  header(): Promise<string>;
  /** Whether a request that carries it may follow a redirect. */
  readonly redirect: 'follow' | 'manual';
  /** Gets a new value after a 401. False when there is no other value to try. */
  renew(waitMs?: number): Promise<boolean>;
  /** Gives up everything this credential was given. Never fails. */
  end(): Promise<void>;
}

export function apiKeyCredential(key: string): Credential {
  return { header: async () => key, redirect: 'follow', renew: async () => false, end: async () => {} };
}

/** A short-lived token that the marketplace exchanges for the job's GitHub OIDC token. */
export function runCredential({ apiUrl, audience, publisher, plugin }: {
  apiUrl: string;
  audience: string;
  publisher: string;
  plugin: string;
}): Credential {
  const url = `${apiUrl.replace(/\/$/, '')}/v1/trust/token`;
  const issued: string[] = [];
  let current: { token: string; expiresAt: number } | undefined;

  async function exchange(): Promise<{ token: string; expiresAt: number }> {
    let waited = false;
    for (let attempt = 1; ; attempt++) {
      // GitHub's token works once, so every try asks for a new one.
      const idToken = await core.getIDToken(audience);
      core.setSecret(idToken);
      let res: Response;
      try {
        res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: idToken, publisher, plugin }),
          // A redirect would carry the token to another address.
          redirect: 'error',
          signal: AbortSignal.timeout(30_000),
        });
      } catch {
        if (attempt < EXCHANGE_TRIES) {
          await sleep(2000);
          continue;
        }
        throw new Error('Token exchange failed: the marketplace could not be reached');
      }
      const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (res.ok) {
        const data = ('data' in json ? json.data : json) as { token?: unknown; expires_at?: unknown } | null;
        const token = data?.token;
        if (typeof token === 'string' && token) core.setSecret(token);
        const expiresAt = Date.parse(String(data?.expires_at));
        // fetch quotes a header value it refuses, so only a well-formed token goes further.
        if (typeof token !== 'string' || !/^omni_st_[0-9A-Za-z]+$/.test(token) || Number.isNaN(expiresAt)) {
          throw new Error('Token exchange failed: the marketplace returned no usable token');
        }
        issued.push(token);
        return { token, expiresAt };
      }
      // A server that is still being replaced does not have the route yet.
      if (res.status === 404 && !waited) {
        waited = true;
        await sleep(5000);
        continue;
      }
      if ((res.status === 503 || res.status === 429) && attempt < EXCHANGE_TRIES) {
        const after = parseInt(res.headers.get('retry-after') ?? '', 10);
        await sleep(after >= 0 ? Math.min(after, 30) * 1000 : 2000);
        continue;
      }
      throw new Error(`Token exchange failed: API error ${res.status}: ${problemMessage(json, res.status)}`);
    }
  }

  async function header(): Promise<string> {
    if (!current || current.expiresAt - Date.now() < RENEW_BEFORE_MS) {
      current = await exchange();
      core.info(`Publishing with a run token until ${oneLine(new Date(current.expiresAt).toISOString())}`);
    }
    return current.token;
  }

  return {
    header,
    // A redirect would carry the run token to another address.
    redirect: 'manual',
    async renew(waitMs = 0) {
      await sleep(waitMs);
      current = undefined;
      await header();
      return true;
    },
    async end() {
      current = undefined;
      for (const token of issued.splice(0)) {
        // The token expires by itself, so a failure here changes nothing for the run.
        await fetch(url, {
          method: 'DELETE',
          headers: { 'X-API-Key': token },
          redirect: 'error',
          signal: AbortSignal.timeout(10_000),
        }).catch(() => {});
      }
    },
  };
}
