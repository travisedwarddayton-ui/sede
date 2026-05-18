/**
 * Modelo 151 (Beckham IRNR) — pre-filing estimator LangGraph.
 *
 * Workflow: a user under the Régimen Especial de Trabajadores Desplazados
 * (LIRPF Art. 93, "Beckham law") gives us their Spanish-source income +
 * retentions and we return a liability estimate, 6-year clock status,
 * a comparison with what the standard IRPF would have cost, plus flags
 * for adjacent obligations Beckham filers regularly miss (Modelo 720,
 * wealth tax, ITSGF).
 *
 * No portal access required — pure computation + advisory. The graph is
 * invoked via the `compute_beckham_151_liability` tool from the Beckham
 * Modelo 151 sub-agent's chat loop.
 *
 * Tax rules implemented (year 2025, applies to filings made 2026):
 *
 *   LABOR INCOME (Spanish-source salary, director fees):
 *     24% × min(labor, 600_000) + 47% × max(0, labor − 600_000)
 *
 *   SAVINGS INCOME (Spanish-source — dividends, interest, capital gains,
 *   net rental — taxed at the regular savings-income brackets, NOT 24%):
 *     19% on first €6,000
 *     21% on €6,000 – €50,000
 *     23% on €50,000 – €200,000
 *     27% on €200,000 – €300,000
 *     28% above €300,000
 *
 *   FOREIGN INCOME: excluded from Spanish tax under Beckham. Reported
 *   here for informational purposes only and to drive Modelo 720 +
 *   wealth-tax flags.
 *
 *   6-YEAR CLOCK: from the year of Modelo 149 election. Years 1–6 are
 *   eligible; year 7+ rolls into the standard IRPF regime.
 */

import { StateGraph, Annotation, START, END } from '@langchain/langgraph';

// ---------------------------------------------------------------------------
// Constants — keep in one place so tax-year updates are diff-friendly.
// ---------------------------------------------------------------------------

const LABOR_BRACKET_BREAK_EUR = 600_000;
const LABOR_RATE_LOW          = 0.24;
const LABOR_RATE_HIGH         = 0.47;

/** Savings-income brackets — applied to Spanish-source capital + rental. */
const SAVINGS_BRACKETS = [
  { upTo:   6_000, rate: 0.19 },
  { upTo:  50_000, rate: 0.21 },
  { upTo: 200_000, rate: 0.23 },
  { upTo: 300_000, rate: 0.27 },
  { upTo: Infinity, rate: 0.28 },
] as const;

const BECKHAM_DURATION_YEARS = 6;

/** Spanish wealth-tax threshold — €700k national minimum; many regions higher. */
const WEALTH_TAX_NATIONAL_THRESHOLD_EUR = 700_000;

/** Solidarity-tax (ITSGF) threshold — applies from 2023 to net patrimonio > 3M€. */
const ITSGF_THRESHOLD_EUR = 3_000_000;

/** Modelo 720 — declare foreign assets if any category exceeds €50k. */
const MODELO_720_THRESHOLD_EUR = 50_000;

// ---------------------------------------------------------------------------
// Inputs / outputs
// ---------------------------------------------------------------------------

export interface BeckhamEstimatorInput {
  /** Tax year the return covers — e.g. 2025 for a return filed in 2026. */
  taxYear: number;
  /** Year the user filed the Modelo 149 election. Counts as year 1 of the 6. */
  modelo149ElectionYear: number;

  spanishLaborIncomeEur:        number;
  spanishLaborRetentionsEur:    number;

  spanishDirectorFeesEur?:      number;
  spanishCapitalGainsEur?:      number;
  spanishSavingsIncomeEur?:     number;   // dividends, interest
  spanishRentalNetIncomeEur?:   number;

  /** Reported for sanity / wealth-tax / Modelo 720 flagging — NOT taxed. */
  foreignIncomeDisclosedEur?:   number;

  /** Yes if any foreign asset class exceeds €50k. */
  foreignAssetsOver50k?:        'yes' | 'no' | 'unknown';

  /** Total net Spanish-located patrimony (for wealth-tax check). */
  spanishPatrimonyNetEur?:      number;

  notes?: string;
}

export type FlagSeverity = 'info' | 'warn' | 'error';

export interface AdvisoryFlag {
  code:     string;
  severity: FlagSeverity;
  message:  string;
}

export interface ChecklistItem {
  item:    string;
  status:  'have' | 'need';
}

export interface BeckhamEstimatorResult {
  taxYear: number;

  sixYearClock: {
    yearOfSix:    number;            // 1..7 (7 means expired)
    electionYear: number;
    finalYear:    number;
    status:       'active' | 'final-year' | 'expired';
  };

