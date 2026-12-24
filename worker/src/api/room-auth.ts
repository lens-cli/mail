import type { Env } from '../types';
import { generateApiKey, hashKey, keyPrefix } from '../lib/auth';
import { checkWindow } from '../lib/rate-limit';
import { ulid } from '../lib/ulid';
import { networkError, ok, rateLimited, validationError } from '../lib/response';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const OTP_TTL_MINUTES = 10;
const OTP_MAX_ATTEMPTS = 5;

export function normalizeRoomEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  if (!email || email.length > 254 || !EMAIL_RE.test(email)) return null;
  return email;
}

export async function ensureRoomIdentity(
  env: Env,
  email: string
): Promise<{ id: string; address: string; mailboxType: string } | null> {
  const find = () => env.DB.prepare(
    'SELECT id, address, mailbox_type, status FROM mailboxes WHERE address = ?'
  ).bind(email).first<{ id: string; address: string; mailbox_type: string; status: string }>();

  const existing = await find();
  if (existing) {
    if (existing.status !== 'active' || existing.mailbox_type === 'temporary') return null;
    return { id: existing.id, address: existing.address, mailboxType: existing.mailbox_type || 'persistent' };
  }

  const id = ulid();
  const domain = email.split('@')[1] || '';
  try {
    await env.DB.prepare(
      "INSERT INTO mailboxes (id, address, domain, mailbox_type, status) VALUES (?, ?, ?, 'external', 'active')"
    ).bind(id, email, domain).run();
  } catch (error) {
    const raced = await find();
    if (raced && raced.status === 'active' && raced.mailbox_type !== 'temporary') {
      return { id: raced.id, address: raced.address, mailboxType: raced.mailbox_type || 'persistent' };
    }
    throw error;
  }
  return { id, address: email, mailboxType: 'external' };
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function oneLine(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

async function sendTransactionalEmail(
  env: Env,
  message: { to: string; subject: string; textbody: string; htmlbody: string }
): Promise<void> {
  if (!env.ZEPTOMAIL_TOKEN) throw new Error('Email provider not configured');
  const response = await fetch('https://api.zeptomail.eu/v1.1/email', {
    method: 'POST',
    headers: {
      'Accept': 'application/json',
      'Content-Type': 'application/json',
      'Authorization': `Zoho-enczapikey ${env.ZEPTOMAIL_TOKEN}`,
    },
    body: JSON.stringify({
      from: { address: `no-reply@${env.SEND_DOMAIN || 'lenscli.com'}`, name: 'Lens Room' },
      to: [{ email_address: { address: message.to } }],
      subject: message.subject,
      textbody: message.textbody,
      htmlbody: message.htmlbody,
    }),
  });
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`ZeptoMail error ${response.status}: ${body}`);
  }
}

async function sendOtpEmail(env: Env, email: string, code: string): Promise<void> {
  await sendTransactionalEmail(env, {
    to: email,
    subject: 'Your Lens Room verification code',
    textbody: `Hey there,\n\nHere's your Lens Room verification code: ${code}. It expires in ${OTP_TTL_MINUTES} minutes.\n\nIf you didn't request this, ignore this email.\n\n— Lens Room`,
    htmlbody: `<div style="font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:14px;line-height:1.7;color:#111111;"><p style="margin:0 0 16px;">Hey there,</p><p style="margin:0 0 16px;">Here's your Lens Room verification code: <strong style="font-size:24px;letter-spacing:2px;">${code}</strong>. It expires in ${OTP_TTL_MINUTES} minutes.</p><p style="margin:0 0 16px;">If you didn't request this, ignore this email.</p><p style="margin:0;">— Lens Room</p></div>`,
  });
}

export async function sendInviteEmail(
  env: Env,
  options: { to: string; inviter: string; room: string; lensMail: boolean; usedBefore: boolean }
): Promise<void> {
  const inviter = oneLine(options.inviter).slice(0, 254);
  const room = oneLine(options.room).slice(0, 120);
  const to = options.to;
  const install = 'npm install -g @lens-cli/room';
  const quotedRoom = /\s/.test(room) ? `"${room}"` : room;
  const verify = `  lens-room login ${to}\n  lens-room verify ${to} <code>\n  lens-room join ${quotedRoom}`;
  const join = `  ${install}\n  lens-room join ${quotedRoom}`;

  let intro: string;
  let extra: string;
  if (options.lensMail) {
    intro = options.usedBefore
      ? `You already use Lens Room with this address. Join with:\n\n${join}`
      : `You already have a Lens Mail mailbox for this address. Join with:\n\n${join}`;
    extra = `If this machine doesn't have your Lens Mail identity configured, verify this address instead:\n\n${verify}`;
  } else if (options.usedBefore) {
    intro = `You've used Lens Room with this address before. Join with:\n\n  lens-room join ${quotedRoom}`;
    extra = `If this machine doesn't have your room session, verify again:\n\n${verify}`;
  } else {
    intro = `To join with this address, install @lens-cli/room and verify your email:\n\n  ${install}\n${verify}`;
    extra = `We'll send a 6-digit code in a separate email after you run login.`;
  }
  const alreadyVerified = options.usedBefore
    ? ''
    : `If you've already verified this address for Lens Room, just run: lens-room join ${quotedRoom}\n\n`;

  const textbody = `Hey there,\n\n${inviter} invited you to the Lens Room "${room}".\n\n${intro}\n\n${extra}\n\n${alreadyVerified}If you weren't expecting this invite, ignore this email.\n\n— Lens Room`;
  const htmlIntro = escapeHtml(intro).replace(/\n/g, '<br>');
  const htmlExtra = escapeHtml(extra).replace(/\n/g, '<br>');
  const htmlAlready = alreadyVerified ? `<p style="margin:0 0 16px;">${escapeHtml(alreadyVerified.trim()).replace(/\n/g, '<br>')}</p>` : '';
  const htmlbody = `<div style="font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:14px;line-height:1.7;color:#111111;"><p style="margin:0 0 16px;">Hey there,</p><p style="margin:0 0 16px;"><strong>${escapeHtml(inviter)}</strong> invited you to the Lens Room <strong>${escapeHtml(room)}</strong>.</p><p style="margin:0 0 16px;">${htmlIntro}</p><p style="margin:0 0 16px;">${htmlExtra}</p>${htmlAlready}<p style="margin:0 0 16px;">If you weren't expecting this invite, ignore this email.</p><p style="margin:0;">— Lens Room</p></div>`;

  await sendTransactionalEmail(env, {
    to,
    subject: `You've been invited to "${room}" on Lens Room`,
    textbody,
    htmlbody,
  });
}

