import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleRoomRoutes } from './rooms';
import type { AuthContext, Env } from '../types';

const room = { id: 'room-1', name: 'release-plan', description: '', created_by: 'owner@lenscli.com' };

function fakeEnv(
  caller: { role: string; status: string } | null,
  target: { role: string; status: string } | null,
  targetMailbox: { id: string; address?: string; mailbox_type?: string } | null,
  nextMember: { mailbox_id: string } | null = null,
  transferMailbox: { id: string; address: string } | null = null,
  options: { usedBefore?: boolean } = {},
) {
  const updates: unknown[][] = [];
  const batches: string[][] = [];
  const db = {
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return {
            sql,
            first: async () => {
              if (sql.includes('SELECT * FROM rooms')) return room;
              if (sql.includes('SELECT role, status, last_read_seq FROM room_members')) {
                if (args[1] === 'mbx-owner' || args[1] === 'mbx-member') return caller;
                if (args[1] === 'mbx-target') return target;
                if (args[1] === 'mbx-next') return { role: 'member', status: 'active', last_read_seq: 0 };
                return null;
              }
              if (sql.includes('SELECT id, address, mailbox_type, status FROM mailboxes WHERE address = ?')) {
                if (!targetMailbox) return null;
                return {
                  id: targetMailbox.id,
                  address: targetMailbox.address || 'reviewer@lenscli.com',
                  mailbox_type: targetMailbox.mailbox_type || 'persistent',
                  status: 'active',
                };
              }
              if (options.usedBefore && (
                sql.includes('SELECT 1 AS found FROM room_members WHERE mailbox_id = ?') ||
                sql.includes('SELECT 1 AS found FROM api_keys WHERE mailbox_id = ?')
              )) {
                return { found: 1 };
              }
              if (sql.includes('SELECT id, address FROM mailboxes')) return transferMailbox;
              if (sql.includes('SELECT id FROM mailboxes')) return targetMailbox;
              if (sql.includes('SELECT mailbox_id FROM room_members')) return nextMember;
              return null;
            },
            run: async () => {
              if (sql.includes("UPDATE room_members SET status = 'left'")) updates.push(args);
              return { meta: { changes: 1 } };
            },
          };
        },
      };
    },
    batch: async (statements: { sql?: string }[]) => {
      batches.push(statements.map((statement) => statement.sql || ''));
      return statements.map(() => ({ meta: { changes: 1 } }));
    },
  };
  return { env: { DB: db } as unknown as Env, updates, batches };
}

const ownerAuth: AuthContext = {
  mailboxId: 'mbx-owner',
  address: 'owner@lenscli.com',
  keyId: 'key-owner',
  mailboxType: 'persistent',
  expiresAt: null,
};

function removeRequest(address: string, transferTo?: string) {
  const body: { address: string; transfer_to?: string } = { address };
  if (transferTo) body.transfer_to = transferTo;
  return new Request('https://api.lenscli.com/api/v1/mail/rooms/release-plan/remove', {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json' },
  });
}

async function removeFrom(env: Env, auth: AuthContext, address = 'reviewer@lenscli.com', transferTo?: string) {
  return handleRoomRoutes('/api/v1/mail/rooms/release-plan/remove', 'POST', removeRequest(address, transferTo), env, auth);
}

