// The alert service. It holds the key issuers name on their notes ("notifier"), which lets it read each investor's
// holding and payments on those notes and nothing else. For wallets that registered an email address on the site it
// works out the payment amounts and asks the site to send the email. It knows wallets and amounts, never email
// addresses; the site knows email addresses, never amounts.
//   node alerts/run.mjs [--loop] [--dry]
//   Keys are read from .keys/ at run time and never printed.
import fs from 'node:fs';
import { abi as loadAbi, deployment, localAccount, LOCAL_KEYS, pub, reveal } from '../scripts/lib.mjs';
import { feedById } from '../shared/feeds.ts';
import { checkEmail, defaultEmail, endedEmail, missedEmail, paidEmail } from '../shared/alert-emails.ts';

const SITE = process.env.ALERTS_SITE ?? 'https://bnb.notes.markets';
const STATE = process.env.ALERTS_STATE ?? '/data/sealed/alerts-state.json';
const dry = process.argv.includes('--dry'), loop = process.argv.includes('--loop');
const D = deployment(), abi = loadAbi();
const notifier = localAccount('notifier');
const secret = JSON.parse(fs.readFileSync(`${LOCAL_KEYS}alerts.json`, 'utf8')).secret;
const read = (functionName, args = []) => pub.readContract({ address: D.sealedNotes, abi, functionName, args });
const site = async (body) => {
  const res = await fetch(`${SITE}/internal/alerts`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Alerts-Secret': secret }, body: JSON.stringify(body) });
  const out = await res.json().catch(() => ({}));
  if (!res.ok && res.status !== 502) throw new Error(`the site answered ${res.status}: ${out.error ?? ''}`);
  return out;
};
const loadState = () => (fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, 'utf8')) : {});
const saveState = (s) => fs.writeFileSync(STATE, JSON.stringify(s));

async function pass() {
  const state = loadState();
  const registered = new Set((await site({ op: 'list' })).addresses ?? []);
  const count = Number(await read('noteCount'));
  const log = [];
  for (let id = Math.max(0, count - 60); id < count && registered.size; id++) {
    const t = await read('terms', [BigInt(id)]);
    if (t.notifier.toLowerCase() !== notifier.address.toLowerCase()) continue;
    const [p, investors] = await Promise.all([read('progress', [BigInt(id)]), read('investorsOf', [BigInt(id)])]);
    const note = { id, symbols: t.feeds.map((f) => feedById(f)?.symbol ?? `#${f}`), periods: t.periods, couponBarrierBps: t.couponBarrierBps, knockInBps: t.knockInBps, stockDelivery: t.stockDelivery, stockSymbol: D.stockSymbol };
    // Payment emails follow the payments found funded, not the checks: a coupon is announced once it can be collected.
    const done = p.paidThrough, observed = p.levels.length;
    const split = p.defaulted ? await read('defaultPay', [BigInt(id)]) : null;
    for (const investor of investors) {
      const address = investor.toLowerCase();
      if (!registered.has(address)) continue;
      const key = `${D.sealedNotes.toLowerCase()}:${id}:${address}`;
      const h = await read('holdingOf', [BigInt(id), investor]);
      const seen = state[key];
      const next = { checks: done, redeemed: h.redeemed, missed: p.missedCheck, defaulted: !!split?.settled };
      // First sight (the wallet has just registered, or just subscribed): alerts start from here.
      if (!seen) { state[key] = next; saveState(state); continue; }
      const emails = [];
      const news = done > seen.checks || p.missedCheck > (seen.missed ?? 0) || (!!split?.settled && !seen.defaulted);
      const units = news && !h.redeemed ? (await reveal(notifier, D.sealedNotes, [h.units]))[0] : 0n;
      if (done > seen.checks && units > 0n) {
        for (let k = seen.checks + 1; k <= done; k++) {
          const coupon = p.cumCouponBps[k] - p.cumCouponBps[k - 1];
          emails.push(k === observed && p.ended
            ? [`${key}:ended`, endedEmail(note, SITE, k, p.levels[k - 1], p.cumCouponBps[done] - p.cumCouponBps[h.claimedObs], p.redemptionBps, units, p.finalPrice)]
            : [`${key}:check${k}`, checkEmail(note, SITE, k, p.levels[k - 1], coupon, units)]);
        }
      }
      if (p.missedCheck > (seen.missed ?? 0) && !p.defaulted && units > 0n) {
        const k = p.missedCheck;
        const owes = p.cumCouponBps[k] - p.cumCouponBps[k - 1] + (p.ended && k === observed ? p.redemptionBps : 0);
        emails.push([`${key}:missed${k}`, missedEmail(note, SITE, k, owes, units, Number(t.subscribeUntil) + k * t.periodSeconds + t.settlementLag + t.grace)]);
      }
      if (split?.settled && !seen.defaulted && units > 0n) {
        const owedBps = p.cumCouponBps[observed] - p.cumCouponBps[h.claimedObs] + (p.ended ? p.redemptionBps : 10_000);
        emails.push([`${key}:default`, defaultEmail(note, SITE, owedBps, units, split.cashBps, split.stockBps, split.cents)]);
      }
      if (h.redeemed && !seen.redeemed) {
        const [received, owed, stockReceived] = await reveal(notifier, D.sealedNotes, [h.received, h.owed, h.stockReceived]);
        emails.push([`${key}:paid`, paidEmail(note, SITE, received, owed, stockReceived)]);
      }
      let ok = true;
      for (const [k, email] of emails) {
        if (dry) { log.push({ key: k, ...email }); continue; }
        const r = await site({ op: 'send', address, key: k, subject: email.subject, text: email.text });
        log.push({ key: k, subject: email.subject, sent: r.sent, reason: r.reason });
        if (!r.sent && r.reason !== 'already sent' && r.reason !== 'not registered') ok = false;
      }
      // Kept for the next pass if the site could not send.
      if (ok && !dry) { state[key] = next; saveState(state); }
    }
  }
  return log;
}

for (;;) {
  try {
    const log = await pass();
    if (log.length || !loop) console.log(JSON.stringify({ at: new Date().toISOString(), emails: log }, null, loop ? 0 : 2));
  } catch (e) {
    console.error(`alerts: ${String(e?.message).slice(0, 300)}`);
    if (!loop) process.exit(1);
  }
  if (!loop) break;
  await new Promise((r) => setTimeout(r, 60_000));
}
process.exit(0);
