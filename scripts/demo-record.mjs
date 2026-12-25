// Record the demo: one note taken through its whole life on the live site, as short captioned scenes
// (one video per scene, waits between scenes are off camera), then joined into one file.
//   node scripts/demo-record.mjs [url]          env: NOTE=<id> FROM=<scene number> to resume, OUT=<dir>
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { account, deployment, abi as loadAbi, pub, wallet, pause } from './lib.mjs';
const { chromium } = createRequire(import.meta.url)('/root/Apps/notes-markets/robinhood/node_modules/playwright');

const url = process.argv[2] ?? 'https://bnb.notes.markets/';
const at = (path) => `${url}#/${path}`;
const out = process.env.OUT ?? '/data/sealed/demo';
const from = Number(process.env.FROM ?? 1);
const SEALED = deployment().sealedNotes, abi = loadAbi();
const read = (functionName, args = []) => pub.readContract({ address: SEALED, abi, functionName, args });
fs.mkdirSync(out, { recursive: true });
const SIZE = { width: 1280, height: 720 };
const browser = await chromium.launch();
const skips = {};
let noteId = process.env.NOTE !== undefined ? Number(process.env.NOTE) : undefined;
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

async function scene(n, name, who, start, fn) {
  if (n < from) return;
  log(`scene ${n} ${name}: start`);
  const began = Date.now();
  const context = await browser.newContext({ viewport: SIZE, recordVideo: { dir: out, size: SIZE } });
  const page = await context.newPage();
  page.on('pageerror', (e) => log('PAGE ERROR', String(e).slice(0, 200)));
  if (who) {
    const me = account(who), signer = wallet(me);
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
  }
  await page.goto(at(start), { waitUntil: 'load' });
  await page.locator('.card').first().waitFor({ timeout: 30000 });
  await page.evaluate(() => {
    const c = document.createElement('div'); c.id = 'demo-cap';
    c.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:99999;background:rgba(10,10,10,.92);color:#fff;font:600 21px/1.35 system-ui,sans-serif;padding:14px 28px;text-align:center;min-height:30px';
    document.body.appendChild(c);
    const s = document.createElement('style'); s.textContent = '.demo-hl{outline:3px solid #f5a623!important;outline-offset:4px;border-radius:6px}'; document.head.appendChild(s);
  });
  skips[n] = (Date.now() - began) / 1000; // the page loading, before the caption bar is up: cut from the joined video
  const t = {
    page,
    cap: async (text, ms = 3200) => { await page.evaluate((x) => { document.getElementById('demo-cap').textContent = x; }, text); await page.waitForTimeout(ms); },
    focus: async (loc, ms = 1200) => {
      await page.evaluate(() => document.querySelectorAll('.demo-hl').forEach((e) => e.classList.remove('demo-hl')));
      await loc.first().evaluate((e) => { e.scrollIntoView({ block: 'center', behavior: 'smooth' }); e.classList.add('demo-hl'); });
      await page.waitForTimeout(ms);
    },
    said: (text, timeout = 240000) => page.getByText(text).first().waitFor({ timeout }),
    go: async (path) => { await page.evaluate((h) => { location.hash = h; }, `/${path}`); await page.waitForTimeout(1500); },
    connect: async () => { await page.locator('.appbar').getByRole('button', { name: 'Connect Wallet' }).click(); await page.locator('.addr').waitFor({ timeout: 20000 }); await page.waitForTimeout(800); },
    press: async (name, done, opts = {}) => { const b = page.getByRole('button', { name, exact: opts.exact ?? true }).first(); await t.focus(b, 900); await b.click(); if (done) await t.said(done); },
    action: page.locator('.action'),
  };
  let failed;
  try { await fn(t); } catch (e) { failed = e; log(`scene ${n} FAILED: ${String(e.message).split('\n')[0].slice(0, 200)}`); await page.screenshot({ path: `${out}/fail-${n}.png`, fullPage: true }).catch(() => {}); }
  await page.waitForTimeout(800);
  const video = page.video();
  await context.close();
  fs.renameSync(await video.path(), `${out}/${String(n).padStart(2, '0')}-${name}.webm`);
  log(`scene ${n} ${name}: ${failed ? 'FAILED' : 'done'}`);
  if (failed) { await browser.close(); process.exit(1); }
}

