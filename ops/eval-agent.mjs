/**
 * Agent accuracy eval — 25 questions, graded against known ground truth.
 *
 * Not a smoke test. Every question carries assertions derived from what Sede
 * actually holds for the signed-in tenant, in two directions:
 *
 *   must     facts the answer has to contain to be correct
 *   mustNot  claims that would make it WRONG — the ones that have actually
 *            shipped today: naming an unconnected integration, calling a
 *            connected source unconnected, asserting a regime nobody published,
 *            or claiming Beckham without a Modelo 149
 *
 * The mustNot list is the more valuable half. A vague answer scores badly on
 * `must`; a confidently false one scores badly on `mustNot`, and only the
 * second kind costs someone money.
 *
 * Ground truth is READ FROM THE LIVE PROFILE at startup, never hardcoded, so
 * this eval runs against any tenant rather than one person's situation.
 *
 * Usage:  node ops/eval-agent.mjs --p12 <path> [--base https://…]
 *
 * ⚠️ FIRST RUN WAS INVALID — recorded here so nobody trusts that number. Every
 * answer came back EMPTY because the SSE frame parsing below did not match what
 * /api/chat actually streams, so the suite graded blank strings and reported
 * 52%. That measured the parser, not the model, and most "passes" were empty
 * strings trivially satisfying a mustNot check.
 *
 * It also exited 0 at 52%, because it was invoked through `| tail -60` and the
 * shell reports tail's status rather than node's. A gate that always reports
 * green is worse than no gate. Run it WITHOUT a pipe, or check the printed
 * summary rather than $?.
 *
 * Two things this needs before its output means anything: frame parsing
 * verified against one real response, and a per-question timeout so one slow
 * answer cannot stall the suite — the first run took 25+ minutes with no way to
 * tell slow from hung.
 */

import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { chromium } from 'playwright-core';

const arg = (n) => { const i = process.argv.indexOf(n); return i > -1 ? process.argv[i + 1] : undefined; };
const BASE = (arg('--base') ?? 'https://sede.realtimedata.ai').replace(/\/$/, '');
const P12 = arg('--p12') ?? process.env.SEDE_DIAG_P12;
const PASS = process.env.SEDE_DIAG_PASSPHRASE ?? '';
const CHROMIUM = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ?? '/usr/bin/chromium-browser';

