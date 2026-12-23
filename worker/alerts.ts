// Email alerts, the Worker's side: it keeps each wallet's email address and sends the emails. It never sees an
// encrypted amount. The amounts in an email are read by the alert service (alerts/run.mjs), which holds the key the
// issuer named on the note; that service knows wallets, not email addresses. Each side holds half.
import { verifyMessage } from 'viem';

export interface EmailBinding {
  send(m: { to: string; from: { email: string; name?: string }; subject: string; html: string; text: string }): Promise<{ messageId?: string } | void>;
}
export interface KV {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
  list(options: { prefix: string; cursor?: string }): Promise<{ keys: Array<{ name: string }>; list_complete: boolean; cursor?: string }>;
}
export interface AlertsEnv {
  ALERTS?: KV;
  EMAIL?: EmailBinding;
  ALERTS_SECRET?: string;
  EMAIL_FROM?: string;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
const isAddress = (v: unknown): v is `0x${string}` => typeof v === 'string' && /^0x[0-9a-fA-F]{40}$/.test(v);
const isEmail = (v: unknown): v is string => typeof v === 'string' && v.length <= 200 && /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(v);
export const maskEmail = (email: string): string => email.replace(/^(.).*(@.*)$/, '$1…$2');

/** The text a wallet signs to set (or, with an empty email, remove) its alert address. */
export const registrationMessage = (address: string, email: string, issuedAt: number): string =>
  `bnb.notes.markets email alerts\n${email ? `Send payment alerts for ${address.toLowerCase()} to ${email}` : `Stop payment alerts for ${address.toLowerCase()}`}\nSigned at ${issuedAt}`;

function sameSecret(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function sendEmail(env: AlertsEnv, to: string, subject: string, text: string): Promise<void> {
  if (!env.EMAIL) throw new Error('email sending is not set up on this site');
  const html = `<div style="font:15px/1.5 system-ui,sans-serif;color:#111;max-width:520px">${text
    .split('\n\n')
    .map((p) => `<p>${p.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/\n/g, '<br>')}</p>`)
    .join('')}</div>`;
  await env.EMAIL.send({ to, from: { email: env.EMAIL_FROM ?? 'alerts@notes.markets', name: 'notes.markets' }, subject, html, text });
}

export async function handleAlerts(request: Request, env: AlertsEnv, url: URL, now = Math.floor(Date.now() / 1000)): Promise<Response> {
  if (!env.ALERTS) return json({ error: 'alerts are not set up on this site' }, 503);
  const kv = env.ALERTS;

  // Is this wallet registered? (the address is public; the email comes back masked)
  if (url.pathname === '/api/alerts' && request.method === 'GET') {
    const address = url.searchParams.get('address');
    if (!isAddress(address)) return json({ error: 'address?' }, 400);
    const stored = await kv.get(`email:${address.toLowerCase()}`);
    return json({ registered: !!stored, email: stored ? maskEmail(JSON.parse(stored).email) : null, sending: !!env.EMAIL });
  }

  // Set or remove a wallet's alert address, signed by that wallet.
  if (url.pathname === '/api/alerts' && request.method === 'POST') {
    const body = (await request.json().catch(() => null)) as { address?: string; email?: string; issuedAt?: number; signature?: string } | null;
    if (!body || !isAddress(body.address) || typeof body.signature !== 'string' || typeof body.issuedAt !== 'number') return json({ error: 'address, email, issuedAt and signature are required' }, 400);
    const email = (body.email ?? '').trim();
    if (email && !isEmail(email)) return json({ error: 'That does not look like an email address.' }, 400);
    if (Math.abs(now - body.issuedAt) > 600) return json({ error: 'The signature is too old; sign again.' }, 400);
    const ok = await verifyMessage({ address: body.address, message: registrationMessage(body.address, email, body.issuedAt), signature: body.signature as `0x${string}` }).catch(() => false);
    if (!ok) return json({ error: 'The signature does not match this wallet.' }, 401);
    const key = `email:${body.address.toLowerCase()}`;
    if (!email) {
      await kv.delete(key);
      return json({ registered: false });
    }
    await kv.put(key, JSON.stringify({ email, at: now }));
    let sent = true;
    try {
      await sendEmail(env, email, 'Payment alerts are on', `Payment alerts for wallet ${body.address} on bnb.notes.markets will be sent to this address.\n\nThey are sent for notes whose issuer named the site's alert service, which is then allowed to read your holding and payments on that note so the emails can state the amounts.\n\nTo stop them, open the site with this wallet and remove the address.`);
    } catch {
      sent = false;
    }
    return json({ registered: true, email: maskEmail(email), confirmationSent: sent });
  }

  // The alert service: which wallets are registered, and "send this wallet this email" (once per key).
  if (url.pathname === '/internal/alerts' && request.method === 'POST') {
    const given = request.headers.get('X-Alerts-Secret') ?? '';
    if (!env.ALERTS_SECRET || !sameSecret(given, env.ALERTS_SECRET)) return json({ error: 'forbidden' }, 403);
    const body = (await request.json().catch(() => null)) as { op?: string; address?: string; key?: string; subject?: string; text?: string } | null;
    if (body?.op === 'list') {
      const addresses: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await kv.list({ prefix: 'email:', cursor });
        addresses.push(...page.keys.map((k) => k.name.slice(6)));
        cursor = page.list_complete ? undefined : page.cursor;
      } while (cursor);
      return json({ addresses });
    }
    if (body?.op === 'send') {
      if (!isAddress(body.address) || !body.key || !body.subject || !body.text) return json({ error: 'address, key, subject and text are required' }, 400);
      const stored = await kv.get(`email:${body.address.toLowerCase()}`);
      if (!stored) return json({ sent: false, reason: 'not registered' });
      if (await kv.get(`sent:${body.key}`)) return json({ sent: false, reason: 'already sent' });
      try {
        await sendEmail(env, JSON.parse(stored).email, body.subject, body.text);
      } catch (e) {
        return json({ sent: false, reason: (e as Error).message.slice(0, 200) }, 502);
      }
      await kv.put(`sent:${body.key}`, String(now), { expirationTtl: 90 * 86400 });
      return json({ sent: true });
    }
    return json({ error: 'op?' }, 400);
  }
  return json({ error: 'Not found' }, 404);
}