const until = async (what, test, everyMs = 10000, max = 120) => { log(`waiting: ${what}`); for (let i = 0; i < max; i++) { if (await test().catch(() => false)) return; await pause(everyMs); } throw new Error(`timed out waiting: ${what}`); };
const progress = async () => { const p = await read('progress', [BigInt(noteId)]); if (p.defaulted) { log('the note defaulted: stopping'); process.exit(1); } return p; };
const note = () => `note/${noteId}`;

// 1. What this is.
await scene(1, 'intro', null, '', async (t) => {
  await t.cap('You hold stock tokens and want liquidity without selling them.', 4000);
  await t.cap('A structured note does that: investors pay you cash today; you pledge the stock and pay them a coupon.', 5500);
  await t.focus(t.page.locator('.note-card').first());
  await t.cap('If the stock holds its level, investors are repaid in full. If it falls through the money-back line, they share the fall.', 5500);
  await t.focus(t.page.locator('.chip.seal').first());
  await t.cap('On a public chain, every investor’s position and payment would be visible to everyone. Here the book is sealed.', 5500);
  await t.focus(t.page.locator('h1'));
  await t.cap('notes.markets on BNB Chain, with Zama FHE: terms and prices are public, amounts are encrypted on-chain.', 5000);
  await t.cap('Each party can open only its own part. We will follow one note and show who can read what.', 4500);
});

// 2. The issuer issues a note.
await scene(2, 'issue', 'deployer', 'issue', async (t) => {
  await t.connect();
  await t.cap('The issuer, a holder of Tesla stock tokens, sets the terms in five steps. Terms are public, so anyone can check the rules.', 5000);
  await t.focus(t.page.locator('.step').nth(1));
  await t.cap('A 2.5% coupon at each check while Tesla holds 70% of its starting price. Money back above 60%.', 5000);
  await t.focus(t.page.locator('.step').nth(2));
  await t.cap('For this demo: two checks, five minutes apart.', 3000);
  await t.focus(t.page.locator('.step').nth(3));
  await t.cap('The issuer keeps escrow worth 50% of the amount sold and funds every payment before its date. Guidance comes from the real token’s market.', 5500);
  await t.focus(t.page.locator('.step').nth(4));
  await t.cap('Who can see what is part of the terms: amounts are always sealed; the issuer gets totals only.', 5000);
  noteId = Number(await read('noteCount'));
  await t.focus(t.page.locator('.review'));
  await t.cap('The review shows the note as investors will see it.', 3000);
  await t.page.getByRole('button', { name: 'Issue note' }).click();
  await t.said('Note issued.', 120000);
  await t.page.locator('.hero h1').waitFor({ timeout: 30000 });
  await t.page.evaluate(() => window.scrollTo({ top: 0, behavior: 'smooth' }));
  await t.cap(`Note ${noteId} is live and open to buy. Its terms are public; its book is sealed.`, 4500);
});
log(`note ${noteId}`);
fs.writeFileSync(`${out}/note.txt`, String(noteId));

// 3. The first investor buys.
await scene(3, 'buy', 'investor1', note(), async (t) => {
  await t.connect();
  await t.focus(t.action);
  await t.cap('An investor opens the note and takes some confidential test USDC.', 3000);
  await t.press(/Need test money/, '1,000 test USDC is in your wallet', { exact: false });
  await t.page.getByLabel('Amount to buy').fill('500');
  await t.focus(t.action);
  await t.cap('They buy 500. The amount is encrypted in the browser before it is sent.', 3500);
  await t.page.getByRole('button', { name: 'Buy', exact: true }).click();
  await t.said('Bought.');
  await t.focus(t.page.locator('table.holders'));
  await t.cap('Privacy for the investor: the chain shows that this wallet holds the note, but not how much.', 4500);
  await t.page.locator('tr.me').getByRole('button', { name: 'Reveal' }).click();
  await t.page.locator('tr.me .fig.open').first().waitFor({ timeout: 120000 });
  await t.cap('The investor signs with their wallet to open their own figure: 500.00. Nobody else can.', 5000);
  await t.go('alerts');
  await t.focus(t.page.locator('.card.narrow'));
  await t.cap('Payment emails state the amounts. The issuer named an alert service that may read each investor’s own figures, and nothing else.', 5500);
});