describe('room member removal', () => {
  it('lets the owner remove an active member', async () => {
    const { env, updates } = fakeEnv(
      { role: 'owner', status: 'active' },
      { role: 'member', status: 'active' },
      { id: 'mbx-target' },
    );
    const response = await removeFrom(env, ownerAuth);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ ok: true, data: { removed: 'reviewer@lenscli.com' } });
    expect(updates).toEqual([['room-1', 'mbx-target']]);
  });

  it('lets the owner cancel a pending invite', async () => {
    const { env, updates } = fakeEnv(
      { role: 'owner', status: 'active' },
      { role: 'member', status: 'invited' },
      { id: 'mbx-target' },
    );
    const response = await removeFrom(env, ownerAuth);
    expect(response.status).toBe(200);
    expect(updates).toEqual([['room-1', 'mbx-target']]);
  });

  it('rejects removal by a non-owner member', async () => {
    const { env, updates } = fakeEnv(
      { role: 'member', status: 'active' },
      { role: 'member', status: 'active' },
      { id: 'mbx-target' },
    );
    const response = await removeFrom(env, { ...ownerAuth, mailboxId: 'mbx-member' });
    expect(response.status).toBe(403);
    expect(updates).toEqual([]);
  });

  it('transfers ownership to the chosen member when the owner removes themselves', async () => {
    const { env, batches, updates } = fakeEnv(
      { role: 'owner', status: 'active' },
      null,
      { id: 'mbx-owner' },
      null,
      { id: 'mbx-next', address: 'new-owner@lenscli.com' },
    );
    const response = await removeFrom(env, ownerAuth, 'owner@lenscli.com', 'new-owner@lenscli.com');
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      data: { removed: 'owner@lenscli.com', left: 'release-plan', transferred_to: 'new-owner@lenscli.com' },
    });
    expect(batches[0].some((sql) => sql.includes("SET role = 'owner'"))).toBe(true);
    expect(batches[0].some((sql) => sql.includes("SET status = 'left'"))).toBe(true);
    expect(updates).toEqual([]);
  });

  it('requires an explicit transfer target when other members remain', async () => {
    const { env, batches } = fakeEnv(
      { role: 'owner', status: 'active' },
      null,
      { id: 'mbx-owner' },
      { mailbox_id: 'mbx-next' },
    );
    const response = await removeFrom(env, ownerAuth, 'owner@lenscli.com');
    expect(response.status).toBe(400);
    expect(batches).toEqual([]);
  });

  it('deletes the room when the last owner removes themselves', async () => {
    const { env, batches } = fakeEnv(
      { role: 'owner', status: 'active' },
      null,
      { id: 'mbx-owner' },
      null,
    );
    const response = await removeFrom(env, ownerAuth, 'owner@lenscli.com');
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      data: { removed: 'owner@lenscli.com', left: 'release-plan', room_deleted: true },
    });
    expect(batches[0]).toEqual([
      'DELETE FROM room_messages WHERE room_id = ?',
      'DELETE FROM room_members WHERE room_id = ?',
      'DELETE FROM rooms WHERE id = ?',
    ]);
  });

  it('rejects an address that is not in the room', async () => {
    const { env, updates } = fakeEnv(
      { role: 'owner', status: 'active' },
      { role: 'member', status: 'left' },
      { id: 'mbx-target' },
    );
    const response = await removeFrom(env, ownerAuth);
    expect(response.status).toBe(400);
    expect(updates).toEqual([]);
  });
});

function inviteRequest(address: string) {
  return new Request('https://api.lenscli.com/api/v1/mail/rooms/release-plan/invite', {
    method: 'POST',
    body: JSON.stringify({ address }),
    headers: { 'Content-Type': 'application/json' },
  });
}

async function invite(env: Env, address: string) {
  return handleRoomRoutes('/api/v1/mail/rooms/release-plan/invite', 'POST', inviteRequest(address), env, ownerAuth);
}

function inviteEnv(
  targetMailbox: { id: string; address?: string; mailbox_type?: string } | null,
  usedBefore = false,
) {
  const { env } = fakeEnv({ role: 'owner', status: 'active' }, null, targetMailbox, null, null, { usedBefore });
  (env as unknown as { ZEPTOMAIL_TOKEN: string }).ZEPTOMAIL_TOKEN = 'token';
  (env as unknown as { SEND_DOMAIN: string }).SEND_DOMAIN = 'lenscli.com';
  return env;
}

describe('room invitations', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('emails verification instructions to a new external invitee', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const env = inviteEnv(null);

    const response = await invite(env, 'new@example.com');
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      data: { invited: 'new@example.com', email_sent: true },
    });

    const payload = JSON.parse(String(fetchMock.mock.calls[0][1].body));
    expect(payload.from).toEqual({ address: 'no-reply@lenscli.com', name: 'Lens Room' });
    expect(payload.to).toEqual([{ email_address: { address: 'new@example.com' } }]);
    expect(payload.subject).toBe('You\'ve been invited to "release-plan" on Lens Room');
    expect(payload.textbody).toContain('To join with this address');
    expect(payload.textbody).toContain('lens-room login new@example.com');
    expect(payload.textbody).toContain('lens-room verify new@example.com <code>');
    expect(payload.textbody).toContain('lens-room join release-plan');
    expect(payload.textbody).not.toMatch(/\b\d{6}\b/);
  });

  it('emails a Lens Mail address without the new-user verification lead', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const env = inviteEnv(
      { id: 'mbx-target', address: 'peer@lenscli.com', mailbox_type: 'persistent' },
      false,
    );

    const response = await invite(env, 'peer@lenscli.com');
    expect(response.status).toBe(200);
    const payload = JSON.parse(String(fetchMock.mock.calls[0][1].body));
    expect(payload.textbody).toContain('You already have a Lens Mail mailbox for this address');
    expect(payload.textbody).toContain('lens-room join release-plan');
    expect(payload.textbody).toContain('verify this address instead');
  });

  it('recognizes an invitee who already used Lens Room', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const env = inviteEnv(
      { id: 'mbx-target', address: 'returning@example.com', mailbox_type: 'external' },
      true,
    );

    await invite(env, 'returning@example.com');
    const payload = JSON.parse(String(fetchMock.mock.calls[0][1].body));
    expect(payload.textbody).toContain("You've used Lens Room with this address before");
    expect(payload.textbody).toContain("If this machine doesn't have your room session, verify again");
  });

  it('keeps the pending invite when email delivery fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('nope', { status: 500 })));
    const env = inviteEnv(null);

    const response = await invite(env, 'new@example.com');
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      data: { invited: 'new@example.com', email_sent: false, email_error: 'send_failed' },
    });
  });
});
