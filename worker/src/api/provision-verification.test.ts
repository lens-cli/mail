import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleApi } from './router';
import { handleProvisionRequest, handleProvisionVerify } from './provision';
import { DISPOSABLE_EMAIL_ERROR, SUSPENDED_EMAIL_ERROR } from '../lib/email-rules';
import { hashKey } from '../lib/auth';
import type { Env } from '../types';

function fakeProvisionEnv() {
  const mailboxes: {
    id: string;
    address: string;
    display_name: string | null;
    domain: string;
    verified_email: string | null;
    mailbox_type: string;
    status: string;
  }[] = [];
  const codes: {
    id: string;
    email: string;
    name: string;
    display_name: string | null;
    code_hash: string;
    attempts: number;
    expires_at: string;
  }[] = [];
  const apiKeys: { id: string; mailbox_id: string; key_hash: string; key_prefix: string }[] = [];
  const rateLimits = new Map<string, { count: number; expires_at: string }>();

  const db = {
    prepare(sql: string) {
      return {
        bind(...args: any[]) {
          return {
            sql,
            args,
            first: async () => {
              if (sql.includes('SELECT id FROM mailboxes WHERE address = ?')) {
                return mailboxes.find((mailbox) => mailbox.address === args[0]) || null;
              }
              if (sql.includes('SELECT id, status FROM mailboxes WHERE verified_email = ?')) {
                return mailboxes.find((mailbox) => mailbox.verified_email === args[0]) || null;
              }
              if (sql.includes('SELECT expires_at FROM rate_limits')) {
                const row = rateLimits.get(args[0]);
                return row ? { expires_at: row.expires_at } : null;
              }
              if (sql.includes('FROM mail_provision_codes WHERE email = ?')) {
                const row = [...codes].reverse().find((entry) => entry.email === args[0]);
                return row
                  ? { ...row, valid: new Date(row.expires_at).getTime() > Date.now() ? 1 : 0 }
                  : null;
              }
              return null;
            },
            all: async () => {
              if (sql.includes("lower(verified_email) LIKE '%@gmail.com'")) {
                return {
                  results: mailboxes.filter(
                    (mailbox) =>
                      mailbox.verified_email &&
                      /@(gmail|googlemail)\.com$/i.test(mailbox.verified_email),
                  ),
                };
              }
              return { results: [] };
            },
            run: async () => {
              if (sql.includes('INSERT OR IGNORE INTO rate_limits')) {
                if (rateLimits.has(args[0])) return { meta: { changes: 0 } };
                rateLimits.set(args[0], { count: 1, expires_at: args[2] });
                return { meta: { changes: 1 } };
              }
              if (sql.includes('UPDATE rate_limits SET count = count + 1')) {
                const row = rateLimits.get(args[0]);
                if (!row || row.expires_at <= args[1] || row.count >= args[2]) return { meta: { changes: 0 } };
                row.count += 1;
                return { meta: { changes: 1 } };
              }
              if (sql.includes('UPDATE rate_limits SET count = 1')) {
                return { meta: { changes: 0 } };
              }
              if (sql.includes('DELETE FROM mail_provision_codes WHERE email = ?')) {
                for (let i = codes.length - 1; i >= 0; i--) {
                  if (codes[i].email === args[0]) codes.splice(i, 1);
                }
                return { meta: { changes: 1 } };
              }
              if (sql.includes('DELETE FROM mail_provision_codes WHERE id = ?')) {
                for (let i = codes.length - 1; i >= 0; i--) {
                  if (codes[i].id === args[0]) codes.splice(i, 1);
                }
                return { meta: { changes: 1 } };
              }
              if (sql.includes('INSERT INTO mail_provision_codes')) {
                codes.push({
                  id: String(args[0]),
                  email: String(args[1]),
                  name: String(args[2]),
                  display_name: (args[3] as string | null) || null,
                  code_hash: String(args[4]),
                  attempts: 0,
                  expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
                });
                return { meta: { changes: 1 } };
              }
              if (sql.includes('UPDATE mail_provision_codes SET attempts = attempts + 1')) {
                const row = codes.find((entry) => entry.id === args[0]);
                if (row) row.attempts += 1;
                return { meta: { changes: row ? 1 : 0 } };
              }
              if (sql.includes('INSERT INTO mailboxes')) {
                if (mailboxes.some((mailbox) => mailbox.address === args[1])) {
                  throw new Error('UNIQUE constraint failed: mailboxes.address');
                }
                if (args[4] && mailboxes.some((mailbox) => mailbox.verified_email === args[4])) {
                  throw new Error('UNIQUE constraint failed: mailboxes.verified_email');
                }
                mailboxes.push({
                  id: String(args[0]),
                  address: String(args[1]),
                  display_name: (args[2] as string | null) || null,
                  domain: String(args[3]),
                  verified_email: (args[4] as string | null) || null,
                  mailbox_type: 'persistent',
                  status: 'active',
                });
                return { meta: { changes: 1 } };
              }
              if (sql.includes('INSERT INTO api_keys')) {
                apiKeys.push({
                  id: String(args[0]),
                  mailbox_id: String(args[1]),
                  key_hash: String(args[2]),
                  key_prefix: String(args[3]),
                });
                return { meta: { changes: 1 } };
              }
              return { meta: { changes: 1 } };
            },
          };
        },
      };
    },
    batch: async (statements: { run: () => Promise<unknown> }[]) =>
      Promise.all(statements.map((statement) => statement.run())),
  };

  const env = {
    DB: db,
    DOMAIN: 'lenscli.com',
    SEND_DOMAIN: 'lenscli.com',
    ZEPTOMAIL_TOKEN: 'token',
    ADMIN_KEY: 'lma_admin',
    MAIL_BUCKET: {
      get: async (key: string) =>
        key === 'data/disposable_email_domains.txt'
          ? { text: async () => 'mailinator.com\nprimitive.email\ntempmail.org\ntempmail.gg\nduck.com\n' }
          : null,
    },
  } as unknown as Env;

  return { env, mailboxes, codes, apiKeys, rateLimits };
}

