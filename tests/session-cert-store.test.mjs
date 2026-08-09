/**
 * Session cert store — unit tests.
 *
 * This module is the only thing standing between "the user's FNMT certificate"
 * and "somewhere it should not be", so the invariants worth asserting are the
 * negative ones: nothing survives a drop, nothing expired is ever handed back,
 * and tenants never see each other's material.
 */

import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  putSessionCert,
  getSessionCert,
  dropSessionCert,
  clearSessionCerts,
  hasSessionCert,
} from '../src/core/cert-login/session-cert-store.ts';

const FUTURE = () => new Date(Date.now() + 86_400_000);   // +1 day
const PAST   = () => new Date(Date.now() - 60_000);       // -1 min

function cert(overrides = {}) {
  return {
    nif:      'Z2565215F',
    der:      Buffer.from('not-a-real-p12', 'utf8'),
    notAfter: FUTURE(),
    loadedAt: new Date(),
    ...overrides,
  };
}

describe('session cert store', () => {
  beforeEach(() => clearSessionCerts());

  test('round-trips a cert for a tenant', () => {
    putSessionCert('t1', cert());
    const hit = getSessionCert('t1');
    assert.ok(hit, 'expected a warm cert');
    assert.equal(hit.nif, 'Z2565215F');
    assert.ok(Buffer.isBuffer(hit.der));
    assert.equal(hit.der.toString('utf8'), 'not-a-real-p12');
  });

  test('unknown tenant returns null rather than throwing', () => {
    assert.equal(getSessionCert('nobody'), null);
    assert.equal(hasSessionCert('nobody'), false);
  });

  test('tenants are isolated', () => {
    putSessionCert('t1', cert({ nif: 'Z2565215F', der: Buffer.from('aaa') }));
    putSessionCert('t2', cert({ nif: 'X1234567L', der: Buffer.from('bbb') }));
    assert.equal(getSessionCert('t1').der.toString(), 'aaa');
    assert.equal(getSessionCert('t2').der.toString(), 'bbb');
  });

  test('re-upload overwrites in place, no duplicate entry', () => {
    putSessionCert('t1', cert({ der: Buffer.from('old') }));
    putSessionCert('t1', cert({ der: Buffer.from('new') }));
    assert.equal(getSessionCert('t1').der.toString(), 'new');
  });

  test('an expired cert is never handed back, and is evicted', () => {
    putSessionCert('t1', cert({ notAfter: PAST() }));
    assert.equal(getSessionCert('t1'), null, 'expired cert must not be returned');
    // Second read proves the entry was dropped, not just filtered.
    assert.equal(hasSessionCert('t1'), false);
  });

  test('drop removes the material immediately (logout path)', () => {
    putSessionCert('t1', cert());
    assert.equal(hasSessionCert('t1'), true);
    dropSessionCert('t1');
    assert.equal(getSessionCert('t1'), null);
  });

  test('dropping an absent tenant is a no-op, not an error', () => {
    assert.doesNotThrow(() => dropSessionCert('never-existed'));
  });

  test('clear wipes every tenant', () => {
    putSessionCert('t1', cert());
    putSessionCert('t2', cert());
    clearSessionCerts();
    assert.equal(getSessionCert('t1'), null);
    assert.equal(getSessionCert('t2'), null);
  });

  test('rejects a missing tenantId', () => {
    assert.throws(() => putSessionCert('', cert()), /tenantId required/);
  });

  test('rejects empty DER — refuse to cache a useless entry', () => {
    assert.throws(() => putSessionCert('t1', cert({ der: Buffer.alloc(0) })), /empty DER/);
  });
});
