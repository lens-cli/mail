import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleRoomOtpRequest, handleRoomOtpVerify, normalizeRoomEmail } from './room-auth';
import type { Env } from '../types';

function fakeEnv() {
  const mailboxes: { id: string; address: string; mailbox_type: string; status: string }[] = [];
  const codes: { id: string; email: string; code_hash: string; attempts: number; expires_at: string; created_at: string }[] = [];
  const apiKeys: { mailbox_id: string; label: string; revoked_at: string | null; key_hash: string }[] = [];
  const rateLimits = new Map<string, { count: number; expires_at: string }>();

  const db = {
    prepare(sql: string) {
      return {
        bind(...args: any[]) {
          const statement = {
            sql,
            args,
            first: async () => {
              if (sql.includes('SELECT expires_at FROM rate_limits')) {
                const row = rateLimits.get(args[0]);
                return row ? { expires_at: row.expires_at } : null;
              }
              if (sql.includes('FROM room_otp_codes WHERE email = ?')) {
                const row = [...codes].reverse().find((entry) => entry.email === args[0]);
                return row ? { ...row, valid: new Date(row.expires_at).getTime() > Date.now() ? 1 : 0 } : null;
              }
              if (sql.includes('SELECT id, address, mailbox_type, status FROM mailboxes WHERE address = ?')) {
                return mailboxes.find((entry) => entry.address === args[0]) || null;
              }
              return null;
            },
            run: async () => {
              if (sql.includes('INSERT OR IGNORE INTO rate_limits')) {
                if (rateLimits.has(args[0])) return { meta: { changes: 0 } };
                rateLimits.set(args[0], { count: 1, expires_at: args[2] });
                return { meta: { changes: 1 } };
              }
              if (sql.includes("UPDATE rate_limits SET count = count + 1")) {
                const row = rateLimits.get(args[0]);
                if (!row || row.expires_at <= args[1] || row.count >= args[2]) return { meta: { changes: 0 } };
                row.count += 1;
                return { meta: { changes: 1 } };
              }
              if (sql.includes('DELETE FROM room_otp_codes WHERE email = ?')) {
                for (let i = codes.length - 1; i >= 0; i--) if (codes[i].email === args[0]) codes.splice(i, 1);
                return { meta: { changes: 1 } };
              }
              if (sql.includes('INSERT INTO room_otp_codes')) {
                codes.push({
                  id: String(args[0]),
                  email: String(args[1]),
                  code_hash: String(args[2]),
                  attempts: 0,
                  expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
                  created_at: new Date().toISOString(),
                });
                return { meta: { changes: 1 } };
              }
              if (sql.includes('UPDATE room_otp_codes SET attempts = attempts + 1')) {
                const row = codes.find((entry) => entry.id === args[0]);
                if (row) row.attempts += 1;
                return { meta: { changes: row ? 1 : 0 } };
              }
              if (sql.includes('INSERT INTO mailboxes')) {
                if (mailboxes.some((entry) => entry.address === args[1])) throw new Error('UNIQUE constraint failed');
                mailboxes.push({ id: String(args[0]), address: String(args[1]), mailbox_type: 'external', status: 'active' });
                return { meta: { changes: 1 } };
              }
              if (sql.includes('UPDATE api_keys SET revoked_at')) {
                for (const key of apiKeys) if (key.mailbox_id === args[0]) key.revoked_at = new Date().toISOString();
                return { meta: { changes: 1 } };
              }
              if (sql.includes('INSERT INTO api_keys')) {
                apiKeys.push({ mailbox_id: String(args[1]), key_hash: String(args[2]), label: String(args[4]), revoked_at: null });
                return { meta: { changes: 1 } };
              }
              return { meta: { changes: 0 } };
            },
          };
          return statement;
        },
      };
    },
    batch: async (statements: { run: () => Promise<unknown> }[]) => Promise.all(statements.map((statement) => statement.run())),
  };

  return { env: { DB: db, ZEPTOMAIL_TOKEN: 'token', SEND_DOMAIN: 'lenscli.com' } as unknown as Env, mailboxes, codes, apiKeys };
}

function post(path: string, body: unknown) {
  return new Request(`https://api.lenscli.com${path}`, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json' },
  });
}

function sentCode(fetchMock: ReturnType<typeof vi.fn>) {
  const payload = JSON.parse(String(fetchMock.mock.calls[0][1].body));
  return payload.textbody.match(/\b(\d{6})\b/)[1] as string;
}

describe('room email OTP login', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('normalizes valid email addresses and rejects malformed ones', () => {
    expect(normalizeRoomEmail(' Alice@Example.COM ')).toBe('alice@example.com');
    expect(normalizeRoomEmail('not-an-email')).toBeNull();
    expect(normalizeRoomEmail('a@b')).toBeNull();
  });

  it('sends a 6-digit code and creates a room key after verification', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const { env, mailboxes, codes, apiKeys } = fakeEnv();

    const requested = await handleRoomOtpRequest(post('/api/v1/mail/rooms/auth/request', { email: 'Alice@Example.com' }), env);
    expect(requested.status).toBe(200);
    const requestBody = JSON.parse(String(fetchMock.mock.calls[0][1].body));
    expect(requestBody.subject).toBe('Your Lens Room verification code');
    expect(requestBody.textbody).toContain("Here's your Lens Room verification code");
    expect(requestBody.to[0].email_address.address).toBe('alice@example.com');
    expect(codes).toHaveLength(1);

    const code = sentCode(fetchMock);
    const verified = await handleRoomOtpVerify(post('/api/v1/mail/rooms/auth/verify', { email: 'alice@example.com', code }), env);
    expect(verified.status).toBe(200);
    const payload = await verified.json() as { data: { address: string; apiKey: string } };
    expect(payload.data.address).toBe('alice@example.com');
    expect(payload.data.apiKey).toMatch(/^lm_[0-9a-f]{48}$/);
    expect(mailboxes).toEqual([{ id: expect.any(String), address: 'alice@example.com', mailbox_type: 'external', status: 'active' }]);
    expect(codes).toHaveLength(0);
    expect(apiKeys[0]).toMatchObject({ mailbox_id: mailboxes[0].id, label: 'room-login', revoked_at: null });
  });

  it('rejects a wrong code and increments attempts', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const { env, codes } = fakeEnv();
    await handleRoomOtpRequest(post('/api/v1/mail/rooms/auth/request', { email: 'alice@example.com' }), env);

    const wrong = await handleRoomOtpVerify(post('/api/v1/mail/rooms/auth/verify', { email: 'alice@example.com', code: '000000' }), env);
    expect(wrong.status).toBe(400);
    expect(codes[0].attempts).toBe(1);
  });

  it('rejects malformed request bodies without sending mail', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { env } = fakeEnv();
    const response = await handleRoomOtpRequest(post('/api/v1/mail/rooms/auth/request', { email: 'nope' }), env);
    expect(response.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