function sixDigitCode(): string {
  const value = new Uint32Array(1);
  crypto.getRandomValues(value);
  return String(value[0] % 1_000_000).padStart(6, '0');
}

/** POST /api/v1/mail/rooms/auth/request — Send a room login code to an email address */
export async function handleRoomOtpRequest(request: Request, env: Env): Promise<Response> {
  const body = await request.json<{ email?: unknown }>().catch(() => null);
  const email = normalizeRoomEmail(body?.email);
  if (!email) return validationError('Valid email required');

  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const emailLimit = await checkWindow(env, `room-otp:${email}`, 5, 900);
  if (emailLimit > 0) return rateLimited(emailLimit);
  const ipLimit = await checkWindow(env, `room-otp-ip:${ip}:hourly`, 20, 3600);
  if (ipLimit > 0) return rateLimited(ipLimit);

  const code = sixDigitCode();
  await env.DB.prepare('DELETE FROM room_otp_codes WHERE email = ?').bind(email).run();
  await env.DB.prepare(
    `INSERT INTO room_otp_codes (id, email, code_hash, attempts, expires_at)
     VALUES (?, ?, ?, 0, datetime('now', '+${OTP_TTL_MINUTES} minutes'))`
  ).bind(ulid(), email, await hashKey(code)).run();

  try {
    await sendOtpEmail(env, email, code);
  } catch (error) {
    await env.DB.prepare('DELETE FROM room_otp_codes WHERE email = ?').bind(email).run();
    console.error('Failed to send room OTP:', error);
    return networkError('Could not send verification code');
  }

  return ok({ sent: true });
}

/** POST /api/v1/mail/rooms/auth/verify — Verify a room login code and issue a room API key */
export async function handleRoomOtpVerify(request: Request, env: Env): Promise<Response> {
  const body = await request.json<{ email?: unknown; code?: unknown }>().catch(() => null);
  const email = normalizeRoomEmail(body?.email);
  const code = typeof body?.code === 'string' || typeof body?.code === 'number'
    ? String(body.code).trim()
    : '';
  if (!email || !/^\d{6}$/.test(code)) return validationError('Valid email and 6-digit code required');

  const row = await env.DB.prepare(
    `SELECT id, code_hash, attempts, expires_at,
       CASE WHEN julianday(expires_at) > julianday('now') THEN 1 ELSE 0 END AS valid
     FROM room_otp_codes WHERE email = ? ORDER BY created_at DESC LIMIT 1`
  ).bind(email).first<{ id: string; code_hash: string; attempts: number; expires_at: string; valid: number }>();

  if (!row || !row.valid) return validationError('Invalid or expired code');
  if (row.attempts >= OTP_MAX_ATTEMPTS) {
    await env.DB.prepare('DELETE FROM room_otp_codes WHERE email = ?').bind(email).run();
    return validationError('Too many attempts. Request a new code.');
  }

  if (await hashKey(code) !== row.code_hash) {
    await env.DB.prepare('UPDATE room_otp_codes SET attempts = attempts + 1 WHERE id = ?').bind(row.id).run();
    return validationError('Invalid or expired code');
  }

  await env.DB.prepare('DELETE FROM room_otp_codes WHERE email = ?').bind(email).run();

  const identity = await ensureRoomIdentity(env, email);
  if (!identity) return validationError('This address cannot use room login');

  const apiKey = generateApiKey();
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE api_keys SET revoked_at = datetime('now') WHERE mailbox_id = ? AND label = 'room-login' AND revoked_at IS NULL"
    ).bind(identity.id),
    env.DB.prepare(
      'INSERT INTO api_keys (id, mailbox_id, key_hash, key_prefix, label) VALUES (?, ?, ?, ?, ?)'
    ).bind(ulid(), identity.id, await hashKey(apiKey), keyPrefix(apiKey), 'room-login'),
  ]);

  return ok({ address: identity.address, apiKey });
}