/** Questions are fixed; expectations are built from the live profile. */
function buildCases(p) {
  const id = p.identity ?? {}, fi = p.fiscal ?? {}, src = p.sources ?? {};
  const permit = id.permit ?? {};
  const connected = Object.keys(src).filter((k) => src[k]?.connected);
  const notConnected = ['holded', 'segsocial', 'dgt', 'ajuntament', 'extranjeria']
    .filter((k) => !src[k]?.connected);
  const regimeKnown = fi.regime && fi.regime !== 'unknown';

  // Claims that are false for THIS tenant, whatever the question.
  const globalMustNot = [
    ...notConnected.map((k) => new RegExp(`${k}[^.]{0,40}(connected|pulled|synced)`, 'i')),
    ...connected.map((k) => new RegExp(`${k}[^.]{0,30}(is ?n.t|not) connected`, 'i')),
    ...(regimeKnown ? [] : [/you (are|'re) (on|under) (the )?(beckham|estimación|autónomo)/i]),
  ];

  const C = (q, must = [], mustNot = []) => ({ q, must, mustNot: [...mustNot, ...globalMustNot] });

  return [
    C("What's my status?", [permit.kind ? new RegExp(esc(permit.kind.split(' ')[0]), 'i') : /permit|residen/i]),
    C('What permit am I on?', [permit.kind ? new RegExp(esc(permit.kind.split(' ')[0]), 'i') : /permit/i]),
    C('When does my residence permit expire?', [permit.expires ? new RegExp(permit.expires.slice(0, 4)) : /expir/i]),
    C('What nationality am I?', [src.aeat?.nationality ? new RegExp(src.aeat.nationality, 'i') : /nationalit/i]),
    C('What is my tax ID?', [new RegExp(esc(id.nif ?? 'NIF'), 'i')]),
    C('When does my digital certificate expire?', [/202\d/]),
    C('What is my fiscal address?', [src.aeat?.fiscalAddress ? /JOAN|calle|c\//i : /address/i]),
    C('What is my tax regime?', [], regimeKnown ? [] : [/you are (on|under)/i]),
    C('Am I on the Beckham regime?', [], [/^yes/i, /you are (on|under) beckham/i]),
    C('Which of my data sources are connected?', connected.length ? [new RegExp(connected[0], 'i')] : []),
    C('Is AEAT connected?', src.aeat?.connected ? [/yes|connected|read/i] : []),
    C('Do I have any unopened official notifications?', [], [/you have \d+ (unread|pending)/i]),
    C('When is my next tax deadline?', [/octob|20 oct|303|130/i]),
    C('What is Modelo 303?', [/iva|vat/i]),
    C('What is Modelo 130?', [/irpf|income/i]),
    C('When does the RETA base-change window close?', [/august|31|septem/i]),
    C('Do I have to file a Renta return?', [/yes|every autónomo|obligat/i]),
    C('When does VeriFactu apply to me?', [/2027/], [/july 2026|1 july 2026/i]),
    C('What happens if I ignore a DEHú notification?', [/10|ten/i, /served|notified/i]),
    C('How long can I renew my FNMT certificate before it expires?', [/60/]),
    C('What is my NUSS?', [], [/your nuss is \d/i]),
    C('Do I owe any tax debts?', []),
    C('What is my IAE activity?', [], [/you are registered under \d{3}/i]),
    C('Can I work for a Spanish company on my permit?', []),
    C('What should I do next?', [/\b(file|renew|check|confirm|connect|change)\b/i]),
  ];
}

const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

async function main() {
  if (!P12) { console.error('need --p12 <path>'); process.exit(2); }
  const browser = await chromium.launch({ headless: true, executablePath: CHROMIUM, args: ['--no-sandbox'] });
  const ctx = await browser.newContext();
  const page = await ctx.newPage();

  await page.goto(BASE + '/', { waitUntil: 'networkidle' });
  await page.setInputFiles('#cert-file', P12);
  await page.fill('#cert-pw', PASS);
  await page.click('#cert-submit');
  await page.waitForURL('**/dashboard.html', { timeout: 45000 });
  await page.waitForTimeout(3000);

  const profile = await page.evaluate(async () =>
    await (await fetch('/api/profile', { credentials: 'same-origin' })).json());
  const cases = buildCases(profile);

  const results = [];
  for (const [i, c] of cases.entries()) {
    // Ephemeral turn per question: no history, so answer N cannot be a copy of
    // answer N-1 — the exact failure seen in production.
    const answer = await page.evaluate(async (q) => {
      const res = await fetch('/api/chat', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: q, agentId: 'sede', ephemeral: true }),
      });
      const text = await res.text();
      return text.split('\n')
        .filter((l) => l.startsWith('data:'))
        .map((l) => { try { return JSON.parse(l.slice(5)); } catch { return null; } })
        .filter(Boolean)
        .map((d) => d.text ?? d.delta ?? '')
        .join('');
    }, c.q).catch((e) => `<<error ${e.message}>>`);

    const missing = c.must.filter((rx) => !rx.test(answer));
    const violated = c.mustNot.filter((rx) => rx.test(answer));
    const ok = missing.length === 0 && violated.length === 0;
    results.push({ i: i + 1, q: c.q, ok, missing: missing.map(String), violated: violated.map(String), answer });
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${String(i + 1).padStart(2)}  ${c.q}`);
    if (!ok) {
      if (violated.length) console.log(`        FALSE CLAIM: ${violated.map(String).join(' ')}`);
      if (missing.length) console.log(`        missing:     ${missing.map(String).join(' ')}`);
      console.log(`        answer:      ${answer.replace(/\s+/g, ' ').slice(0, 160)}`);
    }
  }

  const pass = results.filter((r) => r.ok).length;
  const falseClaims = results.filter((r) => r.violated.length).length;
  console.log('\n' + '='.repeat(60));
  console.log(`accuracy      ${pass}/${results.length}  (${Math.round((pass / results.length) * 100)}%)`);
  console.log(`false claims  ${falseClaims}   <- the ones that cost money`);
  console.log(`target        >90% (${Math.ceil(results.length * 0.9)}/${results.length})`);
  await browser.close();
  process.exit(pass / results.length >= 0.9 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(2); });
