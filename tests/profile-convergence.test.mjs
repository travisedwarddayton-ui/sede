/**
 * The profile must CONVERGE, not accumulate.
 *
 * Two runs of the same graph against the same source have to leave the profile
 * in the same state, and a fact that stops being true has to stop being shown.
 * Before this, every writer collapsed "the source does not carry this" into
 * "I did not look", so nothing could ever be cleared: the profile was a
 * monotonic record of every value ever seen, and the last bad one won forever.
 * That is how `fiscalAddress: "&nbsp;&nbsp;"` survived the extractor fix that
 * was supposed to remove it.
 *
 * The contract under test — three states, not two:
 *   value      → $set
 *   null       → $unset   (looked, not there)
 *   undefined  → neither  (did not look)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { splitPatch } from '../src/core/profile/profile.js';

test('a read value is $set under the dotted prefix', () => {
  const { set, unset } = splitPatch('sources.aeat', { fiscalAddress: 'CALLE MAYOR 1, MADRID' });
  assert.deepEqual(set, { 'sources.aeat.fiscalAddress': 'CALLE MAYOR 1, MADRID' });
  assert.deepEqual(unset, {});
});

test('null clears the field — this is the whole fix', () => {
  const { set, unset } = splitPatch('sources.aeat', { fiscalAddress: null });
  assert.deepEqual(set, {});
  assert.deepEqual(unset, { 'sources.aeat.fiscalAddress': '' });
});

test('undefined touches nothing, so an endpoint that did not run cannot erase a good value', () => {
  const { set, unset } = splitPatch('sources.aeat', { fiscalAddress: undefined });
  assert.deepEqual(set, {});
  assert.deepEqual(unset, {});
});

test('a mixed patch splits rather than picking one side', () => {
  const { set, unset } = splitPatch('sources.aeat', {
    connected:     true,
    fiscalAddress: null,        // censo answered, no address on the page
    nationality:   'ESTADOS UNIDOS',
    viesActive:    undefined,   // the VIES endpoint never ran
  });
  assert.deepEqual(set, {
    'sources.aeat.connected':   true,
    'sources.aeat.nationality': 'ESTADOS UNIDOS',
  });
  assert.deepEqual(unset, { 'sources.aeat.fiscalAddress': '' });
});

test('falsy-but-real values are set, never mistaken for absence', () => {
  // 0 debts, "not clean", an empty activity list and an empty string are all
  // findings. Treating them as missing is how a paid-off debt keeps showing.
  const { set, unset } = splitPatch('sources.aeat', {
    expedientesOpen: 0,
    deudasClean:     false,
    iaeEpigrafes:    [],
    totalDebtEur:    '',
  });
  assert.deepEqual(set, {
    'sources.aeat.expedientesOpen': 0,
    'sources.aeat.deudasClean':     false,
    'sources.aeat.iaeEpigrafes':    [],
    'sources.aeat.totalDebtEur':    '',
  });
  assert.deepEqual(unset, {});
});

test('top-level dimensions use the same splitter, so fiscal converges too', () => {
  const { set, unset } = splitPatch('fiscal', { regime: null, beckhamVerdict: 'NOT-A-CANDIDATE' });
  assert.deepEqual(set, { 'fiscal.beckhamVerdict': 'NOT-A-CANDIDATE' });
  assert.deepEqual(unset, { 'fiscal.regime': '' });
});

test('re-running an identical patch is idempotent — same operators, same paths', () => {
  const patch = { fiscalAddress: null, nationality: 'ESTADOS UNIDOS' };
  const a = splitPatch('sources.aeat', patch);
  const b = splitPatch('sources.aeat', patch);
  assert.deepEqual(a, b);
});

test('an empty patch produces no operators at all', () => {
  const { set, unset } = splitPatch('sources.aeat', {});
  assert.deepEqual(set, {});
  assert.deepEqual(unset, {});
});

/**
 * The regression this was written for, stated as a sequence: the junk value
 * lands, the extractor is fixed so it now rejects the junk, and the next run
 * must remove what the first one wrote.
 */
test('the &nbsp; regression: run 2 removes what run 1 wrote', () => {
  const run1 = splitPatch('sources.aeat', { fiscalAddress: '&nbsp;&nbsp;' });
  assert.deepEqual(run1.set, { 'sources.aeat.fiscalAddress': '&nbsp;&nbsp;' });

  // pickText() now rejects it, and because censo DID answer the writer is
  // handed null rather than undefined.
  const run2 = splitPatch('sources.aeat', { fiscalAddress: null });
  assert.deepEqual(run2.unset, { 'sources.aeat.fiscalAddress': '' });
  assert.equal('sources.aeat.fiscalAddress' in run2.set, false);
});
