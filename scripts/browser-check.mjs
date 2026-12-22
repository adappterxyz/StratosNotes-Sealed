// Drive the built app in a headless browser with a test wallet (a key file standing in for MetaMask):
// issue a note, subscribe an encrypted amount, open your own figures, get refused on someone else's, read the
// public cover answer and (on the hosted site) live prices and the replay on history.
//   node scripts/browser-check.mjs [url]   (default: the local preview server)
import { createRequire } from 'node:module';
import { account, pub, wallet } from './lib.mjs';
const { chromium } = createRequire(import.meta.url)('/root/Apps/notes-markets/robinhood/node_modules/playwright');

const url = process.argv[2] ?? 'http://127.0.0.1:4179/';
const me = account(process.env.AS ?? 'investor1');
const signer = wallet(me);
const out = process.env.SHOTS ?? '/data/sealed/shots';

const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
page.on('pageerror', (e) => console.log('PAGE ERROR', String(e).slice(0, 300)));
page.on('console', (m) => { if (m.type() === 'error') console.log('console.error', m.text().slice(0, 300)); });
await page.exposeFunction('__wallet', async (method, params) => {
  if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [me.address];
  if (method === 'eth_chainId') return '0x61';
  if (method === 'wallet_switchEthereumChain' || method === 'wallet_addEthereumChain') return null;
  if (method === 'eth_sendTransaction') { const t = params[0]; return signer.sendTransaction({ to: t.to, data: t.data, value: t.value ? BigInt(t.value) : undefined }); }
  if (method === 'eth_signTypedData_v4') { const d = JSON.parse(params[1]); return me.signTypedData({ domain: d.domain, types: Object.fromEntries(Object.entries(d.types).filter(([k]) => k !== 'EIP712Domain')), primaryType: d.primaryType, message: d.message }); }
  if (method === 'personal_sign') return me.signMessage({ message: { raw: params[0] } });
  return pub.request({ method, params });
});
await page.addInitScript(() => { window.ethereum = { request: ({ method, params }) => window.__wallet(method, params ?? []), on() {}, removeListener() {} }; });

const step = async (name, fn) => { const t = Date.now(); try { await fn(); console.log(`PASS  ${name}  (${((Date.now() - t) / 1000).toFixed(1)} s)`); return true; } catch (e) { console.log(`FAIL  ${name}  ${String(e.message).split('\n')[0].slice(0, 200)}`); await page.screenshot({ path: `${out}/fail.png`, fullPage: true }); return false; } };
let ok = true;
await page.goto(url, { waitUntil: 'load' });
ok &&= await step('page loads and lists notes', async () => { await page.getByRole('heading', { name: 'Structured notes on stock tokens, with a sealed book.' }).waitFor(); await page.locator('.card').first().waitFor({ timeout: 30000 }); });
await page.screenshot({ path: `${out}/1-public.png`, fullPage: true });
ok &&= await step('wallet connects', async () => { await page.getByRole('button', { name: 'Connect wallet' }).click(); await page.locator('.addr').waitFor({ timeout: 20000 }); });
if (process.env.ISSUE !== '0') {
  ok &&= await step('issue a note from the form', async () => { await page.getByRole('button', { name: 'Issue note' }).click(); await page.getByText('Note issued.').waitFor({ timeout: 90000 }); });
  ok &&= await step('subscribe an encrypted amount (encrypted in the browser)', async () => {
    if (await page.getByRole('button', { name: 'Allow', exact: true }).count()) { await page.getByRole('button', { name: 'Allow', exact: true }).click(); await page.getByText('Allowed').waitFor({ timeout: 90000 }); }
    await page.getByLabel('Amount to subscribe').fill('50');
    await page.getByRole('button', { name: 'Subscribe', exact: true }).click();
    await page.getByText('Subscribed. The amount was encrypted').waitFor({ timeout: 240000 });
  });
  ok &&= await step('own figures open: holding 50.00', async () => { await page.locator('tr.me').getByRole('button', { name: 'Reveal' }).click(); await page.locator('tr.me .fig.open').first().waitFor({ timeout: 120000 }); const v = await page.locator('tr.me .fig.open').first().innerText(); if (v !== '50.00') throw new Error(`holding shows ${v}`); });
  ok &&= await step('wallet balance opens', async () => { await page.locator('.inline').first().getByRole('button', { name: 'Reveal' }).click(); await page.locator('.inline .fig.open').first().waitFor({ timeout: 120000 }); });
  await page.screenshot({ path: `${out}/2-investor.png`, fullPage: true });
}
ok &&= await step('someone else\'s figures are refused', async () => {
  const cards = page.locator('.card'); await cards.nth((await cards.count()) - 1).click(); // note 0: investors are other wallets (or this one, with a second investor)
  const other = page.locator('table.holders tbody tr:not(.me)').first();
  await other.getByRole('button', { name: 'Reveal' }).click();
  await other.locator('.fig.refused').first().waitFor({ timeout: 120000 });
});
ok &&= await step('the public cover answer can be read', async () => {
  await page.getByRole('button', { name: /Read answer of/ }).click();
  await page.locator('.cover .yes, .cover .no').waitFor({ timeout: 120000 });
  console.log('      cover answer:', await page.locator('.cover .yes, .cover .no').innerText());
});
if (process.env.MARKET === '1') {
  ok &&= await step('live Atlas prices show', async () => { await page.locator('table.book').first().locator('tbody tr').first().locator('td').nth(2).filter({ hasText: /\d+\.\d\d/ }).waitFor({ timeout: 30000 }); });
  ok &&= await step('replay on history shows a result', async () => { await page.getByRole('button', { name: 'Replay these terms on history' }).click(); await page.locator('main .bt').waitFor({ timeout: 30000 }); console.log('      ', (await page.locator('main .bt dl').innerText()).replace(/\n/g, ' ')); });
}
await page.screenshot({ path: `${out}/3-refused.png`, fullPage: true });
await browser.close();
console.log(ok ? 'browser check passed' : 'browser check FAILED');
process.exit(ok ? 0 : 1);
