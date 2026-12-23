// Drive the built app in a headless browser with a test wallet (a key file standing in for MetaMask):
// issue a note, subscribe an encrypted amount, open your own figures, get refused on someone else's, ask and
// answer a public margin test (MARGIN_NOTE=<id>) and (on the hosted site) live prices and the replay on history.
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
    const invest = page.locator('.panel').first(); if (await invest.getByRole('button', { name: 'Allow', exact: true }).count()) { await invest.getByRole('button', { name: 'Allow', exact: true }).click(); await invest.getByText('Allowed').waitFor({ timeout: 90000 }); }
    await page.getByLabel('Amount to subscribe').fill('50');
    await page.getByRole('button', { name: 'Subscribe', exact: true }).click();
    await page.getByText('Subscribed. The amount was encrypted').waitFor({ timeout: 240000 });
  });
  ok &&= await step('own figures open: holding 50.00', async () => { await page.locator('tr.me').getByRole('button', { name: 'Reveal' }).click(); await page.locator('tr.me .fig.open').first().waitFor({ timeout: 120000 }); const v = await page.locator('tr.me .fig.open').first().innerText(); if (v !== '50.00') throw new Error(`holding shows ${v}`); });
  ok &&= await step('wallet balance opens', async () => { await page.locator('.inline').first().getByRole('button', { name: 'Reveal' }).click(); await page.locator('.inline .fig.open').first().waitFor({ timeout: 120000 }); });
  ok &&= await step('sealed pool: buy the stock token with 20 USDC', async () => {
    await page.getByLabel('USDC to spend').fill('20');
    await page.getByRole('button', { name: /^Buy c/ }).click();
    await page.getByText('Swapped USDC for').waitFor({ timeout: 300000 });
  });
  ok &&= await step('sizing guidance from the real market shows', async () => { await page.getByText('Guidance from the real tokens’ market').waitFor({ timeout: 20000 }); });
  await page.screenshot({ path: `${out}/2-investor.png`, fullPage: true });
}
ok &&= await step('someone else\'s figures are refused', async () => {
  await page.locator('.card', { hasText: `Note ${process.env.OTHER_NOTE ?? 0} ·` }).click(); // a note whose investors include another wallet
  const other = page.locator('table.holders tbody tr:not(.me)').first();
  await other.getByRole('button', { name: 'Reveal' }).click();
  await other.locator('.fig.refused').first().waitFor({ timeout: 120000 });
});
// On a running note that requires collateral: ask the margin test, then post its answer. The answer and its proof
// come from Zama's key service to the browser; the contract checks the proof.
if (process.env.MARGIN_NOTE) {
  ok &&= await step('margin test: asked and answered from the browser, proof checked on-chain', async () => {
    await page.locator('.card', { hasText: `Note ${process.env.MARGIN_NOTE} ·` }).click();
    const box = page.locator('.cover', { hasText: 'Margin · public' });
    if (!(await box.getByRole('button', { name: /Post the answer/ }).count())) { await box.getByRole('button', { name: 'Ask now' }).click(); await page.getByText('Asked. The answer can be posted').waitFor({ timeout: 120000 }); }
    await box.getByRole('button', { name: /Post the answer/ }).click();
    await page.getByText('Answer posted.').waitFor({ timeout: 180000 });
    console.log('      ', (await box.locator('b').innerText()));
  });
}
if (process.env.MARKET === '1') {
  ok &&= await step('live Atlas prices show', async () => { await page.locator('table.book').first().locator('tbody tr').first().locator('td').nth(2).filter({ hasText: /\d+\.\d\d/ }).waitFor({ timeout: 30000 }); });
  ok &&= await step('replay on history shows a result', async () => { await page.getByRole('button', { name: 'Replay these terms on history' }).click(); await page.locator('main .bt').waitFor({ timeout: 30000 }); console.log('      ', (await page.locator('main .bt dl').innerText()).replace(/\n/g, ' ')); });
}
await page.screenshot({ path: `${out}/3-refused.png`, fullPage: true });
await browser.close();
console.log(ok ? 'browser check passed' : 'browser check FAILED');
process.exit(ok ? 0 : 1);
