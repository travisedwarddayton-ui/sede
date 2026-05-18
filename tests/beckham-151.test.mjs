/**
 * Modelo 151 (Beckham IRNR) estimator — unit tests for the LangGraph.
 *
 * Covers the realistic Beckham-filer scenarios: typical salaried inbound,
 * the €600k 47%-bracket case, year-6 (final year), expired, capital-gains
 * mix, and the Modelo 720 / wealth-tax flag triggers.
 *
 * Pure-compute — no DB, no network. Asserts the structured output the
 * compute_beckham_151_liability tool returns to the LLM.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { runBeckhamEstimator } from '../src/agents/aeat/beckham-151/graph.ts';

const Y = 2025;     // tax year for all scenarios — return filed 2026

function close(a, b, eps = 0.5) { return Math.abs(a - b) <= eps; }

describe('Beckham · Modelo 151 estimator', () => {
  it('Typical inbound salaried filer (€90k salary, €20k retentions, year 2)', async () => {
    const r = await runBeckhamEstimator({
      taxYear: Y,
      modelo149ElectionYear: Y - 1,
      spanishLaborIncomeEur:      90_000,
      spanishLaborRetentionsEur:  20_000,
    });
    assert.equal(r.sixYearClock.yearOfSix, 2);
    assert.equal(r.sixYearClock.status, 'active');
    // 24% × 90k = 21,600
    assert.ok(close(r.liability.labor.totalLaborTaxEur, 21_600), `got ${r.liability.labor.totalLaborTaxEur}`);
    // No capital income → 0 capital tax
    assert.equal(r.liability.capital.totalCapitalTaxEur, 0);
    assert.equal(r.liability.totalLiabilityEur, r.liability.labor.totalLaborTaxEur);
    // Net = 21,600 − 20,000 = +1,600 to pay
    assert.equal(r.liability.refundOrPayment, 'pay');
    assert.ok(close(r.liability.netToPayEur, 1_600), `got ${r.liability.netToPayEur}`);
    // Beckham generally saves substantial tax vs standard at €90k
    assert.ok(r.comparison.savingsEur > 0,
      `expected positive savings, got ${r.comparison.savingsEur}`);
  });

  it('Refund case — retentions exceed liability', async () => {
    const r = await runBeckhamEstimator({
      taxYear: Y,
      modelo149ElectionYear: Y - 2,
      spanishLaborIncomeEur:     100_000,
      spanishLaborRetentionsEur:  30_000,
    });
    // 24% × 100k = 24,000 < 30,000 retained → 6,000 refund
    assert.equal(r.liability.refundOrPayment, 'refund');
    assert.ok(close(r.liability.netToPayEur, -6_000),
      `got ${r.liability.netToPayEur}`);
  });

  it('Crosses the €600k bracket — 47% kicks in on the excess', async () => {
    const r = await runBeckhamEstimator({
      taxYear: Y,
      modelo149ElectionYear: Y,
      spanishLaborIncomeEur:     800_000,
      spanishLaborRetentionsEur: 200_000,
    });
    // 24% × 600k = 144,000  +  47% × 200k = 94,000  → 238,000
    assert.ok(close(r.liability.labor.taxAt24Eur,  144_000));
    assert.ok(close(r.liability.labor.taxAt47Eur,   94_000));
    assert.ok(close(r.liability.labor.totalLaborTaxEur, 238_000));
    // Effective rate = 238k / 800k = 0.2975
    assert.ok(Math.abs(r.liability.labor.effectiveRate - 0.2975) < 0.001);
    // The 47% bracket should trigger an informational flag
    assert.ok(r.flags.some(f => f.code === 'OVER_600K_47PCT'),
      'expected OVER_600K_47PCT flag');
  });

  it('Final year (year 6) raises a warning', async () => {
    const r = await runBeckhamEstimator({
      taxYear: Y,
      modelo149ElectionYear: Y - 5,         // election year + 5 = year 6
      spanishLaborIncomeEur:     120_000,
      spanishLaborRetentionsEur:  25_000,
    });
    assert.equal(r.sixYearClock.yearOfSix, 6);
    assert.equal(r.sixYearClock.status, 'final-year');
    assert.ok(r.flags.some(f => f.code === 'BECKHAM_FINAL_YEAR'),
      'expected BECKHAM_FINAL_YEAR flag');
  });

  it('Expired Beckham (year 7+) errors out', async () => {
    const r = await runBeckhamEstimator({
      taxYear: Y,
      modelo149ElectionYear: Y - 7,         // year 8
      spanishLaborIncomeEur:     120_000,
      spanishLaborRetentionsEur:  25_000,
    });
    assert.equal(r.sixYearClock.status, 'expired');
    assert.ok(r.flags.some(f => f.code === 'BECKHAM_EXPIRED' && f.severity === 'error'),
      'expected BECKHAM_EXPIRED error flag');
  });

  it('Spanish capital gains taxed at savings brackets, not 24%', async () => {
    const r = await runBeckhamEstimator({
      taxYear: Y,
      modelo149ElectionYear: Y - 1,
      spanishLaborIncomeEur:     60_000,
      spanishLaborRetentionsEur: 14_400,           // 24% pre-paid via retentions
      spanishCapitalGainsEur:    30_000,
    });
    // Labor: 24% × 60k = 14,400 → exactly offset by retentions
    assert.ok(close(r.liability.labor.totalLaborTaxEur, 14_400));
    // Capital 30k: 6,000 @ 19% = 1,140 + 24,000 @ 21% = 5,040 → 6,180
    assert.ok(close(r.liability.capital.totalCapitalTaxEur, 6_180),
      `got ${r.liability.capital.totalCapitalTaxEur}`);
    // The capital-gains source-check info flag should appear
    assert.ok(r.flags.some(f => f.code === 'CAPITAL_GAINS_SOURCE_CHECK'),
      'expected CAPITAL_GAINS_SOURCE_CHECK flag');
  });

  it('Foreign assets > €50k → Modelo 720 flag + checklist item', async () => {
    const r = await runBeckhamEstimator({
      taxYear: Y,
      modelo149ElectionYear: Y - 2,
      spanishLaborIncomeEur:     80_000,
      spanishLaborRetentionsEur: 19_200,
      foreignAssetsOver50k:      'yes',
    });
    assert.ok(r.flags.some(f => f.code === 'MODELO_720_REQUIRED' && f.severity === 'warn'),
      'expected MODELO_720_REQUIRED warn flag');
    assert.ok(r.checklist.some(c => c.item.includes('Modelo 720')),
      'expected Modelo 720 item in checklist');
  });

  it('Spanish patrimony > €700k → wealth-tax flag; > €3M → ITSGF flag', async () => {
    const r = await runBeckhamEstimator({
      taxYear: Y,
      modelo149ElectionYear: Y - 1,
      spanishLaborIncomeEur:     100_000,
      spanishLaborRetentionsEur: 24_000,
      spanishPatrimonyNetEur:    5_000_000,
    });
    assert.ok(r.flags.some(f => f.code === 'WEALTH_TAX_TRIGGERED'),
      'expected WEALTH_TAX_TRIGGERED');
    assert.ok(r.flags.some(f => f.code === 'ITSGF_TRIGGERED'),
      'expected ITSGF_TRIGGERED');
  });

  it('Foreign income is reported but NEVER added to liability', async () => {
    const r = await runBeckhamEstimator({
      taxYear: Y,
      modelo149ElectionYear: Y - 1,
      spanishLaborIncomeEur:        80_000,
      spanishLaborRetentionsEur:    19_200,
      foreignIncomeDisclosedEur:    500_000,
    });
    // Liability is purely on the 80k Spanish-source — foreign income excluded.
    assert.ok(close(r.liability.totalLiabilityEur, 19_200),
      `got ${r.liability.totalLiabilityEur}, expected 19,200`);
    assert.ok(r.flags.some(f => f.code === 'FOREIGN_INCOME_EXCLUDED'),
      'expected FOREIGN_INCOME_EXCLUDED info flag');
    // Standard IRPF on 80k+500k = 580k would be MUCH higher → savings positive.
    assert.ok(r.comparison.savingsEur > 100_000,
      `expected huge savings vs standard, got ${r.comparison.savingsEur}`);
  });

  it('Summary paragraph mentions the headline numbers', async () => {
    const r = await runBeckhamEstimator({
      taxYear: Y,
      modelo149ElectionYear: Y - 2,
      spanishLaborIncomeEur:     90_000,
      spanishLaborRetentionsEur: 20_000,
    });
    assert.match(r.summary, /Year 3 of 6/);
    assert.match(r.summary, /pay €1,600\.00/);
    assert.match(r.summary, /21,600/);    // labor tax
  });
});