function post(path: string, body: unknown, ip = '198.51.100.7') {
  return new Request(`https://api.lenscli.com${path}`, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: {
      'Content-Type': 'application/json',
      'CF-Connecting-IP': ip,
    },
  });
}

function sentCode(fetchMock: ReturnType<typeof vi.fn>) {
  const payload = JSON.parse(String(fetchMock.mock.calls[0][1].body));
  return payload.textbody.match(/create [^:]+: (\d{6})\./)[1] as string;
}

describe('verified persistent provisioning', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('emails a verification code and stores the pending name without creating a mailbox', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const { env, codes, mailboxes } = fakeProvisionEnv();

    const response = await handleProvisionRequest(
      post('/api/v1/mail/provision/request', {
        name: 'Build.Agent',
        email: 'Owner@Example.com',
        displayName: 'Build Agent',
      }),
      env,
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      data: { sent: true, email: 'owner@example.com', address: 'build.agent@lenscli.com' },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(String(fetchMock.mock.calls[0][1].body));
    expect(payload.from).toEqual({ address: 'no-reply@lenscli.com', name: 'Lens Mail' });
    expect(payload.subject).toBe('Your Lens Mail verification code');
    expect(payload.to).toEqual([{ email_address: { address: 'owner@example.com' } }]);
    expect(payload.textbody).toContain('build.agent@lenscli.com');
    expect(payload.textbody).toMatch(/\b\d{6}\b/);
    expect(mailboxes).toEqual([]);
    expect(codes).toHaveLength(1);
    expect(codes[0]).toMatchObject({
      email: 'owner@example.com',
      name: 'build.agent',
      display_name: 'Build Agent',
      attempts: 0,
    });
  });

  it('creates the mailbox and API key only after the correct code is verified', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const { env, codes, mailboxes, apiKeys } = fakeProvisionEnv();

    await handleProvisionRequest(
      post('/api/v1/mail/provision/request', {
        name: 'build-agent',
        email: 'owner@example.com',
        displayName: 'Build Agent',
      }),
      env,
    );
    const code = sentCode(fetchMock);

    const response = await handleProvisionVerify(
      post('/api/v1/mail/provision/verify', { email: 'owner@example.com', code }),
      env,
    );

    expect(response.status).toBe(201);
    const body = await response.json() as { data: { address: string; apiKey: string; mailboxId: string; verifiedEmail: string; displayName: string } };
    expect(body.data).toMatchObject({
      address: 'build-agent@lenscli.com',
      mailboxId: expect.any(String),
      verifiedEmail: 'owner@example.com',
      displayName: 'Build Agent',
    });
    expect(body.data.apiKey).toMatch(/^lm_[0-9a-f]{48}$/);
    expect(mailboxes).toEqual([
      expect.objectContaining({
        id: body.data.mailboxId,
        address: 'build-agent@lenscli.com',
        display_name: 'Build Agent',
        verified_email: 'owner@example.com',
      }),
    ]);
    expect(apiKeys).toEqual([
      expect.objectContaining({ mailbox_id: body.data.mailboxId }),
    ]);
    expect(codes).toEqual([]);
  });

  it('serves the request and verify flow through public API routes', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const { env, mailboxes } = fakeProvisionEnv();

    const requested = await handleApi(
      post('/api/v1/mail/provision/request', { name: 'routed-agent', email: 'owner@example.com' }),
      env,
      {} as ExecutionContext,
    );
    expect(requested.status).toBe(200);
    const code = sentCode(fetchMock);
    const verified = await handleApi(
      post('/api/v1/mail/provision/verify', { email: 'owner@example.com', code }),
      env,
      {} as ExecutionContext,
    );
    expect(verified.status).toBe(201);
    expect(mailboxes).toHaveLength(1);
  });

  it('rejects a wrong code, increments attempts, and locks out repeated failures', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const { env, codes, mailboxes } = fakeProvisionEnv();

    await handleProvisionRequest(
      post('/api/v1/mail/provision/request', { name: 'agent', email: 'owner@example.com' }),
      env,
    );
    const code = sentCode(fetchMock);
    const wrongCode = code === '000000' ? '000001' : '000000';

    const wrong = await handleProvisionVerify(
      post('/api/v1/mail/provision/verify', { email: 'owner@example.com', code: wrongCode }),
      env,
    );
    expect(wrong.status).toBe(400);
    expect(codes[0].attempts).toBe(1);

    codes[0].attempts = 5;
    const locked = await handleProvisionVerify(
      post('/api/v1/mail/provision/verify', { email: 'owner@example.com', code }),
      env,
    );
    expect(locked.status).toBe(400);
    await expect(locked.json()).resolves.toMatchObject({ error: 'Too many attempts. Request a new code.' });
    expect(codes).toEqual([]);
    expect(mailboxes).toEqual([]);
  });

  it('rejects expired codes without creating a mailbox', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const { env, codes, mailboxes } = fakeProvisionEnv();

    await handleProvisionRequest(
      post('/api/v1/mail/provision/request', { name: 'agent', email: 'owner@example.com' }),
      env,
    );
    const code = sentCode(fetchMock);
    codes[0].expires_at = new Date(Date.now() - 60_000).toISOString();

    const response = await handleProvisionVerify(
      post('/api/v1/mail/provision/verify', { email: 'owner@example.com', code }),
      env,
    );
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: 'Invalid or expired code' });
    expect(mailboxes).toEqual([]);
  });

  it('rejects invalid, reserved, taken, or unsafe requests without sending email', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { env, codes, mailboxes } = fakeProvisionEnv();
    mailboxes.push({
      id: 'existing',
      address: 'existing@lenscli.com',
      display_name: null,
      domain: 'lenscli.com',
      verified_email: 'owner@example.com',
      mailbox_type: 'persistent',
      status: 'active',
    });

    const cases: { body: Record<string, unknown>; error: string }[] = [
      { body: { name: 'sales', email: 'owner@example.com' }, error: 'Could not provision mailbox' },
      { body: { name: 'existing', email: 'owner@example.com' }, error: 'Could not provision mailbox' },
      { body: { name: 'agent', email: 'not-an-email' }, error: 'Valid email required' },
      {
        body: { name: 'agent', email: 'owner@example.com', displayName: 'Bad\r\nBcc: x@example.com' },
        error: 'Display name contains invalid control characters',
      },
    ];

    for (const testCase of cases) {
      const response = await handleProvisionRequest(
        post('/api/v1/mail/provision/request', testCase.body),
        env,
      );
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({ error: testCase.error });
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(codes).toEqual([]);
  });

  it('deletes the pending code when the name is taken before verification', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const { env, codes, mailboxes, apiKeys } = fakeProvisionEnv();

    await handleProvisionRequest(
      post('/api/v1/mail/provision/request', { name: 'agent', email: 'owner@example.com' }),
      env,
    );
    const code = sentCode(fetchMock);
    mailboxes.push({
      id: 'taken',
      address: 'agent@lenscli.com',
      display_name: null,
      domain: 'lenscli.com',
      verified_email: null,
      mailbox_type: 'persistent',
      status: 'active',
    });

    const response = await handleProvisionVerify(
      post('/api/v1/mail/provision/verify', { email: 'owner@example.com', code }),
      env,
    );
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: 'Could not provision mailbox' });
    expect(codes).toEqual([]);
    expect(apiKeys).toEqual([]);
  });

  it('returns 502 and clears the pending code when email delivery fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('nope', { status: 500 })));
    const { env, codes, mailboxes } = fakeProvisionEnv();

    const response = await handleProvisionRequest(
      post('/api/v1/mail/provision/request', { name: 'agent', email: 'owner@example.com' }),
      env,
    );
    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toMatchObject({ error: 'Could not send verification code' });
    expect(codes).toEqual([]);
    expect(mailboxes).toEqual([]);
  });

  it('rejects a provision request when the email verified another mailbox', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const { env, mailboxes, codes } = fakeProvisionEnv();
    mailboxes.push({
      id: 'existing',
      address: 'first@lenscli.com',
      display_name: null,
      domain: 'lenscli.com',
      verified_email: 'owner@example.com',
      mailbox_type: 'persistent',
      status: 'active',
    });

    const response = await handleProvisionRequest(
      post('/api/v1/mail/provision/request', { name: 'second', email: 'owner@example.com' }),
      env,
    );
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: 'Could not provision mailbox' });
    expect(codes).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects verification when the email verified another mailbox', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const { env, codes, apiKeys, mailboxes } = fakeProvisionEnv();

    await handleProvisionRequest(
      post('/api/v1/mail/provision/request', { name: 'second', email: 'owner@example.com' }),
      env,
    );
    const code = sentCode(fetchMock);
    mailboxes.push({
      id: 'existing',
      address: 'first@lenscli.com',
      display_name: null,
      domain: 'lenscli.com',
      verified_email: 'owner@example.com',
      mailbox_type: 'persistent',
      status: 'active',
    });

    const response = await handleProvisionVerify(
      post('/api/v1/mail/provision/verify', { email: 'owner@example.com', code }),
      env,
    );
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: 'Could not provision mailbox' });
    expect(codes).toEqual([]);
    expect(apiKeys).toEqual([]);
  });

  it('rate limits verification emails per address across IPs', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const { env } = fakeProvisionEnv();

    const statuses = [];
    for (let i = 0; i < 4; i++) {
      const response = await handleProvisionRequest(
        post('/api/v1/mail/provision/request', { name: 'agent', email: 'owner@example.com' }, `198.51.100.${i + 1}`),
        env,
      );
      statuses.push(response.status);
    }
    expect(statuses).toEqual([200, 200, 200, 429]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('rejects a suspended email with a specific message and sends no code', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { env, codes, mailboxes } = fakeProvisionEnv();
    mailboxes.push({
      id: 'blocked',
      address: 'first@lenscli.com',
      display_name: null,
      domain: 'lenscli.com',
      verified_email: 'blocked@example.com',
      mailbox_type: 'persistent',
      status: 'suspended',
    });

    const response = await handleProvisionRequest(
      post('/api/v1/mail/provision/request', { name: 'second', email: 'blocked@example.com' }),
      env,
    );
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: SUSPENDED_EMAIL_ERROR });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(codes).toEqual([]);
  });

  it('rejects Gmail aliases of a suspended email', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { env, mailboxes } = fakeProvisionEnv();
    mailboxes.push({
      id: 'blocked',
      address: 'first@lenscli.com',
      display_name: null,
      domain: 'lenscli.com',
      verified_email: 'blocked.user@gmail.com',
      mailbox_type: 'persistent',
      status: 'suspended',
    });

    for (const email of ['blocked.user+again@gmail.com', 'blockeduser@googlemail.com']) {
      const response = await handleProvisionRequest(
        post('/api/v1/mail/provision/request', { name: 'second', email }),
        env,
      );
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({ error: SUSPENDED_EMAIL_ERROR });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects verification when the email became suspended and deletes the code', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const { env, codes, apiKeys, mailboxes } = fakeProvisionEnv();

    await handleProvisionRequest(
      post('/api/v1/mail/provision/request', { name: 'second', email: 'owner@example.com' }),
      env,
    );
    const code = sentCode(fetchMock);
    mailboxes.push({
      id: 'blocked',
      address: 'first@lenscli.com',
      display_name: null,
      domain: 'lenscli.com',
      verified_email: 'owner@example.com',
      mailbox_type: 'persistent',
      status: 'suspended',
    });

    const response = await handleProvisionVerify(
      post('/api/v1/mail/provision/verify', { email: 'owner@example.com', code }),
      env,
    );
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: SUSPENDED_EMAIL_ERROR });
    expect(codes).toEqual([]);
    expect(apiKeys).toEqual([]);
  });

  it('rejects disposable email domains at request and verify', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { env, codes, apiKeys, mailboxes } = fakeProvisionEnv();

    for (const email of ['lm-79b692@pale-cliff.primitive.email', 'owner@sub.mailinator.com']) {
      const response = await handleProvisionRequest(
        post('/api/v1/mail/provision/request', { name: 'agent', email }),
        env,
      );
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({ error: DISPOSABLE_EMAIL_ERROR });
    }
    expect(fetchMock).not.toHaveBeenCalled();

    const code = '123456';
    codes.push({
      id: 'pending',
      email: 'owner@mailinator.com',
      name: 'agent',
      display_name: null,
      code_hash: await hashKey(code),
      attempts: 0,
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    });
    const verified = await handleProvisionVerify(
      post('/api/v1/mail/provision/verify', { email: 'owner@mailinator.com', code }),
      env,
    );
    expect(verified.status).toBe(400);
    await expect(verified.json()).resolves.toMatchObject({ error: DISPOSABLE_EMAIL_ERROR });
    expect(codes).toEqual([]);
    expect(apiKeys).toEqual([]);
    expect(mailboxes).toEqual([]);
  });
});
