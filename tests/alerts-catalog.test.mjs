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

  test('returns exactly the six chosen alerts', () => {
    const ids = buildAlerts(base).map((a) => a.id);
    assert.equal(ids.length, 6);
    assert.deepEqual(new Set(ids), new Set([
      'dehu-10-day', 'cert-expiry', 'quarterly-303-130',
      'reta-base-window', 'renta-obligation', 'verifactu',
    ]));
  });

  test('every card carries a checkable source', () => {
    for (const a of buildAlerts(base)) {
      assert.ok(a.source?.url?.startsWith('http'), `${a.id} has no source url`);
      assert.ok(a.source.label.length > 4, `${a.id} has no source label`);
      assert.ok(a.rule.length > 40, `${a.id} states no rule`);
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

  test('after the Renta campaign closes it says so rather than counting down', () => {
    const c = buildAlerts(base).find((a) => a.id === 'renta-obligation');
    assert.match(c.headline, /2025 campaign closed/);
    assert.match(c.rule, /13\/2022/);
  });

  test('during the campaign it counts down to 30 June', () => {
    const c = buildAlerts({ ...base, now: at('2026-05-01') })
      .find((a) => a.id === 'renta-obligation');
    assert.match(c.headline, /Closes in 60 days/);
  });
});
