/**
 * TGSS extractors — what they must refuse to say.
 *
 * These parse a live government portal's HTML for the three facts four separate
 * information needs depend on: the NUSS, the régimen, and the contribution base
 * actually being paid. The failure mode that matters is not a missed match, it
 * is a confident wrong one. A defaulted base reads on the card as "you are on a
 * base of €0.00 a month", which is a factual claim about someone's money.
 *
 * So every assertion here is about absence: not found stays null, malformed
 * stays null, and nothing is inferred from a page that merely mentions the
 * words.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { __extract } from '../src/core/segsocial/fetch.ts';

describe('NUSS', () => {
  test('reads a labelled 12-digit number, however it is punctuated', () => {
    assert.equal(__extract.nuss('Número de la Seguridad Social: 28 12345678 90'), '281234567890');
    assert.equal(__extract.nuss('Numero de la Seguridad Social 28/12345678/90'), '281234567890');
    assert.equal(__extract.nuss('NÚMERO DE LA SEGURIDAD SOCIAL 281234567890'), '281234567890');
  });

  test('a number that is not 12 digits is not a NUSS', () => {
    assert.equal(__extract.nuss('Número de la Seguridad Social: 2812345'), null);
  });

  test('an unlabelled 12-digit number is not claimed as a NUSS', () => {
    assert.equal(__extract.nuss('Referencia del expediente 281234567890'), null);
  });
});

describe('régimen', () => {
  test('names RETA and general when the page states them', () => {
    assert.equal(__extract.regime('Régimen Especial de Trabajadores Autónomos'), 'RETA');
    assert.equal(__extract.regime('Alta en el Régimen General'), 'general');
  });

  test('a page that states neither yields nothing rather than a default', () => {
    assert.equal(__extract.regime('Tu Seguridad Social — área personal'), null);
  });
});

describe('contribution base', () => {
  test('parses Spanish notation', () => {
    assert.equal(__extract.baseEur('Base de cotización: 1.234,56 €'), 1234.56);
    assert.equal(__extract.baseEur('Base de cotizacion 950,00'), 950);
    assert.equal(__extract.baseEur('BASE DE COTIZACIÓN 1.000,00 EUR'), 1000);
  });

  test('an unread page yields null, NEVER zero', () => {
    // The whole reason the field is nullable. Zero would render as a claim.
    assert.equal(__extract.baseEur('Tu Seguridad Social'), null);
    assert.equal(__extract.baseEur('Base de cotización: pendiente'), null);
    assert.equal(__extract.baseEur(''), null);
  });

  test('a zero on the page is not accepted as a base either', () => {
    assert.equal(__extract.baseEur('Base de cotización: 0,00'), null);
  });
});
