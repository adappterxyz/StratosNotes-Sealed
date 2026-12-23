// node --test test/alerts.test.ts   — the Worker's alert endpoints against an in-memory store and mailbox.
import test from 'node:test';
import assert from 'node:assert/strict';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { handleAlerts, registrationMessage, type AlertsEnv, type KV } from '../worker/alerts.ts';

function memory(): KV & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    get: async (k) => data.get(k) ?? null,
    put: async (k, v) => void data.set(k, v),
    delete: async (k) => void data.delete(k),
    list: async ({ prefix }) => ({ keys: [...data.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }),
  };
}
const NOW = 1_800_000_000;
const call = (env: AlertsEnv, path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const url = new URL(`https://site${path}`);
  return handleAlerts(new Request(url, body ? { method: 'POST', body: JSON.stringify(body), headers } : {}), env, url, NOW).then(async (r) => ({ status: r.status, body: (await r.json()) as any }));
};

test('a wallet registers its email by signature; the alert service sends once per key and never sees the address', async () => {
  const sent: Array<{ to: string; subject: string; text: string }> = [];
  const env: AlertsEnv = { ALERTS: memory(), ALERTS_SECRET: 's3cret', EMAIL: { send: async (m) => void sent.push(m) } };
  const me = privateKeyToAccount(generatePrivateKey()), other = privateKeyToAccount(generatePrivateKey());
  const sign = (acct: typeof me, email: string, at = NOW) => acct.signMessage({ message: registrationMessage(me.address, email, at) });

  // Someone else's signature, a stale one and a bad address are refused.
  assert.equal((await call(env, '/api/alerts', { address: me.address, email: 'a@b.co', issuedAt: NOW, signature: await sign(other, 'a@b.co') })).status, 401);
  assert.equal((await call(env, '/api/alerts', { address: me.address, email: 'a@b.co', issuedAt: NOW - 3600, signature: await sign(me, 'a@b.co', NOW - 3600) })).status, 400);
  assert.equal((await call(env, '/api/alerts', { address: me.address, email: 'not-an-email', issuedAt: NOW, signature: await sign(me, 'not-an-email') })).status, 400);
  assert.equal(sent.length, 0);

  const ok = await call(env, '/api/alerts', { address: me.address, email: 'a@b.co', issuedAt: NOW, signature: await sign(me, 'a@b.co') });
  assert.deepEqual(ok.body, { registered: true, email: 'a…@b.co', confirmationSent: true });
  assert.equal(sent[0].subject, 'Payment alerts are on');
  assert.deepEqual((await call(env, `/api/alerts?address=${me.address}`)).body, { registered: true, email: 'a…@b.co', sending: true });

  // The alert service: needs the secret; learns wallets, not email addresses.
  assert.equal((await call(env, '/internal/alerts', { op: 'list' }, { 'X-Alerts-Secret': 'wrong!' })).status, 403);
  const auth = { 'X-Alerts-Secret': 's3cret' };
  assert.deepEqual((await call(env, '/internal/alerts', { op: 'list' }, auth)).body, { addresses: [me.address.toLowerCase()] });
  const email = { op: 'send', address: me.address, key: 'c:1:check2', subject: 'Coupon of 62.50 cUSDC', text: 'Your coupon is 62.50 cUSDC.' };
  assert.deepEqual((await call(env, '/internal/alerts', email, auth)).body, { sent: true });
  assert.deepEqual((await call(env, '/internal/alerts', email, auth)).body, { sent: false, reason: 'already sent' });
  assert.deepEqual((await call(env, '/internal/alerts', { ...email, address: other.address, key: 'c:1:x' }, auth)).body, { sent: false, reason: 'not registered' });
  assert.equal(sent.length, 2);
  assert.equal(sent[1].to, 'a@b.co');

  // Removal, signed by the wallet.
  assert.deepEqual((await call(env, '/api/alerts', { address: me.address, email: '', issuedAt: NOW, signature: await sign(me, '') })).body, { registered: false });
  assert.deepEqual((await call(env, '/internal/alerts', { op: 'list' }, auth)).body, { addresses: [] });
});
