/**
 * Passphrase-hint LangGraph — pulls NIF/NIE out of cert filenames so the UI
 * can pre-populate the passphrase field (the common case where the FNMT/idCAT
 * default passphrase IS the holder's NIF).
 *
 * Cert filenames the wild emit:
 *   - "Z2565215F.p12"             — NIE, lowercase ext
 *   - "Y1234567X.pfx"             — NIE
 *   - "12345678Z.p12"             — DNI (Spanish citizen)
 *   - "FNMT_12345678Z.p12"        — FNMT export with prefix
 *   - "/Users/joe/Downloads/Z1234567W_cert.p12"  — path + suffix
 *   - "random_unrelated_file.p12" — no NIF inside
 *
 * Per Travis directive: all flows must be LangGraph flows. The graph itself
 * lives in src/core/cert-login/passphrase-hint-graph.ts.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { runPassphraseHint } from '../src/core/cert-login/passphrase-hint-graph.ts';

describe('runPassphraseHint — filename → NIF extraction via LangGraph', () => {
  it('NIE filename — exact basename', async () => {
    const r = await runPassphraseHint('Z2565215F.p12');
    assert.equal(r.nif,    'Z2565215F');
    assert.equal(r.source, 'filename');
  });

  it('DNI filename', async () => {
    // valid: 12345678 mod 23 = 14 → letter[14] = Z
    const r = await runPassphraseHint('12345678Z.p12');
    assert.equal(r.nif, '12345678Z');
  });

  it('NIE wrapped in path + suffix', async () => {
    const r = await runPassphraseHint('/Users/joe/Downloads/Z2565215F_cert.p12');
    assert.equal(r.nif, 'Z2565215F');
  });

  it('FNMT-prefixed filename', async () => {
    const r = await runPassphraseHint('FNMT_12345678Z.pfx');
    assert.equal(r.nif, '12345678Z');
  });

  it('lowercase NIE is uppercased', async () => {
    const r = await runPassphraseHint('z2565215f.p12');
    assert.equal(r.nif, 'Z2565215F');
  });

  it('returns null when there is no NIF-shaped substring', async () => {
    const r = await runPassphraseHint('my-cert.p12');
    assert.equal(r.nif, null);
    assert.equal(r.source, 'none');
  });

  it('rejects a DNI whose checksum does not match', async () => {
    // 12345678X — wrong check letter (correct is Z)
    const r = await runPassphraseHint('12345678X.p12');
    assert.equal(r.nif, null);
  });

  it('rejects an NIE whose checksum does not match', async () => {
    // Z2565215A — wrong check letter
    const r = await runPassphraseHint('Z2565215A.p12');
    assert.equal(r.nif, null);
  });

  it('empty filename returns null without throwing', async () => {
    const r = await runPassphraseHint('');
    assert.equal(r.nif, null);
  });

  it('case-insensitive extension stripping', async () => {
    const r = await runPassphraseHint('Z2565215F.PFX');
    assert.equal(r.nif, 'Z2565215F');
  });
});