// 4. A second investor buys and cannot read the first one's size.
await scene(4, 'second-investor', 'investor2', note(), async (t) => {
  await t.connect();
  await t.cap('A second investor buys 300.', 2500);
  await t.press(/Need test money/, '1,000 test USDC is in your wallet', { exact: false });
  await t.page.getByLabel('Amount to buy').fill('300');
  await t.page.getByRole('button', { name: 'Buy', exact: true }).click();
  await t.said('Bought.');
  await t.focus(t.page.locator('table.holders'));
  await t.cap('They try to open the first investor’s holding…', 2500);
  const other = t.page.locator('table.holders tbody tr:not(.me)').first();
  await other.getByRole('button', { name: 'Try to reveal' }).click();
  await other.locator('.fig.refused').first().waitFor({ timeout: 120000 });
  await t.cap('…and Zama’s network refuses. Investors cannot see each other’s size: it is enforced by the network, not by this site.', 5500);
});

// 5. The issuer pledges collateral and funds the first coupon.
await scene(5, 'collateral', 'deployer', note(), async (t) => {
  await t.connect();
  await t.focus(t.action);
  await t.cap('Back to the issuer. The note page shows them what to do next.', 3500);
  await t.press(/Get 10 test/, 'is in your wallet.', { exact: false });
  await t.page.getByLabel('Stock tokens to pledge').fill('2');
  await t.cap('They pledge two confidential Tesla stock tokens, counted at 60% of market value. The amount pledged is encrypted too.', 4000);
  await t.press(/^Pledge /, 'Pledged.', { exact: false });
  await t.press('Get 1,000 test USDC', '1,000 test USDC is in your wallet');
  await t.page.getByLabel('Cash to fund').fill('20');
  await t.cap('And fund the first coupon in cash: 2.5% of the 800 sold is 20.', 3500);
  await t.press('Fund escrow', 'Funded into escrow.');
  await t.cap('Escrow leaves only to holders, until the final payment is funded.', 3500);
});

if (from <= 6) await until('book closes and start prices are written', async () => (await progress()).strikes.length > 0, 8000);
if (from <= 6) await pause(45000); // let the cycle service post its first margin answer

// 6. Book closed: totals for the issuer, nothing more.
await scene(6, 'issuer-view', 'deployer', note(), async (t) => {
  await t.connect();
  await t.focus(t.page.locator('.timeline'));
  await t.cap('The book has closed. The keeper wrote the starting price: a 15-minute median of two real sources.', 4500);
  await t.focus(t.page.locator('.totals'));
  await t.page.getByRole('button', { name: 'Reveal totals' }).click();
  await t.page.locator('.totals .fig.open').first().waitFor({ timeout: 120000 });
  await t.cap('Privacy from the issuer too: once the book has closed they read totals only. 800 sold.', 5000);
  const row = t.page.locator('table.holders tbody tr').first();
  await t.focus(t.page.locator('table.holders'));
  await row.getByRole('button', { name: 'Try to reveal' }).click();
  await row.locator('.fig.refused').first().waitFor({ timeout: 120000 });
  await t.cap('The issuer tries to open one investor’s holding: refused. They never learn who bought how much.', 5500);
  await t.press('Take the subscriptions', 'The subscriptions are in your wallet.');
  await t.cap('The issuer takes the subscriptions: that is the liquidity, raised against stock they still own.', 4500);
  const box = t.page.locator('.answer-row', { hasText: 'escrow cover' });
  await t.focus(box);
  await t.cap('Investors still need to know they are covered. The contract compares the encrypted figures and publishes only yes or no.', 5500);
  try {
    if (!(await box.getByRole('button', { name: 'Post the answer' }).count())) { await box.getByRole('button', { name: 'Ask now' }).click(); await t.said('Asked. The answer can be posted', 120000); }
    await box.getByRole('button', { name: 'Post the answer' }).click();
    await t.said('Answer posted.', 180000);
    await t.focus(box);
    await t.cap('Answer: yes, enough. Anyone can post it; the contract checks the key service’s proof.', 4500);
  } catch (e) { log('margin step in the browser did not complete:', String(e.message).split('\n')[0].slice(0, 120)); await t.cap('A background service asks and posts these answers; anyone else can too.', 4000); }
});

