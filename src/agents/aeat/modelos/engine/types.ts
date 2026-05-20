/**
 * Modelo what-if engine — shared types.
 *
 * The engine treats every Spanish tax modelo (303, 130, 390, 349, …) as a
 * pure projection: (baseData, scenarioLevers) → casillaMap → ficheroBytes.
 *
 * Every projection is a named Scenario. The user runs N scenarios in
 * parallel against the same canonical Holded snapshot, compares them
 * side-by-side, and only one (the selected one) ever walks the AEAT
 * submission gate. Discarded scenarios stay in the tenant graph as
 * `:Modelo303Scenario` history so the user can revisit why a given
 * filing was chosen.
 *
 * The 8 tax-structure levers are deliberately typed — each is a finite
 * surface the user can change. Free-text "what if X" prompts get mapped
 * onto these structured fields by the LLM before re-entering the graph.
 */

import type { TenantId } from '../../../../core/types/branded.js';

// ---------------------------------------------------------------------------
// Base data — canonical, read-only snapshot pulled once per run
// ---------------------------------------------------------------------------

export type IvaRate = 0 | 4 | 10 | 21;

export interface InvoiceLine {
  /** Stable Holded line id — used as the key for ivaRateOverrides. */
  lineId:       string;
  /** Parent invoice id — for grouping + reassignment levers. */
  invoiceId:    string;
  /** Issue date (devengo) of the parent invoice — used for period filtering. */
  date:         string;        // ISO YYYY-MM-DD
  /** Currency on the invoice — non-EUR lines need conversion before they hit casillas. */
  currency:     string;
  /** Net amount in EUR (FX-converted at line date). */
  baseEur:      number;
  /** IVA rate as charged by the issuer (the canonical rate). */
  rate:         IvaRate;
  /** Issued cuota IVA (= baseEur * rate / 100). */
  cuotaEur:     number;
  /** Customer / supplier label (for UI surfacing). */
  partyName:    string;
  /** Customer country (ES / DE / US / …) — drives intra-EU classification. */
  partyCountry: string | null;
  /** Free-text description — surfaced in scenario UI for context. */
  description:  string;
}

export interface BaseData {
  tenantId:        TenantId;
  period:          { year: number; quarter: 1 | 2 | 3 | 4 };
  holdedSnapshotId:string;       // id we can quote to prove what data we read
  invoiceLines:    InvoiceLine[];// issued (IVA repercutido side)
  billLines:       InvoiceLine[];// received (IVA soportado deducible side)
  /** Carry-forward cuotas a compensar from prior period (casilla 110). */
  priorPeriodCompensacion: number;
  /** Holded contact countries observed in this snapshot — for intra-EU detection. */
  intraEuPartyIds: string[];
}

// ---------------------------------------------------------------------------
// Scenario levers — the 8 typed knobs
// ---------------------------------------------------------------------------

export type RegimeChoice =
  | 'general'
  | 'beckham_24a'
  | 'simplificado'
  | 'redeme'
  | 'recargo_equivalencia';

export interface ScenarioLevers {
  /** Lever 1 — tax regime applied to the period. */
  regime: RegimeChoice;
  /** Lever 2 — line-level VAT rate reclassifications (lineId → new rate). */
  ivaRateOverrides: Record<string, IvaRate>;
  /** Lever 3 — include/exclude individual bills from the deducible side. */
  deductionInclusion: Record<string, boolean>;
  /** Lever 4 — mixed-activity proration (0..1). Null = no prorrata. */
  prorrataPct: number | null;
  /** Lever 5 — legitimate devengo period reassignment (docId → target quarter). */
  periodReassignment: Record<string, 1 | 2 | 3 | 4>;
  /** Lever 6 — opt in to Modelo 349 (intra-EU recap). Doesn't change 303 cuotas but flags downstream filings. */
  modelo349OptIn: boolean;
  /** Lever 7 — extra cuotas a compensar carried forward to fold into casilla 110. */
  compensacionCuotasOverride: number | null;
  /** Lever 8 — Verifactu mode (voluntary vs mandatory; relevant 2026-07 forward). */
  verifactuMode: 'voluntary' | 'mandatory';
}

export function defaultLevers(): ScenarioLevers {
  return {
    regime: 'general',
    ivaRateOverrides: {},
    deductionInclusion: {},
    prorrataPct: null,
    periodReassignment: {},
    modelo349OptIn: false,
    compensacionCuotasOverride: null,
    verifactuMode: 'voluntary',
  };
}

