import type { Env } from '../types';

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function oneLine(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

export async function sendTransactionalEmail(
  env: Env,
  message: {
    to: string;
    subject: string;
    textbody: string;
    htmlbody: string;
    fromName?: string;
  }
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
      from: {
        address: `no-reply@${env.SEND_DOMAIN || 'lenscli.com'}`,
        name: message.fromName || 'Lens Mail',
      },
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
