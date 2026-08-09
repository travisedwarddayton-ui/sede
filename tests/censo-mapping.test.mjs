/**
 * Censo mapping — generality across users, not one profile.
 *
 * The only real censo payload we have is a single NIE holder with no economic
 * activities. That is one shape out of many, so these run the pure mapping
 * layer over the shapes real users will actually arrive in: a Spanish national
 * with activities, an autónomo in estimación directa, a Beckham filer, someone
 * whose page renders entity junk, and someone whose fields are simply absent.
 *
 * What is asserted is the mapping, not the fetch. The fetch cannot be proved
 * general without more real certificates.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { pickText, composeRegime } from '../src/agents/aeat/download/graph.ts';

describe('pickText — junk must never reach the profile', () => {
  test('strips the &nbsp; case that shipped to production', () => {
    assert.equal(pickText('&nbsp;&nbsp;'), undefined);
  });
  test('strips numeric and unicode non-breaking spaces too', () => {
    assert.equal(pickText('&#160; &#160;'), undefined);
    assert.equal(pickText('  '), undefined);
  });
  test('whitespace-only is not a value', () => {
    assert.equal(pickText('   '), undefined);
    assert.equal(pickText(''), undefined);
  });
  test('real addresses survive, normalised', () => {
    assert.equal(pickText('C JOAN MIRO 49 3 4 B'), 'C JOAN MIRO 49 3 4 B');
    assert.equal(pickText('  CALLE  MAYOR   1  '), 'CALLE MAYOR 1');
  });
  test('an address padded with entities keeps its real text', () => {
    assert.equal(pickText('&nbsp;CALLE MAYOR 1&nbsp;'), 'CALLE MAYOR 1');
  });
  test('non-strings are rejected rather than coerced', () => {
    for (const v of [null, undefined, 0, 42, {}, [], true]) assert.equal(pickText(v), undefined);
  });
});

describe('composeRegime — every user shape', () => {
  test('autónomo in estimación directa', () => {
    assert.equal(
      composeRegime({ regimenIrpf: 'Estimación directa simplificada', regimenIva: 'Régimen general' }, {}),
      'IRPF: Estimación directa simplificada · IVA: Régimen general');
  });
  test('IRPF only, no IVA (exempt activity)', () => {
    assert.equal(composeRegime({ regimenIrpf: 'Estimación objetiva', regimenIva: null }, {}),
                 'IRPF: Estimación objetiva');
  });
  test('IVA only', () => {
    assert.equal(composeRegime({ regimenIrpf: null, regimenIva: 'Recargo de equivalencia' }, {}),
                 'IVA: Recargo de equivalencia');
  });
  test('a filed Modelo 151 asserts Beckham and OVERRIDES censo', () => {
    assert.equal(composeRegime({ regimenIrpf: 'Estimación directa' }, { has151: true }),
                 'Beckham (Modelo 151)');
  });
  test('Beckham is NEVER asserted without a 151 on file', () => {
    assert.equal(composeRegime({ regimenIrpf: 'Estimación directa' }, { has151: false }),
                 'IRPF: Estimación directa');
  });
  test('both absent yields undefined, never a default', () => {
    assert.equal(composeRegime({ regimenIrpf: null, regimenIva: null }, {}), undefined);
    assert.equal(composeRegime({}, {}), undefined);
    assert.equal(composeRegime(null, null), undefined);
  });
  test('whitespace-only regime text is not a regime', () => {
    assert.equal(composeRegime({ regimenIrpf: '   ', regimenIva: '' }, {}), undefined);
  });
});
