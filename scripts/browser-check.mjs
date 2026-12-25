// Drive the built app in a headless browser with a test wallet (a key file standing in for MetaMask):
// issue a note, subscribe an encrypted amount, open your own figures, get refused on someone else's, ask and
// answer a public margin test (MARGIN_NOTE=<id>) and (MARKET=1) the replay on history.
//   node scripts/browser-check.mjs [url]   (default: the local preview server)
import { createRequire } from 'node:module';
import { account, pub, wallet } from './lib.mjs';
const { chromium } = createRequire(import.meta.url)('/root/Apps/notes-markets/robinhood/node_modules/playwright');

const url = process.argv[2] ?? 'http://127.0.0.1:4179/';
const me = account(process.env.AS ?? 'investor1');
const out = process.env.SHOTS ?? '/data/sealed/shots';

const browser = await chromium.launch();
/** A page whose wallet is the given key file (standing in for MetaMask). */
async function pageFor(acct) {
  const signer = wallet(acct);
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
  page.on('response', (r) => { if (r.status() >= 500) console.log('HTTP', r.status(), r.url().slice(0, 160)); });
  page.on('pageerror', (e) => console.log('PAGE ERROR', String(e).slice(0, 300)));
  page.on('console', (m) => { if (m.type() === 'error') console.log('console.error', m.text().slice(0, 300)); });
  await page.exposeFunction('__wallet', async (method, params) => {
    if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [acct.address];
    if (method === 'eth_chainId') return '0x61';
    if (method === 'wallet_switchEthereumChain' || method === 'wallet_addEthereumChain') return null;
    if (method === 'eth_sendTransaction') { const t = params[0]; return signer.sendTransaction({ to: t.to, data: t.data, value: t.value ? BigInt(t.value) : undefined }); }
    if (method === 'eth_signTypedData_v4') { const d = JSON.parse(params[1]); return acct.signTypedData({ domain: d.domain, types: Object.fromEntries(Object.entries(d.types).filter(([k]) => k !== 'EIP712Domain')), primaryType: d.primaryType, message: d.message }); }
    if (method === 'personal_sign') return acct.signMessage({ message: { raw: params[0] } });
    return pub.request({ method, params });
  });
  await page.addInitScript(() => { window.ethereum = { request: ({ method, params }) => window.__wallet(method, params ?? []), on() {}, removeListener() {} }; });
  return page;
}
const connect = async (pg) => { await pg.locator('.appbar').getByRole('button', { name: 'Connect Wallet' }).click(); await pg.locator('.addr').waitFor({ timeout: 20000 }); };
const page = await pageFor(me);

