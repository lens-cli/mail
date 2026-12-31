import type { Env } from '../types';

export const SUSPENDED_EMAIL_ERROR =
  "This email address belongs to a suspended Lens Mail mailbox and can't be used to verify another mailbox. Reply to abuse@lenscli.com if you think this is a mistake.";

export const DISPOSABLE_EMAIL_ERROR =
  'Disposable or temporary email addresses are not supported. Use a permanent email address.';

const DISPOSABLE_LIST_KEY = 'data/disposable_email_domains.txt';
const DISPOSABLE_CACHE_MS = 5 * 60 * 1000;
const DISPOSABLE_RETRY_MS = 30 * 1000;

const GMAIL_DOMAINS = new Set(['gmail.com', 'googlemail.com']);

let disposableDomains = new Set<string>();
let disposableLoadedAt = 0;
let disposableAttemptAt = 0;
let disposableLoad: Promise<void> | null = null;

function loadDisposableDomains(env: Env): Promise<void> {
  if (disposableLoad) return disposableLoad;
  disposableAttemptAt = Date.now();
  disposableLoad = (async () => {
    try {
      const object = await env.MAIL_BUCKET.get(DISPOSABLE_LIST_KEY);
      if (!object) {
        console.error('Disposable email domain list is missing from R2');
        return;
      }
      const text = await object.text();
      disposableDomains = new Set(
        text.split('\n').map((line) => line.trim()).filter(Boolean)
      );
      disposableLoadedAt = Date.now();
    } catch (error) {
      console.error('Failed to load disposable email domains:', error);
    } finally {
      disposableLoad = null;
    }
  })();
  return disposableLoad;
}

/** Gmail ignores dots and +suffixes, so aliases share one canonical mailbox. */
export function canonicalEmail(email: string): string {
  const lower = email.trim().toLowerCase();
  const at = lower.lastIndexOf('@');
  if (at === -1) return lower;
  const local = lower.slice(0, at);
  const domain = lower.slice(at + 1);
  if (!GMAIL_DOMAINS.has(domain)) return lower;
  const plus = local.indexOf('+');
  const base = plus === -1 ? local : local.slice(0, plus);
  return `${base.replace(/\./g, '')}@gmail.com`;
}

/** Parent domains from the full domain down to two labels, e.g. a.b.c -> a.b.c, b.c. */
export function parentDomains(email: string): string[] {
  const at = email.lastIndexOf('@');
  if (at === -1) return [];
  const labels = email.slice(at + 1).toLowerCase().split('.').filter(Boolean);
  const domains: string[] = [];
  for (let i = 0; i <= labels.length - 2; i++) {
    domains.push(labels.slice(i).join('.'));
  }
  return domains;
}

export async function isDisposableEmail(env: Env, email: string): Promise<boolean> {
  const now = Date.now();
  if (
    now - disposableLoadedAt > DISPOSABLE_CACHE_MS &&
    now - disposableAttemptAt > DISPOSABLE_RETRY_MS
  ) {
    await loadDisposableDomains(env);
  }
  return parentDomains(email).some((domain) => disposableDomains.has(domain));
}

/** Finds the mailbox whose verification email matches, including Gmail aliases. */
export async function findVerifiedMailbox(
  env: Env,
  email: string
): Promise<{ id: string; status: string } | null> {
  const exact = await env.DB.prepare(
    'SELECT id, status FROM mailboxes WHERE verified_email = ? LIMIT 1'
  ).bind(email).first<{ id: string; status: string }>();
  if (exact) return exact;

  const canonical = canonicalEmail(email);
  if (!canonical.endsWith('@gmail.com')) return null;

  const { results } = await env.DB.prepare(
    "SELECT id, status, verified_email FROM mailboxes WHERE lower(verified_email) LIKE '%@gmail.com' OR lower(verified_email) LIKE '%@googlemail.com'"
  ).bind().all<{ id: string; status: string; verified_email: string | null }>();
  for (const row of results || []) {
    if (row.verified_email && canonicalEmail(row.verified_email) === canonical) {
      return { id: row.id, status: row.status };
    }
  }
  return null;
}
