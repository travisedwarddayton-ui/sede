/**
 * Expediente extraction. The point of these is that the pattern is STRUCTURAL,
 * not fitted to one person: numbers from different provinces, years, and
 * formats all have to work, and long numbers that are not expedientes must not
 * be swept up.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { extractExpedientes } from '../src/agents/extranjeria/status/graph.ts';

describe('extractExpedientes — structural, not overfitted', () => {
  test('plain run of digits after the word', () => {
    assert.deepEqual(extractExpedientes('Expediente 280020190012345 resuelto'), ['280020190012345']);
  });
  test('slashed form', () => {
    assert.deepEqual(extractExpedientes('Nº exp. 17/20240098765'), ['17/20240098765']);
  });
  test('different province and year, same pattern', () => {
    assert.deepEqual(extractExpedientes('expediente 080020260001234'), ['080020260001234']);
  });
  test('trailing letter block is kept', () => {
    assert.deepEqual(extractExpedientes('Expediente: 460020250004321A'), ['460020250004321A']);
  });
  test('several in one text, de-duplicated, order preserved', () => {
    const t = 'Expediente 280020190012345 y expediente 080020260001234 y expediente 280020190012345';
    assert.deepEqual(extractExpedientes(t), ['280020190012345', '080020260001234']);
  });
  test('a long number NOT near the word is ignored', () => {
    assert.deepEqual(extractExpedientes('Su IBAN ES9121000418450200051332 y el importe 280020190012345'), []);
  });
  test('no false positive on ordinary prose', () => {
    assert.deepEqual(extractExpedientes('Notificación de la Agencia Tributaria sobre el modelo 303'), []);
  });
  test('empty and null are safe', () => {
    assert.deepEqual(extractExpedientes(''), []);
    assert.deepEqual(extractExpedientes(null), []);
  });
});