const step = async (name, fn) => { const t = Date.now(); try { await fn(); console.log(`PASS  ${name}  (${((Date.now() - t) / 1000).toFixed(1)} s)`); return true; } catch (e) { console.log(`FAIL  ${name}  ${String(e.message).split('\n')[0].slice(0, 200)}`); await page.screenshot({ path: `${out}/fail.png`, fullPage: true }); return false; } };
let ok = true;
const said = (text, timeout = 240000) => page.getByText(text).first().waitFor({ timeout });
const openNote = async (id) => { await page.evaluate((h) => { location.hash = h; }, `/note/${id}`); await page.locator('.hero h1').waitFor({ timeout: 30000 }); };
await page.goto(url, { waitUntil: 'load' });
ok &&= await step('marketplace loads and lists notes', async () => { await page.getByRole('heading', { name: 'Notes', exact: true }).waitFor(); await page.locator('.note-card').first().waitFor({ timeout: 30000 }); });
await page.screenshot({ path: `${out}/1-public.png`, fullPage: true });
ok &&= await step('wallet connects', async () => { await connect(page); });
if (process.env.ISSUE !== '0') {
  let issued;
  ok &&= await step('the issuer issues a note from the steps (opens its page)', async () => {
    const ip = await pageFor(account(process.env.ISSUER ?? 'deployer'));
    await ip.goto(`${url}#/issue`, { waitUntil: 'load' }); await connect(ip);
    await ip.getByText('Guidance from the real tokens’ market').waitFor({ timeout: 20000 });
    await ip.getByRole('button', { name: 'Issue note' }).click(); await ip.locator('.hero h1').waitFor({ timeout: 120000 });
    issued = Number(new URL(ip.url()).hash.split('/').pop());
    await ip.getByText('You issued this note').waitFor({ timeout: 20000 });
    await ip.context().close();
  });
  ok &&= await step('the investor opens the new note', async () => { await openNote(issued); await page.getByLabel('Amount to buy').waitFor({ timeout: 20000 }); });
  ok &&= await step('buy an encrypted amount (allowed and encrypted in the browser)', async () => {
    await page.getByLabel('Amount to buy').fill('50');
    await page.getByRole('button', { name: 'Buy', exact: true }).click();
    await said('Bought.');
  });
  ok &&= await step('own figures open: holding 50.00', async () => { await page.getByRole('button', { name: 'Reveal my figures' }).click(); await page.locator('.position .fig.open').first().waitFor({ timeout: 120000 }); const v = await page.locator('tr.me .fig.open').first().innerText(); if (v !== '50.00') throw new Error(`holding shows ${v}`); });
  await page.screenshot({ path: `${out}/2-investor.png`, fullPage: true });
  ok &&= await step('wallet balance opens (portfolio)', async () => { await page.evaluate(() => { location.hash = '/portfolio'; }); await page.locator('.rows .fig.sealed').first().getByRole('button', { name: 'Reveal' }).click(); await page.locator('.rows .fig.open').first().waitFor({ timeout: 120000 }); });
  ok &&= await step('sealed pool: buy the stock token with 20 USDC (swap)', async () => {
    await page.evaluate(() => { location.hash = '/swap'; });
    await page.getByLabel('USDC to spend').fill('20');
    await page.getByRole('button', { name: /^Buy c/ }).click();
    await said('Swapped USDC for', 300000);
  });
  ok &&= await step('alert address status shows (alerts)', async () => { await page.evaluate(() => { location.hash = '/alerts'; }); await page.getByLabel('Email address for alerts').waitFor({ timeout: 20000 }); });
}
ok &&= await step('someone else\'s figures are refused', async () => {
  await openNote(process.env.OTHER_NOTE ?? 0); // a note whose investors include another wallet
  const other = page.locator('table.holders tbody tr:not(.me)').first();
  await other.getByRole('button', { name: 'Try to reveal' }).click();
  await other.locator('.fig.refused').first().waitFor({ timeout: 120000 });
});
// On a running note that requires collateral: ask the margin test, then post its answer. The answer and its proof
// come from Zama's key service to the browser; the contract checks the proof.
if (process.env.MARGIN_NOTE) {
  ok &&= await step('margin test: asked and answered from the browser, proof checked on-chain', async () => {
    await openNote(process.env.MARGIN_NOTE);
    const box = page.locator('.answer-row', { hasText: 'escrow cover' });
    if (!(await box.getByRole('button', { name: 'Post the answer' }).count())) { await box.getByRole('button', { name: 'Ask now' }).click(); await said('Asked. The answer can be posted', 120000); }
    await box.getByRole('button', { name: 'Post the answer' }).click();
    await said('Answer posted.', 180000);
    console.log('      ', (await box.locator('b').innerText()));
  });
}
if (process.env.MARKET === '1') {
  ok &&= await step('replay on history shows a result', async () => { await page.getByRole('tab', { name: 'How these terms would have done' }).click(); await page.getByText('Redeemed early').waitFor({ timeout: 30000 }); });
}
await page.screenshot({ path: `${out}/3-refused.png`, fullPage: true });
await browser.close();
console.log(ok ? 'browser check passed' : 'browser check FAILED');
process.exit(ok ? 0 : 1);
