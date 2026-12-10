import { createVerify, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FcmSender } from './fcm.sender';

describe('FcmSender', () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const received: { auth?: string; body: { message: { token: string; notification: unknown; data: Record<string, string> } } }[] = [];
  let tokenCalls = 0;
  let server: Server;
  let base = '';
  let keyFile = '';

  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fcm-'));
    keyFile = join(dir, 'sa.json');
    writeFileSync(keyFile, JSON.stringify({
      type: 'service_account', project_id: 'demo-project', client_email: 'push@demo-project.iam.gserviceaccount.com',
      private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    }));
    server = createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        res.setHeader('content-type', 'application/json');
        if (req.url === '/token') {
          tokenCalls++;
          const jwt = new URLSearchParams(raw).get('assertion')!;
          const [h, p, sig] = jwt.split('.');
          const valid = createVerify('RSA-SHA256').update(`${h}.${p}`).verify(publicKey, Buffer.from(sig, 'base64url'));
          const claims = JSON.parse(Buffer.from(p, 'base64url').toString());
          if (!valid || claims.scope !== 'https://www.googleapis.com/auth/firebase.messaging') { res.statusCode = 400; return res.end('{}'); }
          return res.end(JSON.stringify({ access_token: 'access-1', expires_in: 3600 }));
        }
        expect(req.url).toBe('/v1/projects/demo-project/messages:send');
        const body = JSON.parse(raw);
        received.push({ auth: req.headers.authorization, body });
        const token = body.message.token as string;
        if (token === 'dead') { res.statusCode = 404; return res.end(JSON.stringify({ error: { status: 'NOT_FOUND', details: [{ errorCode: 'UNREGISTERED' }] } })); }
        if (token === 'busy') { res.statusCode = 503; return res.end(JSON.stringify({ error: { status: 'UNAVAILABLE' } })); }
        res.end(JSON.stringify({ name: 'projects/demo-project/messages/1' }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it('signs in with the service account once and sends each message', async () => {
    const sender = new FcmSender(keyFile, { fcm: base, token: `${base}/token` });
    expect(sender.projectId).toBe('demo-project');
    const out = await sender.send([
      { to: 'good', title: 'Leave', body: 'Approved', data: { leave_request_id: 'x', count: 2, skip: null } },
      { to: 'dead', title: 't', body: 'b' },
      { to: 'busy', title: 't', body: 'b' },
    ]);
    expect(out).toEqual(['ok', 'drop', 'retry']);
    expect(tokenCalls).toBe(1);
    const good = received.find((r) => r.body.message.token === 'good')!;
    expect(good.auth).toBe('Bearer access-1');
    expect(good.body.message.notification).toEqual({ title: 'Leave', body: 'Approved' });
    expect(good.body.message.data).toEqual({ leave_request_id: 'x', count: '2' }); // FCM data values must be strings
  });

  it('refuses a file that is not a service-account key', () => {
    const bad = join(mkdtempSync(join(tmpdir(), 'fcm-')), 'x.json');
    writeFileSync(bad, JSON.stringify({ project_info: { project_id: 'demo' } })); // google-services.json by mistake
    expect(() => new FcmSender(bad)).toThrow(/not a Firebase service-account key/);
  });
});
