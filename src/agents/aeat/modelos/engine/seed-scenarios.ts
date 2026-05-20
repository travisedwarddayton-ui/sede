/**
 * Auto-generated scenario suggestions.
 *
 * Every run gets at minimum a `baseline` scenario (current Holded data,
 * regime=general, no overrides). On top of that we generate suggestions
 * based on what's visible in the data — e.g. if intra-EU bills exist we
 * propose a REDEME scenario; if a Beckham eligibility signal is positive
 * we propose a Beckham scenario.
 *
 * The user can always add custom scenarios via `add_modelo_303_scenario`.
 */

import type { BaseData, Scenario, ScenarioLevers } from './types.js';
import { defaultLevers } from './types.js';

export interface SeedSignals {
  /** From :BeckhamSignal/QUALIFYING_BASIS on the tenant graph. */
  beckhamQualifying?: 'POSITIVE' | 'NEGATIVE' | 'UNKNOWN';
  /** Whether the user has any open invoices very near the quarter boundary. */
  lateQuarterInvoiceIds?: string[];
  /** Whether the user has any bills currently flagged as disputed/contested. */
  contestedBillIds?: string[];
  /** Annualised turnover estimate from prior 4 quarters; null if unknown. */
  annualTurnoverEur?: number | null;
}

export interface SeededScenario {
  id:       string;
  name:     string;
  parentId?: string;
  levers:   ScenarioLevers;
}

export function seedScenarios(base: BaseData, signals: SeedSignals): SeededScenario[] {
  const out: SeededScenario[] = [];

  // 1) Baseline — always.
  out.push({
    id: 'baseline',
    name: 'Baseline (current Holded data)',
    levers: defaultLevers(),
  });

  // 2) With Beckham — only if eligibility is positive.
  if (signals.beckhamQualifying === 'POSITIVE') {
    out.push({
      id: 'with_beckham',
      name: 'With Beckham regime (Art. 93)',
      parentId: 'baseline',
      levers: { ...defaultLevers(), regime: 'beckham_24a' },
    });
  }

  // 3) With REDEME — if annual turnover crosses €6M (typical REDEME volunteer
  //    threshold) OR if intra-EU bills exist (export-heavy refund use case).
  const hasIntraEu = base.billLines.some((b) => b.partyCountry && b.partyCountry !== 'ES' && b.partyCountry.length === 2);
  const highTurnover = (signals.annualTurnoverEur ?? 0) >= 6_000_000;
  if (hasIntraEu || highTurnover) {
    out.push({
      id: 'with_redeme',
      name: 'With REDEME (monthly refund)',
      parentId: 'baseline',
      levers: { ...defaultLevers(), regime: 'redeme', modelo349OptIn: true },
    });
  }

  // 4) Defer late-quarter invoices — only if any exist.
  if ((signals.lateQuarterInvoiceIds ?? []).length > 0) {
    const reassign: Record<string, 1 | 2 | 3 | 4> = {};
    const targetQuarter = (((base.period.quarter % 4) + 1) as 1 | 2 | 3 | 4);
    for (const id of signals.lateQuarterInvoiceIds!) reassign[id] = targetQuarter;
    out.push({
      id: 'defer_late_q_invoices',
      name: `Defer late-quarter invoices to Q${targetQuarter}`,
      parentId: 'baseline',
      levers: { ...defaultLevers(), periodReassignment: reassign },
    });
  }

  // 5) Exclude disputed bills — only if any exist.
  if ((signals.contestedBillIds ?? []).length > 0) {
    const incl: Record<string, boolean> = {};
    for (const id of signals.contestedBillIds!) incl[id] = false;
    out.push({
      id: 'exclude_contested_bills',
      name: 'Exclude contested bills from IVA soportado',
      parentId: 'baseline',
      levers: { ...defaultLevers(), deductionInclusion: incl },
    });
  }

  return out;
}

/** Merge a partial lever patch onto default levers. Used when the agent
 *  receives a user-added scenario from the LLM. */
export function leversFromPatch(patch: Partial<ScenarioLevers>): ScenarioLevers {
  return { ...defaultLevers(), ...patch };
}

/** Convenience — surface only invoices that landed in the last 5 days of the quarter. */
export function detectLateQuarterInvoices(base: BaseData): string[] {
  const { year, quarter } = base.period;
  // Quarter end: Q1 = Mar 31, Q2 = Jun 30, Q3 = Sep 30, Q4 = Dec 31
  const qEndMonth = quarter * 3;
  const qEndDay   = quarter === 1 ? 31 : quarter === 4 ? 31 : 30;
  const qEnd      = new Date(Date.UTC(year, qEndMonth - 1, qEndDay));
  const cutoff    = new Date(qEnd);
  cutoff.setUTCDate(qEnd.getUTCDate() - 5);
  const ids = new Set<string>();
  for (const l of base.invoiceLines) {
    const d = new Date(l.date);
    if (d >= cutoff && d <= qEnd) ids.add(l.invoiceId);
  }
  return Array.from(ids);
}

// silence the unused-import lint for Scenario in this file's header
export type _ScenarioRef = Scenario;