// ---------------------------------------------------------------------------
// Casilla map — Modelo 303 output positions
// ---------------------------------------------------------------------------

/** A single Modelo 303 box (casilla). Number is the AEAT-printed box id. */
export interface Casilla {
  n:         number;          // box number per Orden HAC/646/2021
  label:     string;          // short human label
  value:     number;          // computed EUR amount
  derivedFrom?: string[];     // lineIds / billIds / "casilla:X" references
  formula?:  string;          // human-readable derivation
}

export type CasillaMap = Record<number, Casilla>;

// ---------------------------------------------------------------------------
// Scenario + comparison
// ---------------------------------------------------------------------------

export interface InfeasibilityReason {
  code: string;
  message: string;
}

export interface Scenario {
  id:         string;                  // stable slug e.g. "baseline", "with_beckham", "user_q4_defer"
  name:       string;                  // human label
  parentId?:  string;                  // tree of variants
  levers:     ScenarioLevers;
  feasible:   boolean;
  infeasibilityReasons: InfeasibilityReason[];
  casillaMap: CasillaMap;
  /** Net result casilla 71 — positive = to pay, negative = refund/compensate. */
  netTaxQuarter: number;
  /** Annual projection if the other 3 quarters are modeled separately; null otherwise. */
  netTaxAnnualProjected: number | null;
  summary:    string;
  warnings:   string[];
  /** Per-line classification trace — surfaces which invoices applied which lever. */
  leverTrace: Array<{ kind: string; targetId: string; before: any; after: any }>;
  createdAt:  string;
}

export interface ScenarioComparison {
  scenarioId: string;
  name:       string;
  feasible:   boolean;
  infeasibilityReasons: InfeasibilityReason[];
  netTaxQuarter: number;
  netTaxAnnualProjected: number | null;
  vsBaselineDelta: number;             // negative = saves money vs baseline
  leversApplied: ScenarioLevers;
  rank:       number;                  // 1 = lowest tax, only among feasible
  warnings:   string[];
}

// ---------------------------------------------------------------------------
// Engine result
// ---------------------------------------------------------------------------

export interface Modelo303Result {
  tenantId:     TenantId;
  period:       { year: number; quarter: 1 | 2 | 3 | 4 };
  runId:        string;                // sha256 of (tenantId, period, holdedSnapshotId, t0)
  scenarios:    Scenario[];
  comparison:   ScenarioComparison[];
  /** The scenario the user has selected to file — set only via interrupt resume. */
  selectedScenarioId: string | null;
  /** Whether a submission has been performed. */
  filingState: 'drafting' | 'comparing' | 'selected' | 'submitted' | 'done';
  /** Plain-English summary the LLM can quote without paraphrasing. */
  summary:     string;
  /** Chart manifest the agent renders — comparison + per-scenario casilla diff. */
  chartManifest: Modelo303ChartSpec[];
  diagnostics:  {
    invoiceLinesLoaded: number;
    billLinesLoaded:    number;
    scenariosComputed:  number;
    feasibleCount:      number;
    holdedSnapshotId:   string;
  };
}

export type Modelo303ChartSpec =
  | { type: 'kpi';        title: string; subtitle?: string; unit?: string; value: number }
  | { type: 'comparison'; title: string; subtitle?: string; rows: Modelo303ComparisonRow[] }
  | { type: 'casillas';   title: string; subtitle?: string; scenarioId: string; rows: Array<{ n: number; label: string; value: number; deltaVsBaseline?: number }> }
  | { type: 'levers';     title: string; subtitle?: string; scenarioId: string; rows: Array<{ kind: string; description: string }> };

export interface Modelo303ComparisonRow {
  scenarioId: string;
  name:       string;
  netTaxQuarter: number;
  vsBaselineDelta: number;
  rank:       number | null;
  feasible:   boolean;
  infeasibilityNote?: string;
  warnings:   string[];
}

// ---------------------------------------------------------------------------
// Inputs at graph invocation
// ---------------------------------------------------------------------------

export interface Modelo303RunInput {
  tenantId: TenantId;
  period:   { year: number; quarter: 1 | 2 | 3 | 4 };
  /** Optional extra scenarios the user has added via the agent. */
  additionalScenarios?: Array<{
    id:     string;
    name:   string;
    parentId?: string;
    levers: Partial<ScenarioLevers>;
  }>;
}
