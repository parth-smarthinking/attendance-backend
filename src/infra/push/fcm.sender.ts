import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Logger } from '@nestjs/common';

interface ServiceAccount { project_id: string; client_email: string; private_key: string; token_uri?: string }

export interface FcmMessage { to: string; title: string; body: string; data?: Record<string, unknown> }
/** ok: delivered to FCM; retry: try again later; drop: the token is dead (app uninstalled or token invalid) */
export type FcmOutcome = 'ok' | 'retry' | 'drop';

const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const CONCURRENCY = 10;
const b64url = (v: Buffer | string) => Buffer.from(v).toString('base64url');

/**
 * Firebase Cloud Messaging, HTTP v1 API. Signs in with the service account (OAuth2 JWT bearer grant, RS256 via
 * node:crypto, no SDK) and caches the access token until shortly before it expires.
 */
export class FcmSender {
  private readonly logger = new Logger('FcmSender');
  private readonly account: ServiceAccount;
  private token?: { value: string; expiresAt: number };
  private pending?: Promise<string>;

  /** `urls` only for tests: a fake FCM / token endpoint. */
  constructor(path: string, private readonly urls: { fcm?: string; token?: string } = {}) {
    const account = JSON.parse(readFileSync(path, 'utf8')) as Partial<ServiceAccount> & { type?: string };
    if (account.type !== 'service_account' || !account.project_id || !account.client_email || !account.private_key) {
      throw new Error(`${path} is not a Firebase service-account key`);
    }
    this.account = account as ServiceAccount;
  }

  get projectId() { return this.account.project_id; }

  async send(messages: FcmMessage[]): Promise<FcmOutcome[]> {
    const out: FcmOutcome[] = new Array(messages.length);
    let next = 0;
    const worker = async () => {
      while (next < messages.length) {
        const i = next++;
        out[i] = await this.sendOne(messages[i]);
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, messages.length) }, worker));
    return out;
  }

  private async sendOne(m: FcmMessage): Promise<FcmOutcome> {
    let access: string;
    try {
      access = await this.accessToken();
    } catch (err) {
      this.logger.error({ err }, 'Could not sign in to Firebase with the service account');
      return 'retry';
    }
    const data = Object.fromEntries(Object.entries(m.data ?? {}).filter(([, v]) => v !== undefined && v !== null)
      .map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
    let res: Response;
    try {
      res = await fetch(`${this.urls.fcm ?? 'https://fcm.googleapis.com'}/v1/projects/${this.account.project_id}/messages:send`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${access}` },
        body: JSON.stringify({ message: {
          token: m.to,
          notification: { title: m.title, body: m.body },
          data,
          android: { priority: 'HIGH', notification: { sound: 'default', channel_id: 'default' } },
          apns: { payload: { aps: { sound: 'default' } } },
        } }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      this.logger.warn({ err }, 'FCM request failed');
      return 'retry';
    }
    if (res.ok) return 'ok';
    const body = await res.json().catch(() => ({})) as { error?: { status?: string; details?: { errorCode?: string }[] } };
    const code = body.error?.details?.find((d) => d.errorCode)?.errorCode ?? body.error?.status ?? `HTTP_${res.status}`;
    if (res.status === 401) this.token = undefined;
    if (code === 'UNREGISTERED' || code === 'SENDER_ID_MISMATCH' || (code === 'INVALID_ARGUMENT' && res.status === 400)) return 'drop';
    this.logger.warn({ code, status: res.status }, 'FCM could not deliver a push');
    return res.status === 429 || res.status >= 500 || res.status === 401 ? 'retry' : 'drop';
  }

  private accessToken(): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now() + 60_000) return Promise.resolve(this.token.value);
    // parallel sends share one sign-in
    this.pending ??= this.signIn().finally(() => { this.pending = undefined; });
    return this.pending;
  }

  private async signIn(): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    const tokenUri = this.urls.token ?? this.account.token_uri ?? 'https://oauth2.googleapis.com/token';
    const unsigned = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64url(JSON.stringify({
      iss: this.account.client_email, scope: SCOPE, aud: tokenUri, iat: now, exp: now + 3600,
    }))}`;
    const signature = createSign('RSA-SHA256').update(unsigned).sign(this.account.private_key);
    const res = await fetch(tokenUri, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${b64url(signature)}` }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`Google token endpoint answered HTTP ${res.status}`);
    const json = await res.json() as { access_token: string; expires_in: number };
    this.token = { value: json.access_token, expiresAt: Date.now() + json.expires_in * 1000 };
    return json.access_token;
  }
}
