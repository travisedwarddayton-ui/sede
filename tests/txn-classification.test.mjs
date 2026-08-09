/**
 * Transaction classification — the direction rules.
 *
 * These decide which modelos Sede tells a person they must file, so the cost of
 * getting one wrong is a filing obligation invented for someone who does not
 * have it. The bug that prompted the tests: rent PAID and rent RECEIVED matched
 * the same regex, so an autónomo letting out a property was classified as one
 * paying for business premises and handed Modelo 115.
 *
 * Every case here is about direction and absence, not about clever matching.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { summariseTxns } from '../src/agents/aeat/calendario/graph.ts';

const bill    = (description, amount = 100) => ({ type: 'bill', description, amount, currency: 'EUR' });
const invoice = (description, amount = 100, extra = {}) =>
  ({ type: 'invoice', description, amount, currency: 'EUR', ...extra });
const none = new Map();

describe('rent: who is paying decides the filing', () => {
  test('rent PAID is a Modelo 115 signal', () => {
    assert.equal(summariseTxns([bill('Alquiler oficina agosto')], none).hasRental, true);
    assert.equal(summariseTxns([bill('Arrendamiento local comercial')], none).hasRental, true);
  });

  test('rent RECEIVED is not', () => {
    // The exact inversion that was wrong. Invoicing a tenant is income, and
    // creates no obligation to withhold on rent you are not paying.
    assert.equal(summariseTxns([invoice('Alquiler piso a inquilino')], none).hasRental, false);
    assert.equal(summariseTxns([invoice('Arrendamiento nave — renta mensual')], none).hasRental, false);
  });

  test('no rent anywhere yields no signal', () => {
    assert.equal(summariseTxns([bill('Material de oficina'), invoice('Consultoría')], none).hasRental, false);
  });
});

describe('withholding: paying with retención is what Modelo 111 turns on', () => {
  test('a bill mentioning retención is a signal', () => {
    assert.equal(summariseTxns([bill('Honorarios diseñador — retención 15% IRPF')], none).hasWithholding, true);
    assert.equal(summariseTxns([bill('Factura profesional con IRPF retenido')], none).hasWithholding, true);
  });

  test('retención on your OWN invoice is not — that is money withheld FROM you', () => {
    assert.equal(summariseTxns([invoice('Servicios prestados — retención 15% IRPF')], none).hasWithholding, false);
  });

  test('an ordinary bill is not a withholding signal', () => {
    assert.equal(summariseTxns([bill('Suministro eléctrico')], none).hasWithholding, false);
  });
});

describe('the 70% ratio behind the Modelo 130 exemption', () => {
  test('retained revenue is counted only from invoices that say so', () => {
    const r = summariseTxns([
      invoice('Servicios — retención 15% IRPF', 7000),
      invoice('Venta sin retención', 3000),
    ], none);
    assert.equal(r.totalEur, 10000);
    assert.equal(r.retainedEur, 7000);
    assert.equal(r.retainedEur / r.totalEur, 0.7);
  });

  test('"sin retención" means there is none, however the word appears', () => {
    // Caught by the ratio test above before it could reach a card: a bare
    // keyword match counted exempt income as retained, which pushes the 70%
    // Modelo 130 test over the line on invoices that state they carry nothing.
    for (const wording of ['Venta sin retención', 'Servicio no sujeto a retención', 'Factura exenta de retención']) {
      const r = summariseTxns([invoice(wording, 1000)], none);
      assert.equal(r.retainedEur, 0, `counted "${wording}" as retained`);
    }
    assert.equal(summariseTxns([bill('Compra sin retención')], none).hasWithholding, false);
  });

  test('with no invoices the ratio has no denominator and nothing is claimed', () => {
    const r = summariseTxns([bill('Gastos varios', 50)], none);
    assert.equal(r.totalEur, 0);
    assert.equal(r.retainedEur, 0);
  });
});

describe('EU intracom stays keyed to the customer country, not to wording', () => {
  test('an invoice to an EU-country contact is a 349 signal', () => {
    const contacts = new Map([['c1', { billAddress: { countryCode: 'DE' } }]]);
    assert.equal(summariseTxns([invoice('Consulting', 500, { partyId: 'holded:c1' })], contacts).hasIntracom, true);
  });

  test('a Spanish customer is not', () => {
    const contacts = new Map([['c1', { billAddress: { countryCode: 'ES' } }]]);
    assert.equal(summariseTxns([invoice('Consulting', 500, { partyId: 'holded:c1' })], contacts).hasIntracom, false);
  });
});