  liability: {
    labor: {
      eligibleAt24Eur: number;
      eligibleAt47Eur: number;
      taxAt24Eur:      number;
      taxAt47Eur:      number;
      totalLaborTaxEur:number;
      effectiveRate:   number;       // labor tax / labor income
    };
    capital: {
      taxableEur:      number;
      brackets:        Array<{ rangeFromEur: number; rangeToEur: number; amountInBracketEur: number; rate: number; taxEur: number }>;
      totalCapitalTaxEur: number;
    };
    totalLiabilityEur: number;
    retentionsEur:     number;
    netToPayEur:       number;       // positive = pay; negative = refund
    refundOrPayment:   'pay' | 'refund' | 'nil';
  };

  comparison: {
    beckhamTotalEur:   number;
    standardEstimateEur: number;     // rough — see notes
    savingsEur:        number;
    methodology:       string;
  };

  flags:     AdvisoryFlag[];
  checklist: ChecklistItem[];

  /** Human-readable single-paragraph summary the LLM can quote. */
  summary: string;
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const State = Annotation.Root({
  input: Annotation<BeckhamEstimatorInput>({ default: () => ({} as any), reducer: (_, v) => v }),

  // computed
  sixYearClock: Annotation<BeckhamEstimatorResult['sixYearClock'] | null>({ default: () => null, reducer: (_, v) => v }),
  spanishLaborEur:   Annotation<number>({ default: () => 0, reducer: (_, v) => v }),
  spanishCapitalEur: Annotation<number>({ default: () => 0, reducer: (_, v) => v }),
  liability:    Annotation<BeckhamEstimatorResult['liability']  | null>({ default: () => null, reducer: (_, v) => v }),
  comparison:   Annotation<BeckhamEstimatorResult['comparison'] | null>({ default: () => null, reducer: (_, v) => v }),
  flags:        Annotation<AdvisoryFlag[]>({ default: () => [],  reducer: (curr, next) => [...curr, ...next] }),
  checklist:    Annotation<ChecklistItem[]>({ default: () => [], reducer: (curr, next) => [...curr, ...next] }),

  result: Annotation<BeckhamEstimatorResult | null>({ default: () => null, reducer: (_, v) => v }),
});

type S = typeof State.State;
type U = Partial<S>;

// ---------------------------------------------------------------------------
// Node 1 — verify the 6-year window
// ---------------------------------------------------------------------------

function verify_window(s: S): U {
  const { taxYear, modelo149ElectionYear } = s.input;
  const yearOfSix = taxYear - modelo149ElectionYear + 1;    // election year = year 1
  const finalYear = modelo149ElectionYear + BECKHAM_DURATION_YEARS - 1;

  let status: 'active' | 'final-year' | 'expired';
  if      (yearOfSix < 1)               status = 'expired';   // pre-election or invalid input
  else if (yearOfSix > BECKHAM_DURATION_YEARS) status = 'expired';
  else if (yearOfSix === BECKHAM_DURATION_YEARS) status = 'final-year';
  else status = 'active';

  const flags: AdvisoryFlag[] = [];
  if (status === 'expired') {
    flags.push({
      code: 'BECKHAM_EXPIRED',
      severity: 'error',
      message: `Beckham regime expired after tax year ${finalYear}. You must file the standard IRPF (Modelo 100) from ${finalYear + 1} onwards, not Modelo 151.`,
    });
  } else if (status === 'final-year') {
    flags.push({
      code: 'BECKHAM_FINAL_YEAR',
      severity: 'warn',
      message: `This is your last Beckham year (year ${BECKHAM_DURATION_YEARS} of ${BECKHAM_DURATION_YEARS}). From ${finalYear + 1} you'll file standard IRPF. Time to plan: review foreign-asset positioning before year-end.`,
    });
  }

  if (modelo149ElectionYear <= 0 || Number.isNaN(modelo149ElectionYear)) {
    flags.push({
      code: 'MISSING_M149_YEAR',
      severity: 'error',
      message: 'Modelo 149 election year is missing or invalid. Beckham eligibility cannot be confirmed without it.',
    });
  }

  return {
    sixYearClock: {
      yearOfSix:     Math.max(1, Math.min(yearOfSix, BECKHAM_DURATION_YEARS + 1)),
      electionYear:  modelo149ElectionYear,
      finalYear,
      status,
    },
    flags,
  };
}

// ---------------------------------------------------------------------------
// Node 2 — sum Spanish-source income by kind
// ---------------------------------------------------------------------------

function compute_spanish_source(s: S): U {
  const i = s.input;
  const spanishLaborEur   = (i.spanishLaborIncomeEur ?? 0) + (i.spanishDirectorFeesEur ?? 0);
  const spanishCapitalEur =
      (i.spanishCapitalGainsEur    ?? 0)
    + (i.spanishSavingsIncomeEur   ?? 0)
    + (i.spanishRentalNetIncomeEur ?? 0);

  const flags: AdvisoryFlag[] = [];
  if (spanishLaborEur <= 0 && spanishCapitalEur <= 0) {
    flags.push({
      code: 'NO_SPANISH_SOURCE_INCOME',
      severity: 'warn',
      message: 'No Spanish-source income reported. If that\'s accurate the Beckham filing is mostly informational; double-check you have nothing classified as Spanish-source by mistake.',
    });
  }

  return { spanishLaborEur, spanishCapitalEur, flags };
}

// ---------------------------------------------------------------------------
// Node 3 — apply the bracket logic
// ---------------------------------------------------------------------------

function compute_liability(s: S): U {
  const labor   = s.spanishLaborEur;
  const capital = s.spanishCapitalEur;
  const retentions = s.input.spanishLaborRetentionsEur ?? 0;

  // Labor — flat 24%/47%
  const eligibleAt24 = Math.min(labor, LABOR_BRACKET_BREAK_EUR);
  const eligibleAt47 = Math.max(0, labor - LABOR_BRACKET_BREAK_EUR);
  const taxAt24      = round2(eligibleAt24 * LABOR_RATE_LOW);
  const taxAt47      = round2(eligibleAt47 * LABOR_RATE_HIGH);
  const totalLabor   = round2(taxAt24 + taxAt47);
  const effLaborRate = labor > 0 ? round4(totalLabor / labor) : 0;

  // Capital — progressive savings brackets
  const capitalBracketTax = applySavingsBrackets(capital);
  const totalCapital = round2(capitalBracketTax.reduce((a, b) => a + b.taxEur, 0));

  const totalLiability = round2(totalLabor + totalCapital);
  const net            = round2(totalLiability - retentions);
  const dir: 'pay' | 'refund' | 'nil' =
    net > 0.005 ? 'pay'  :
    net < -0.005 ? 'refund' : 'nil';

  return {
    liability: {
      labor: {
        eligibleAt24Eur: round2(eligibleAt24),
        eligibleAt47Eur: round2(eligibleAt47),
        taxAt24Eur:      taxAt24,
        taxAt47Eur:      taxAt47,
        totalLaborTaxEur: totalLabor,
        effectiveRate:    effLaborRate,
      },
      capital: {
        taxableEur:       round2(capital),
        brackets:         capitalBracketTax,
        totalCapitalTaxEur: totalCapital,
      },
      totalLiabilityEur: totalLiability,
      retentionsEur:     round2(retentions),
      netToPayEur:       net,
      refundOrPayment:   dir,
    },
  };
}

function applySavingsBrackets(amount: number): BeckhamEstimatorResult['liability']['capital']['brackets'] {
  if (amount <= 0) return [];
  const rows: BeckhamEstimatorResult['liability']['capital']['brackets'] = [];
  let remaining = amount;
  let from = 0;
  for (const b of SAVINGS_BRACKETS) {
    if (remaining <= 0) break;
    const width = b.upTo - from;
    const inHere = Math.min(remaining, width);
    rows.push({
      rangeFromEur:        round2(from),
      rangeToEur:          b.upTo === Infinity ? Infinity : round2(b.upTo),
      amountInBracketEur:  round2(inHere),
      rate:                b.rate,
      taxEur:              round2(inHere * b.rate),
    });
    remaining -= inHere;
    from = b.upTo;
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Node 4 — audit for Beckham-filer common mistakes
// ---------------------------------------------------------------------------

function audit_common_mistakes(s: S): U {
  const i = s.input;
  const flags: AdvisoryFlag[] = [];
  const checklist: ChecklistItem[] = [];

  // Foreign income disclosure
  if ((i.foreignIncomeDisclosedEur ?? 0) > 0) {
    flags.push({
      code: 'FOREIGN_INCOME_EXCLUDED',
      severity: 'info',
      message: `€${fmt(i.foreignIncomeDisclosedEur!)} of foreign income reported — under Beckham this is excluded from Spanish tax. Make sure none of it has been misclassified as Spanish-source elsewhere in your return.`,
    });
  }

  // Modelo 720 trigger
  if (i.foreignAssetsOver50k === 'yes') {
    flags.push({
      code: 'MODELO_720_REQUIRED',
      severity: 'warn',
      message: 'Foreign assets exceed €50k in at least one category — Modelo 720 must be filed by March 31 of the year after the asset was held. This is independent of Beckham and easy to miss.',
    });
    checklist.push({ item: 'File Modelo 720 (foreign asset declaration) by Mar 31', status: 'need' });
  } else if (i.foreignAssetsOver50k === 'unknown') {
    flags.push({
      code: 'MODELO_720_UNKNOWN',
      severity: 'warn',
      message: 'Foreign-asset status unknown. The €50k threshold applies separately to: bank accounts, securities/investments, and real estate. Confirm with the user.',
    });
  }

  // Wealth tax (Spanish-located patrimony — Beckham doesn't exempt this)
  const patrimony = i.spanishPatrimonyNetEur ?? 0;
  if (patrimony > WEALTH_TAX_NATIONAL_THRESHOLD_EUR) {
    flags.push({
      code: 'WEALTH_TAX_TRIGGERED',
      severity: 'warn',
      message: `Net Spanish patrimony €${fmt(patrimony)} exceeds the €${fmt(WEALTH_TAX_NATIONAL_THRESHOLD_EUR)} national wealth-tax threshold. Regional rules vary — Madrid bonifies 100%, others (Cataluña, Comunitat Valenciana) tax aggressively.`,
    });
    checklist.push({ item: 'Check regional wealth-tax obligation (separate from Modelo 151)', status: 'need' });
  }

  // ITSGF — solidarity tax on large patrimony
  if (patrimony > ITSGF_THRESHOLD_EUR) {
    flags.push({
      code: 'ITSGF_TRIGGERED',
      severity: 'warn',
      message: `Patrimony exceeds €${fmt(ITSGF_THRESHOLD_EUR)} — the Impuesto Temporal de Solidaridad de las Grandes Fortunas (ITSGF) applies. National, separate filing.`,
    });
    checklist.push({ item: 'File ITSGF (solidarity tax) — separate national filing', status: 'need' });
  }

  // Capital gains under Beckham caveat
  if ((i.spanishCapitalGainsEur ?? 0) > 0) {
    flags.push({
      code: 'CAPITAL_GAINS_SOURCE_CHECK',
      severity: 'info',
      message: 'Capital gains are taxed only if the asset is Spanish-source (Spanish equities, Spanish real estate). Gains from non-Spanish brokers / non-Spanish assets are excluded under Beckham — verify the source classification before filing.',
    });
  }

  // High earner → 47% bracket warning
  if (s.spanishLaborEur > LABOR_BRACKET_BREAK_EUR) {
    flags.push({
      code: 'OVER_600K_47PCT',
      severity: 'info',
      message: `Labor income exceeds €${fmt(LABOR_BRACKET_BREAK_EUR)}. The portion above pays 47% — a steep marginal rate. Confirm timing of bonus / RSU vesting; deferring to a non-Beckham year saves materially.`,
    });
  }

  // Always-on checklist items
  checklist.push(
    { item: 'Spanish payslips + retentions cert (Modelo 296 from employer)', status: 'have' },
    { item: 'Modelo 149 acuse (election filing receipt) — confirm Beckham status with AEAT', status: 'need' },
  );

  return { flags, checklist };
}

// ---------------------------------------------------------------------------
// Node 5 — quick comparison vs standard IRPF
// ---------------------------------------------------------------------------

function compare_vs_standard(s: S): U {
  const i = s.input;
  const labor   = s.spanishLaborEur;
  const capital = s.spanishCapitalEur;
  const foreign = i.foreignIncomeDisclosedEur ?? 0;

  // Beckham total = labor at 24/47 + capital at savings brackets (foreign excluded)
  const beckhamTotal = s.liability?.totalLiabilityEur ?? 0;

  // Standard IRPF estimate — labor at 2025 general brackets, capital at savings,
  // foreign included at general/savings as applicable (assume labor-like for
  // simplicity — most foreign income would be employment/pension).
  // Marginal brackets aren't simple progressive; this is a deliberate
  // approximation flagged in `methodology`.
  const standardLabor   = applyGeneralIrpfBrackets(labor + foreign);
  const standardCapital = applySavingsBrackets(capital).reduce((a, b) => a + b.taxEur, 0);
  const standardEstimate = round2(standardLabor + standardCapital);

  const savings = round2(standardEstimate - beckhamTotal);

  return {
    comparison: {
      beckhamTotalEur:     beckhamTotal,
      standardEstimateEur: standardEstimate,
      savingsEur:          savings,
      methodology:
        'Standard-IRPF estimate uses 2025 general-rate brackets applied to labor + foreign income, plus savings-income brackets on capital. ' +
        'Does NOT model regional surcharges, family deductions, or pension contributions. Use as order-of-magnitude only — a precise comparison needs a full Modelo 100 simulation.',
    },
  };
}

/** 2025 standard IRPF general-rate brackets (state portion only — regional varies). */
function applyGeneralIrpfBrackets(amount: number): number {
  if (amount <= 0) return 0;
  const brackets = [
    { upTo:  12_450, rate: 0.19 },
    { upTo:  20_200, rate: 0.24 },
    { upTo:  35_200, rate: 0.30 },
    { upTo:  60_000, rate: 0.37 },
    { upTo: 300_000, rate: 0.45 },
    { upTo: Infinity, rate: 0.47 },
  ];
  let remaining = amount;
  let from = 0;
  let tax  = 0;
  for (const b of brackets) {
    if (remaining <= 0) break;
    const width = b.upTo - from;
    const inHere = Math.min(remaining, width);
    tax += inHere * b.rate;
    remaining -= inHere;
    from = b.upTo;
  }
  return round2(tax);
}

// ---------------------------------------------------------------------------
// Node 6 — render the final summary structure
// ---------------------------------------------------------------------------

function render_summary(s: S): U {
  if (!s.sixYearClock || !s.liability || !s.comparison) {
    throw new Error('render_summary: required prior state missing');
  }
  const summary = composeSummaryParagraph(s);
  return {
    result: {
      taxYear:      s.input.taxYear,
      sixYearClock: s.sixYearClock,
      liability:    s.liability,
      comparison:   s.comparison,
      flags:        s.flags,
      checklist:    s.checklist,
      summary,
    },
  };
}

function composeSummaryParagraph(s: S): string {
  const liab = s.liability!;
  const cmp  = s.comparison!;
  const clk  = s.sixYearClock!;
  const dir  = liab.refundOrPayment;
  const dirText = dir === 'pay'    ? `pay €${fmt(liab.netToPayEur)}`
              : dir === 'refund' ? `receive a refund of €${fmt(-liab.netToPayEur)}`
              : 'have nothing to pay or refund';
  const clkText = clk.status === 'expired'    ? `Beckham regime expired after ${clk.finalYear}.`
              : clk.status === 'final-year' ? `Year ${clk.yearOfSix} of ${BECKHAM_DURATION_YEARS} (final year).`
              : `Year ${clk.yearOfSix} of ${BECKHAM_DURATION_YEARS}.`;
  return (
    `${clkText} ` +
    `Total Beckham liability: €${fmt(liab.totalLiabilityEur)} ` +
    `(€${fmt(liab.labor.totalLaborTaxEur)} labor at avg ${(liab.labor.effectiveRate * 100).toFixed(1)}% + €${fmt(liab.capital.totalCapitalTaxEur)} capital). ` +
    `Retentions paid: €${fmt(liab.retentionsEur)}, so you'll ${dirText}. ` +
    `Estimated savings vs standard IRPF: €${fmt(cmp.savingsEur)} (rough — see methodology note).`
  );
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function round2(n: number): number { return Math.round(n * 100) / 100; }
function round4(n: number): number { return Math.round(n * 10_000) / 10_000; }
function fmt(n: number): string {
  return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// ---------------------------------------------------------------------------
// Graph wiring
// ---------------------------------------------------------------------------

export function buildBeckhamEstimatorGraph() {
  const g = new StateGraph(State)
    .addNode('verify_window',          verify_window)
    .addNode('compute_spanish_source', compute_spanish_source)
    .addNode('compute_liability',      compute_liability)
    .addNode('audit_common_mistakes',  audit_common_mistakes)
    .addNode('compare_vs_standard',    compare_vs_standard)
    .addNode('render_summary',         render_summary);

  g.addEdge(START,                       'verify_window');
  g.addEdge('verify_window',             'compute_spanish_source');
  g.addEdge('compute_spanish_source',    'compute_liability');
  g.addEdge('compute_liability',         'audit_common_mistakes');
  g.addEdge('audit_common_mistakes',     'compare_vs_standard');
  g.addEdge('compare_vs_standard',       'render_summary');
  g.addEdge('render_summary',            END);

  return g.compile();
}

export async function runBeckhamEstimator(
  input: BeckhamEstimatorInput,
): Promise<BeckhamEstimatorResult> {
  const graph = buildBeckhamEstimatorGraph();
  const final = await graph.invoke({ input });
  if (!final.result) throw new Error('Beckham estimator returned no result');
  return final.result;
}