if (from <= 7) await until('check 1 written and payment 1 found funded', async () => (await progress()).paidThrough >= 1, 10000);

// 7. First coupon: the investor collects; the issuer funds the last payment.
await scene(7, 'coupon', 'investor1', note(), async (t) => {
  await t.connect();
  await t.focus(t.page.locator('.timeline'));
  await t.cap('Check 1: Tesla held its level, so the coupon is earned, and the payment was found funded.', 4500);
  await t.focus(t.action);
  await t.press('Collect coupons', 'Coupons collected from escrow.');
  await t.press('Reveal my figures');
  await t.page.locator('.position .fig.open').first().waitFor({ timeout: 120000 });
  await t.focus(t.action);
  await t.cap('The investor collects: 12.50 paid on a holding of 500. The payment amount is encrypted; only they can open it.', 5500);
});
await scene(8, 'fund-final', 'deployer', note(), async (t) => {
  await t.connect();
  await t.page.getByLabel('Cash to fund').fill('820');
  await t.focus(t.action);
  await t.cap('The issuer funds the last payment before its date: the final coupon plus repayment, 820.', 3500);
  await t.press('Fund escrow', 'Funded into escrow.');
  await t.cap('Had they not, the note would default after the grace period and the escrow would be split among holders.', 4500);
});

if (from <= 9) await until('check 2 written and the final payment found funded', async () => (await progress()).paidThrough >= 2, 10000);

// 9. Redemption and release.
await scene(9, 'redeem', 'investor1', note(), async (t) => {
  await t.connect();
  await t.focus(t.page.locator('.timeline'));
  await t.cap('Last check: the note ends and repays in full. The final payment was found funded.', 4500);
  await t.focus(t.action);
  await t.press('Redeem', 'Redeemed at');
  await t.press('Reveal my figures');
  await t.page.locator('.position .fig.open').first().waitFor({ timeout: 120000 });
  await t.focus(t.action);
  await t.cap('The investor redeems: 525 paid in total, principal plus two coupons. Still visible to them alone.', 5500);
});
await scene(10, 'release', 'deployer', note(), async (t) => {
  await t.connect();
  await t.focus(t.action);
  await t.press('Release collateral', 'The collateral, and any escrow cash');
  await t.cap('With the final payment funded, the issuer takes the collateral back.', 4000);
});

// 11. The other ending, and close.
await scene(11, 'default', null, '', async (t) => {
  const d = t.page.locator('.note-card', { hasText: 'Paid from escrow' }).first();
  if (await d.count()) {
    await d.getByRole('button', { name: /See the note/ }).click(); await t.page.waitForTimeout(2000);
    await t.focus(t.page.locator('.answer-row.bad'));
    await t.cap('The other ending: this issuer never funded a payment. After the grace period the note defaulted.', 5000);
    await t.cap('Only then do the escrow totals become public, to fix a pro rata split: cash first, then the stock. Holdings stay sealed.', 5500);
    await t.go('');
  }
  await t.page.evaluate(() => window.scrollTo({ top: 0, behavior: 'smooth' })); await t.page.waitForTimeout(1200);
  await t.cap('Liquidity for stock token holders, privacy for the investors who fund it.  bnb.notes.markets  ·  github.com/adappterxyz/StratosNotes-Sealed', 6000);
});

await browser.close();
const parts = fs.readdirSync(out).filter((f) => /^\d\d-.*\.webm$/.test(f)).sort();
fs.writeFileSync(`${out}/parts.txt`, parts.map((f) => `file '${out}/${f}'${skips[Number(f.slice(0, 2))] ? `\ninpoint ${skips[Number(f.slice(0, 2))].toFixed(2)}` : ''}`).join('\n'));
execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', `${out}/parts.txt`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-r', '25', '-crf', '20', `${out}/sealed-notes-demo.mp4`]);
log(`wrote ${out}/sealed-notes-demo.mp4 from ${parts.length} scenes`);
process.exit(0);
