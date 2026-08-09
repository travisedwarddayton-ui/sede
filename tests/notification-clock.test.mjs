/**
 * The ten-day notification clock.
 *
 * This is the one calculation on the notifications screen that can be wrong in
 * a way that costs someone an appeal, so it is asserted rather than eyeballed.
 * A notification is deemed served 10 CALENDAR days after it is made available —
 * weekends and holidays included — and every deadline that follows runs from
 * that date whether or not it was ever opened.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { notificationClock } from '../src/core/ontology/reader.ts';

const at = (iso) => new Date(iso + 'T09:30:00Z');   // deliberately not midnight

describe('notificationClock', () => {
  test('derives served-at as made-available + 10 calendar days', () => {
    const c = notificationClock('2026-08-01', null, at('2026-08-09'));
    assert.equal(c.servedAt, '2026-08-11');
    assert.equal(c.clockSource, 'derived');
    assert.equal(c.daysLeft, 2);
  });

  test('counts calendar days, so a weekend does not extend it', () => {
    // 2026-08-07 is a Friday; +10 lands on Monday 17th with two weekends inside.
    const c = notificationClock('2026-08-07', null, at('2026-08-09'));
    assert.equal(c.servedAt, '2026-08-17');
    assert.equal(c.daysLeft, 8);
  });

  test("prefers the portal's own deadline over the derived one", () => {
    const c = notificationClock('2026-08-01', '2026-08-14', at('2026-08-09'));
    assert.equal(c.servedAt, '2026-08-14');
    assert.equal(c.clockSource, 'portal');
    assert.equal(c.daysLeft, 5);
  });

  test('reports which clock was used, because derived is a weaker claim', () => {
    assert.equal(notificationClock('2026-08-01', '2026-08-14', at('2026-08-09')).clockSource, 'portal');
    assert.equal(notificationClock('2026-08-01', null,         at('2026-08-09')).clockSource, 'derived');
  });

  test('the last day to open is daysLeft 0, not 1', () => {
    const c = notificationClock('2026-08-01', null, at('2026-08-11'));
    assert.equal(c.daysLeft, 0);
  });

  test('goes negative once it has been deemed served', () => {
    const c = notificationClock('2026-07-01', null, at('2026-08-09'));
    assert.equal(c.servedAt, '2026-07-11');
    assert.equal(c.daysLeft, -29);
  });

  test('is not sensitive to the time of day it is read', () => {
    const early = notificationClock('2026-08-01', null, new Date('2026-08-09T00:00:01Z'));
    const late  = notificationClock('2026-08-01', null, new Date('2026-08-09T23:59:59Z'));
    assert.equal(early.daysLeft, late.daysLeft);
  });

  test('crosses a month boundary correctly', () => {
    assert.equal(notificationClock('2026-08-27', null, at('2026-08-28')).servedAt, '2026-09-06');
  });

  test('crosses a year boundary correctly', () => {
    assert.equal(notificationClock('2026-12-28', null, at('2026-12-29')).servedAt, '2027-01-07');
  });

  test('handles a full ISO timestamp, not just YYYY-MM-DD', () => {
    const c = notificationClock('2026-08-01T14:22:11.000Z', null, at('2026-08-09'));
    assert.equal(c.servedAt, '2026-08-11');
  });

  test('a notification with no dates at all does not throw or invent one', () => {
    const c = notificationClock(null, null, at('2026-08-09'));
    assert.equal(c.servedAt, '');
    assert.equal(c.daysLeft, 0);
  });
});
