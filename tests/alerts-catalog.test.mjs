/**
 * Alert catalog — date arithmetic.
 *
 * The cards are only worth anything if the countdowns are right, and every one
 * of them is a boundary problem: the day a window closes, the day after, leap
 * years, and the year rollover from October to January. Those are asserted
 * here rather than eyeballed on the page.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildAlerts,
  nextQuarterlyDeadline,
  currentRetaWindow,
} from '../src/core/alerts/catalog.ts';

const at = (iso) => new Date(iso + 'T12:00:00Z');
const ymd = (d) => d.toISOString().slice(0, 10);

describe('quarterly deadline', () => {
  test('mid-quarter points at the next 20th', () => {
    assert.equal(ymd(nextQuarterlyDeadline(at('2026-08-09'))), '2026-10-20');
  });

  test('on the deadline itself the deadline is still today, not next quarter', () => {
    assert.equal(ymd(nextQuarterlyDeadline(at('2026-10-20'))), '2026-10-20');
  });

  // The fourth quarter closes on 30 January, NOT the 20th. Getting this wrong
  // hands someone a deadline ten days early, or worse, ten days late.
  test('the day after October rolls over to 30 January, not the 20th', () => {
    assert.equal(ymd(nextQuarterlyDeadline(at('2026-10-21'))), '2027-01-30');
  });

  test('early January points at 30 January, not April', () => {
    assert.equal(ymd(nextQuarterlyDeadline(at('2026-01-02'))), '2026-01-30');
  });

  test('21 January is still inside the Q4 window', () => {
    assert.equal(ymd(nextQuarterlyDeadline(at('2026-01-21'))), '2026-01-30');
  });

  test('31 January has missed Q4 and points at April', () => {
    assert.equal(ymd(nextQuarterlyDeadline(at('2026-01-31'))), '2026-04-20');
  });
});

describe('RETA base-change window', () => {
  test('August sits in the window closing 31 August, effective 1 September', () => {
    const w = currentRetaWindow(at('2026-08-09'));
    assert.equal(ymd(w.closes), '2026-08-31');
    assert.equal(w.effectiveLabel, '1 September');
  });

  test('the day after a window closes moves to the next one', () => {
    const w = currentRetaWindow(at('2026-09-01'));
    assert.equal(ymd(w.closes), '2026-10-31');
    assert.equal(w.effectiveLabel, '1 November');
  });

  test('February closes on the last day of the month — leap year', () => {
    assert.equal(ymd(currentRetaWindow(at('2028-02-10')).closes), '2028-02-29');
  });

  test('February closes on the last day of the month — common year', () => {
    assert.equal(ymd(currentRetaWindow(at('2026-02-10')).closes), '2026-02-28');
  });

  test('after the December window it rolls into next February', () => {
    const w = currentRetaWindow(at('2027-01-05'));
    assert.equal(ymd(w.closes), '2027-02-28');
  });
});

describe('buildAlerts', () => {
  const base = { now: at('2026-08-09'), certNotAfter: null, dehu: { connected: false } };

  // The screen used to be a fixed six regardless of who was looking. It is now
  // the standing cards plus whatever the tenant's own filer kinds make theirs,
  // so these assert the SHAPE rather than a membership list that would have to
  // be edited every time a modelo is added.
  test('with no filer kinds, only the standing cards appear and no filing is guessed', () => {
    const ids = buildAlerts(base).map((a) => a.id);
    assert.deepEqual(new Set(ids), new Set(['dehu-10-day', 'cert-expiry', 'verifactu', 'reta-base-window', 'aeat-standing']));
    assert.ok(!ids.some((id) => /^modelo-|^quarterly-/.test(id)),
      'a filing was asserted for someone whose position is unknown');
  });

  test('filings are derived from the tenant, not from a fixed list', () => {
    const ids = (kinds) => buildAlerts({ ...base, filerKinds: kinds }).map((a) => a.id);

    const solo = ids(['autonomo']);
    assert.ok(solo.includes('quarterly-303-130'), 'an autónomo files 303 and 130 together');
    assert.ok(solo.includes('modelo-100'), 'an autónomo files Renta');
    // 111 and 115 are conditions, not identities: no employees and no business
    // premises means no such filing, and telling them otherwise is a false debt.
    assert.ok(!solo.includes('modelo-111'), 'a solo autónomo was told to file 111');
    assert.ok(!solo.includes('modelo-115'), 'a solo autónomo was told to file 115');
    assert.ok(!solo.includes('modelo-349'), 'a non-exporter was told to file 349');

    assert.ok(ids(['autonomo', 'withholds-irpf']).includes('modelo-111'));
    assert.ok(ids(['autonomo', 'pays-business-rent']).includes('modelo-115'));
    assert.ok(ids(['autonomo', 'has-eu-intracom']).includes('modelo-349'));

    const soc = ids(['sociedad']);
    assert.ok(soc.includes('modelo-200'), 'a sociedad files Impuesto sobre Sociedades');
    assert.ok(!soc.includes('modelo-130'), 'a sociedad was told to file the autónomo pago fraccionado');
  });

  test('an unread AEAT is never reported as a clean bill of health', () => {
    // deudasClean defaults to false in the profile schema, so an unread AEAT
    // and a real debt look identical in the data. Reading it as either would
    // invent something: a debt nobody has, or a clearance nobody checked.
    const unread = buildAlerts({ ...base, aeat: { connected: false, deudasClean: false } })
      .find((a) => a.id === 'aeat-standing');
    assert.equal(unread.grounded, false);
    assert.equal(unread.live, true, 'an unread AEAT must stay on the screen');
    assert.match(unread.headline, /Not read yet/);
    assert.ok(!/outstanding\./.test(unread.detail) || /not the same as/.test(unread.detail));

    const clean = buildAlerts({ ...base, aeat: { connected: true, deudasClean: true } })
      .find((a) => a.id === 'aeat-standing');
    assert.equal(clean.live, false, 'read and clear has nothing to watch');
    assert.match(clean.headline, /Nothing outstanding/);

    const owing = buildAlerts({ ...base, aeat: { connected: true, deudasClean: false, expedientesOpen: 2 } })
      .find((a) => a.id === 'aeat-standing');
    assert.equal(owing.live, true);
    assert.equal(owing.severity, 'urgent');
    assert.match(owing.detail, /2 open expediente/);
  });

  test('the reduced retención is raised when it ENDS, not while it is available', () => {
    // Available is a standing fact and belongs nowhere near an alerts screen.
    // The moment that costs money is the switch back to 15%: invoicing at 7%
    // after the window closes under-withholds and shows up as a mismatch
    // against the client's Modelo 190.
    const alta = '2024-03-01';
    const quiet = buildAlerts({ ...base, altaDate: alta }).find((a) => a.id === 'retencion-reducida');
    assert.equal(quiet.live, false, 'a three-year-away expiry was raised as an alert');
    assert.match(quiet.headline, /7% available until 31 December 2026/);

    const near = buildAlerts({ ...base, now: at('2026-11-21'), altaDate: alta })
      .find((a) => a.id === 'retencion-reducida');
    assert.equal(near.live, true);
    assert.equal(near.dueInDays, 40);
  });

  test('an expired or unknown retención window produces no card at all', () => {
    assert.equal(buildAlerts({ ...base, altaDate: '2019-03-01' }).find((a) => a.id === 'retencion-reducida'), undefined);
    assert.equal(buildAlerts(base).find((a) => a.id === 'retencion-reducida'), undefined,
      'a start date was assumed for someone whose censo has not been read');
  });

  test('the pluriactividad refund tells you to check, never to claim', () => {
    // TGSS has returned this de oficio since the 2017 reform. Telling someone
    // to apply for money that arrives automatically wastes their time and
    // misstates the rule.
    const c = buildAlerts({ ...base, now: at('2027-03-21'), filerKinds: ['autonomo', 'employee'] })
      .find((a) => a.id === 'pluriactividad-refund');
    assert.equal(c.live, true);
    assert.match(c.detail, /paid automatically/);
    assert.match(c.rule, /de oficio/);
    // The instruction must be to verify, not to apply. (My first attempt at
    // this assertion used a lookahead that failed on the correct copy — the
    // negation comes BEFORE the verb, "not apply for it".)
    assert.match(c.detail, /not apply for it/);
    assert.ok(!/\bclaim it\b|\brequest it\b/i.test(c.detail),
      'the card told the user to claim money that arrives automatically');
    // Employment stays a candidate until payroll is connected, so this is a
    // prompt to check, never an assertion that money is owed.
    assert.equal(c.grounded, false);
  });

  test('someone who is only autónomo is not shown a pluriactividad refund', () => {
    assert.equal(
      buildAlerts({ ...base, now: at('2027-03-21'), filerKinds: ['autonomo'] })
        .find((a) => a.id === 'pluriactividad-refund'),
      undefined);
  });

  test('the 70% Modelo 130 exemption is raised to check, never applied', () => {
    const card = (o) => buildAlerts({ ...base, now: at('2026-10-05'), filerKinds: ['autonomo'], ...o })
      .find((a) => a.id === 'quarterly-303-130');

    // Below the threshold, and with no ratio at all, the card says nothing
    // about it. An absent ratio is not a ratio of zero.
    assert.ok(!/retenci/i.test(card({}).detail));
    assert.ok(!/retenci/i.test(card({ retainedIncomePct: 0.4 }).detail));

    const over = card({ retainedIncomePct: 0.82 });
    assert.match(over.detail, /82% of your invoiced income states a retención/);
    assert.match(over.detail, /check whether it still applies/);
    // The card must not vanish: Sede cannot tell a professional activity from a
    // business one, and the 303 is due regardless.
    assert.ok(over, 'the filing card disappeared on a heuristic exemption');
    assert.match(over.detail, /The 303 does either way/);
  });

  test('cards built on candidate kinds are marked unconfirmed', () => {
    const grounded = buildAlerts({ ...base, filerKinds: ['autonomo'] })
      .find((a) => a.id === 'quarterly-303-130');
    const guessed = buildAlerts({ ...base, filerKinds: ['autonomo'], filerKindsAreCandidates: true })
      .find((a) => a.id === 'quarterly-303-130');
    assert.equal(grounded.grounded, true);
    assert.equal(guessed.grounded, false, 'a card built on a guess claimed to be grounded');
  });

  test('every card states a rule, and any source it cites is real', () => {
    // A generated card has no URL to cite — the calendario catalog carries a
    // corpus anchor, not a link — so `source` is optional. What is NOT optional
    // is the rule: a card nobody can check is a card asserting authority.
    for (const a of buildAlerts({ ...base, filerKinds: ['autonomo', 'withholds-irpf'] })) {
      assert.ok(a.rule.length > 40, `${a.id} states no rule`);
      if (a.source) {
        assert.ok(a.source.url.startsWith('http'), `${a.id} has a source with no url`);
        assert.ok(a.source.label.length > 4, `${a.id} has a source with no label`);
      }
    }
  });

  test('an unknown certificate is reported as unknown, never guessed', () => {
    const c = buildAlerts(base).find((a) => a.id === 'cert-expiry');
    assert.equal(c.grounded, false);
    assert.equal(c.severity, 'unknown');
    assert.match(c.headline, /unknown/i);
  });

  test('a disconnected DEHu is reported as unknown, not as zero pending', () => {
    const c = buildAlerts(base).find((a) => a.id === 'dehu-10-day');
    assert.equal(c.grounded, false);
    assert.equal(c.severity, 'unknown');
    // The wording moved from "Not connected" to "Not read yet" when the
    // connect step was removed — there is nothing for the user to connect,
    // the certificate is the credential. Assert the INVARIANT rather than the
    // copy: it must say the state is unread, and must never read as "nothing
    // is waiting", which is the opposite claim.
    assert.match(c.headline, /not read|unread/i);
    assert.ok(!/nothing|none|no notifications|0 waiting/i.test(c.headline),
      'an unread state must never be phrased as an empty one');
  });

  test('the disconnected action reads DEHu rather than asking the user to connect it', () => {
    const c = buildAlerts(base).find((a) => a.id === 'dehu-10-day');
    assert.equal(c.action.kind, 'fetch');
    assert.ok(!/connect/i.test(c.action.label),
      'there is no connect step — the certificate is the credential');
  });

  test('a real certificate expiry is grounded and counts down', () => {
    const c = buildAlerts({ ...base, certNotAfter: at('2026-09-08') })
      .find((a) => a.id === 'cert-expiry');
    assert.equal(c.grounded, true);
    assert.equal(c.severity, 'urgent');       // 30 days out, inside the 60-day window
    assert.match(c.headline, /Expires in 30 days/);
    assert.match(c.detail, /Renewal is open now/);
  });

  test('outside the 60-day window it names the date renewal opens', () => {
    const c = buildAlerts({ ...base, certNotAfter: at('2027-06-01') })
      .find((a) => a.id === 'cert-expiry');
    assert.match(c.detail, /Renewal opens on 2 April 2027/);
  });

  test('an expired certificate says the process restarts in person', () => {
    const c = buildAlerts({ ...base, certNotAfter: at('2026-07-01') })
      .find((a) => a.id === 'cert-expiry');
    assert.match(c.headline, /Expired 39 days ago/);
    assert.match(c.detail, /in person/);
  });

  test('pending DEHu items are urgent and grounded', () => {
    const c = buildAlerts({ ...base, dehu: { connected: true, pending: 3 } })
      .find((a) => a.id === 'dehu-10-day');
    assert.equal(c.grounded, true);
    assert.equal(c.severity, 'urgent');
    assert.match(c.headline, /3 waiting/);
  });

  test('VeriFactu reports the postponed 2027 date, not the withdrawn 2026 one', () => {
    const c = buildAlerts(base).find((a) => a.id === 'verifactu');
    assert.match(c.headline, /1 July 2027/);
    assert.match(c.rule, /15\/2025/);
    assert.ok(!/2026/.test(c.headline), 'must not quote the withdrawn 2026 date');
  });

  test('outside the Renta window it points at the next opening, not a dead campaign', () => {
    const c = buildAlerts({ ...base, filerKinds: ['autonomo'] }).find((a) => a.id === 'modelo-100');
    assert.match(c.headline, /^Opens in \d+ days$/);
    // The researched rule survives the move to generated cards: the thresholds
    // people quote do not protect anyone who was autónomo during the year.
    assert.match(c.rule, /13\/2022/);
  });

  test('during the campaign it counts down to the close, not the opening', () => {
    const c = buildAlerts({ ...base, now: at('2026-05-01'), filerKinds: ['autonomo'] })
      .find((a) => a.id === 'modelo-100');
    assert.match(c.headline, /Due in 60 days/);
  });
});
