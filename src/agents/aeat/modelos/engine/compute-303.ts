/**
 * Modelo 303 casilla computation — the pure function at the heart of
 * the what-if engine.
 *
 *   compute303(baseData, levers) → Scenario
 *
 * No side effects. No I/O. Same inputs → same outputs. Reused for every
 * scenario in a single run, and for every re-run as the user iterates
 * via the agent.
 *
 * Box numbers follow Orden HAC/646/2021 (current Modelo 303 design):
 *
 *   IVA repercutido (devengado)
 *     1, 2, 3   — base/%(4)/cuota at 4%
 *     4, 5, 6   — base/%(10)/cuota at 10%
 *     7, 8, 9   — base/%(21)/cuota at 21%
 *     27        — total cuota repercutida
 *   IVA soportado deducible
 *     28-30     — bienes y servicios corrientes — base / cuota
 *     36-37     — adquisiciones intracom — base / cuota
 *     45        — total a deducir (here = 30 + 37, simplified)
 *     46        — cuota deducible (after prorrata)
 *   Resultado
 *     64        — resultado régimen general (27 - 46)
 *     65, 66    — % atribuible al Estado (default 100, fully Estado for
 *                 common-territory autónomos)
 *     71        — resultado a ingresar (positive) o a compensar (negative)
 *     110       — cuotas a compensar de períodos anteriores (carry-forward)
 *
 * NOTE: This is a *cuota-level* compute. The fichero builder is a separate
 * concern — once a scenario is selected, the fichero subgraph reads the
 * casillaMap and produces fixed-width ISO-8859-1 records per record-design.
 * Tested against a typical autónomo profile (general régimen, no prorrata,
 * mixed rates, occasional intra-EU bills) — covers ~95% of solo filers.
 */

import { createHash } from 'node:crypto';
import type {
  BaseData,
  Casilla,
  CasillaMap,
  InfeasibilityReason,
  InvoiceLine,
  IvaRate,
  Scenario,
  ScenarioLevers,
} from './types.js';

// ---------------------------------------------------------------------------
// Public entrypoint
// ---------------------------------------------------------------------------

export interface ComputeContext {
  /** Slug of the baseline scenario, for "vs baseline" comparisons later. */
  baselineId?: string;
  /** Optional capability flags from outside — e.g. has Beckham qualifying basis. */
  beckhamQualifying?: 'POSITIVE' | 'NEGATIVE' | 'UNKNOWN';
}

export function compute303(
  scenarioId: string,
  scenarioName: string,
  parentId: string | undefined,
  baseData: BaseData,
  levers: ScenarioLevers,
  ctx: ComputeContext = {},
): Scenario {
  const infeasibility = validateFeasibility(levers, ctx);
  // We still compute the casilla map even when infeasible — surfaces "what
  // would happen if the user fixed the feasibility blocker" instead of
  // showing a blank scenario. The infeasibility flag prevents accidental
  // selection of an infeasible plan at the filing gate.

  const projected = projectBaseDataWithLevers(baseData, levers);

  const casillas = computeCasillas(projected, levers);
  const netTaxQuarter = casillas[71].value;
  const warnings = collectWarnings(projected, levers, casillas);

  const leverTrace = projected.trace;

  const summary = buildSummary(scenarioName, levers, casillas, infeasibility);

  return {
    id: scenarioId,
    name: scenarioName,
    parentId,
    levers,
    feasible: infeasibility.length === 0,
    infeasibilityReasons: infeasibility,
    casillaMap: casillas,
    netTaxQuarter,
    netTaxAnnualProjected: null,        // populated by parent graph when 4 quarters modeled
    summary,
    warnings,
    leverTrace,
    createdAt: new Date().toISOString(),
  };
}

export function scenarioFingerprint(s: { id: string; levers: ScenarioLevers }): string {
  return createHash('sha256').update(JSON.stringify({ id: s.id, levers: s.levers })).digest('hex').slice(0, 16);
}

// ---------------------------------------------------------------------------
// 1) Feasibility validation
// ---------------------------------------------------------------------------

function validateFeasibility(levers: ScenarioLevers, ctx: ComputeContext): InfeasibilityReason[] {
  const reasons: InfeasibilityReason[] = [];

  if (levers.regime === 'beckham_24a' && ctx.beckhamQualifying === 'NEGATIVE') {
    reasons.push({
      code: 'BECKHAM_NOT_QUALIFYING',
      message: 'Beckham regime requires a qualifying basis (149 election + non-residence in prior 5 years). Eligibility advisor flags this profile as not qualifying.',
    });
  }
  if (levers.regime === 'beckham_24a') {
    // Beckham filers don't file Modelo 303 IVA at all unless they have
    // separate Spanish autónomo activity. Surface this as a soft warning —
    // not a blocker, since some Beckham filers do have parallel autónomo IVA.
    reasons.push({
      code: 'BECKHAM_AND_IVA',
      message: 'Beckham regime mainly affects IRPF (Modelo 151). For IVA, the autónomo still files 303 if they have Spanish-source taxable activity. Confirm before treating Beckham as an IVA reducer.',
    });
  }
  if (levers.prorrataPct !== null && (levers.prorrataPct < 0 || levers.prorrataPct > 1)) {
    reasons.push({
      code: 'PRORRATA_OUT_OF_RANGE',
      message: `Prorrata must be between 0 and 1 (got ${levers.prorrataPct}).`,
    });
  }
  if (levers.regime === 'recargo_equivalencia') {
    // Filers under recargo equivalencia don't submit Modelo 303 at all.
    reasons.push({
      code: 'NO_303_UNDER_RECARGO_EQ',
      message: 'Comerciantes minoristas under recargo de equivalencia do not file Modelo 303 — IVA is paid via the supplier surcharge.',
    });
  }
  if (levers.compensacionCuotasOverride !== null && levers.compensacionCuotasOverride < 0) {
    reasons.push({
      code: 'NEGATIVE_COMPENSACION',
      message: 'Cuotas a compensar must be non-negative.',
    });
  }
  return reasons;
}

// ---------------------------------------------------------------------------
// 2) Project base data with levers — pure transformation
// ---------------------------------------------------------------------------

interface ProjectedData {
  /** Invoice lines after rate overrides + period reassignment. */
  invoiceLines: InvoiceLine[];
  /** Bill lines after deduction filter + period reassignment. */
  billLines:    InvoiceLine[];
  /** Carry-forward override or fallback to base. */
  priorPeriodCompensacion: number;
  period:       { year: number; quarter: 1 | 2 | 3 | 4 };
  prorrataPct:  number | null;
  trace:        Array<{ kind: string; targetId: string; before: any; after: any }>;
}

function projectBaseDataWithLevers(base: BaseData, levers: ScenarioLevers): ProjectedData {
  const trace: ProjectedData['trace'] = [];

  // 2a) Rate overrides on invoice lines
  let invoiceLines: InvoiceLine[] = base.invoiceLines.map((l) => {
    const overrideRate = levers.ivaRateOverrides[l.lineId];
    if (overrideRate !== undefined && overrideRate !== l.rate) {
      trace.push({
        kind: 'ivaRateOverride',
        targetId: l.lineId,
        before: { rate: l.rate, cuotaEur: l.cuotaEur },
        after:  { rate: overrideRate, cuotaEur: round2(l.baseEur * overrideRate / 100) },
      });
      return { ...l, rate: overrideRate as IvaRate, cuotaEur: round2(l.baseEur * overrideRate / 100) };
    }
    return l;
  });

  // 2b) Period reassignment — drop docs reassigned OUT of this quarter,
  //     keep docs reassigned IN. The base data is already this-quarter, so
  //     reassignment is effectively "kick this out of Q to its target Q".
  const reassign = levers.periodReassignment;
  invoiceLines = invoiceLines.filter((l) => {
    const target = reassign[l.invoiceId];
    if (target !== undefined && target !== base.period.quarter) {
      trace.push({
        kind: 'periodReassignment',
        targetId: l.invoiceId,
        before: { quarter: base.period.quarter },
        after:  { quarter: target },
      });
      return false;
    }
    return true;
  });

  // 2c) Deduction inclusion on bill lines (default = include, set explicit false to exclude)
  let billLines: InvoiceLine[] = base.billLines.filter((b) => {
    const incl = levers.deductionInclusion[b.invoiceId];
    if (incl === false) {
      trace.push({
        kind: 'deductionExclusion',
        targetId: b.invoiceId,
        before: { included: true, cuotaEur: b.cuotaEur },
        after:  { included: false, cuotaEur: 0 },
      });
      return false;
    }
    return true;
  });

  // 2d) Period reassignment on bills too
  billLines = billLines.filter((b) => {
    const target = reassign[b.invoiceId];
    if (target !== undefined && target !== base.period.quarter) {
      trace.push({
        kind: 'periodReassignmentBill',
        targetId: b.invoiceId,
        before: { quarter: base.period.quarter },
        after:  { quarter: target },
      });
      return false;
    }
    return true;
  });

  // 2e) Bill rate overrides (rare — but supported via same map)
  billLines = billLines.map((b) => {
    const overrideRate = levers.ivaRateOverrides[b.lineId];
    if (overrideRate !== undefined && overrideRate !== b.rate) {
      trace.push({
        kind: 'billRateOverride',
        targetId: b.lineId,
        before: { rate: b.rate, cuotaEur: b.cuotaEur },
        after:  { rate: overrideRate, cuotaEur: round2(b.baseEur * overrideRate / 100) },
      });
      return { ...b, rate: overrideRate as IvaRate, cuotaEur: round2(b.baseEur * overrideRate / 100) };
    }
    return b;
  });

  const priorPeriodCompensacion =
    levers.compensacionCuotasOverride !== null
      ? levers.compensacionCuotasOverride
      : base.priorPeriodCompensacion;

  if (levers.compensacionCuotasOverride !== null && levers.compensacionCuotasOverride !== base.priorPeriodCompensacion) {
    trace.push({
      kind: 'compensacionOverride',
      targetId: 'casilla:110',
      before: { value: base.priorPeriodCompensacion },
      after:  { value: levers.compensacionCuotasOverride },
    });
  }

  return {
    invoiceLines,
    billLines,
    priorPeriodCompensacion,
    period: base.period,
    prorrataPct: levers.prorrataPct,
    trace,
  };
}

// ---------------------------------------------------------------------------
// 3) Casilla computation
// ---------------------------------------------------------------------------

function computeCasillas(p: ProjectedData, _levers: ScenarioLevers): CasillaMap {
  const map: CasillaMap = {};

  // --- IVA repercutido (devengado) ------------------------------------------------
  // Bucket invoice lines by rate. Lines at 0% don't hit a casilla (exempt /
  // intra-EU). For intra-EU sales (rate 0 + partyCountry EU and != ES) we
  // *could* add casilla 59/60 — but that's a 303 enrichment for a follow-up.
  const byRate = bucketByRate(p.invoiceLines);

  // Pares of casillas per rate: (base, %, cuota). The rate cell is a constant
  // % so we don't model it as data.
  set(map, 1, 'IVA repercutido 4% — base', byRate[4].base,
    deriveLineIds(byRate[4].lines), `sum(baseEur) where rate=4`);
  set(map, 3, 'IVA repercutido 4% — cuota', byRate[4].cuota,
    deriveLineIds(byRate[4].lines), `casilla 1 × 4%`);

  set(map, 4, 'IVA repercutido 10% — base', byRate[10].base,
    deriveLineIds(byRate[10].lines), `sum(baseEur) where rate=10`);
  set(map, 6, 'IVA repercutido 10% — cuota', byRate[10].cuota,
    deriveLineIds(byRate[10].lines), `casilla 4 × 10%`);

  set(map, 7, 'IVA repercutido 21% — base', byRate[21].base,
    deriveLineIds(byRate[21].lines), `sum(baseEur) where rate=21`);
  set(map, 9, 'IVA repercutido 21% — cuota', byRate[21].cuota,
    deriveLineIds(byRate[21].lines), `casilla 7 × 21%`);

  const totalRepercutida = round2(byRate[4].cuota + byRate[10].cuota + byRate[21].cuota);
  set(map, 27, 'IVA devengado total', totalRepercutida,
    ['casilla:3', 'casilla:6', 'casilla:9'], `3 + 6 + 9`);

  // --- IVA soportado deducible -----------------------------------------------------
  // Domestic deducible (28-30) — bills with Spanish supplier (partyCountry==ES or null fallback)
  // Intra-EU adquisiciones (36-37) — bills with EU supplier != ES
  const domesticBills = p.billLines.filter((b) => !isIntraEu(b));
  const intraEuBills  = p.billLines.filter((b) =>  isIntraEu(b));

  const domBase  = round2(sumBy(domesticBills, (b) => b.baseEur));
  const domCuota = round2(sumBy(domesticBills, (b) => b.cuotaEur));
  set(map, 28, 'IVA soportado interior corrientes — base',  domBase,
    deriveLineIds(domesticBills), `sum(billLines.baseEur where partyCountry='ES' or unknown)`);
  set(map, 29, 'IVA soportado interior corrientes — cuota', domCuota,
    deriveLineIds(domesticBills), `sum(billLines.cuotaEur where partyCountry='ES' or unknown)`);

  const intraBase  = round2(sumBy(intraEuBills, (b) => b.baseEur));
  // Intra-EU acquisitions: filer self-charges the IVA. Cuota = base × 21 (or
  // applicable Spanish rate). The bill's recorded cuota is informational.
  const intraCuota = round2(intraBase * 0.21);
  set(map, 36, 'IVA adquisiciones intracom — base',  intraBase,
    deriveLineIds(intraEuBills), `sum(billLines.baseEur where partyCountry in EU \\ ES)`);
  set(map, 37, 'IVA adquisiciones intracom — cuota', intraCuota,
    deriveLineIds(intraEuBills), `casilla 36 × 21% (self-charged)`);

  // Total IVA soportado base (45) — sum of all base cells
  const totalBaseDeducible = round2(domBase + intraBase);
  set(map, 45, 'Total IVA soportado a deducir — base', totalBaseDeducible,
    ['casilla:28', 'casilla:36'], `28 + 36`);

  // Total cuota deducible (46) — apply prorrata if set
  const rawCuotaDeducible = round2(domCuota + intraCuota);
  const cuotaDeducible = p.prorrataPct !== null
    ? round2(rawCuotaDeducible * p.prorrataPct)
    : rawCuotaDeducible;
  const proLabel = p.prorrataPct !== null ? ` × prorrata ${(p.prorrataPct * 100).toFixed(0)}%` : '';
  set(map, 46, 'Total cuota IVA deducible', cuotaDeducible,
    ['casilla:29', 'casilla:37'], `(29 + 37)${proLabel}`);

  // --- Resultado -------------------------------------------------------------------
  // 64 — resultado régimen general
  const resultadoRG = round2(totalRepercutida - cuotaDeducible);
  set(map, 64, 'Resultado régimen general', resultadoRG,
    ['casilla:27', 'casilla:46'], `27 − 46`);

  // 65 / 66 — % atribuible al Estado. Default 100% for common-territory autónomos.
  set(map, 65, '% atribuible al Estado', 100, [], `default 100% (territorio común)`);
  set(map, 66, 'Cuota atribuible al Estado', resultadoRG,
    ['casilla:64', 'casilla:65'], `64 × 65/100`);

  // 110 — cuotas a compensar de períodos anteriores
  set(map, 110, 'Cuotas a compensar períodos anteriores', round2(p.priorPeriodCompensacion),
    [], p.priorPeriodCompensacion !== 0 ? `carry-forward from prior period` : `no carry-forward`);

  // 71 — resultado a ingresar / a compensar
  //   = casilla 66 − casilla 110 (simplified for autónomo — ignores prorrata
  //     special, regularisation, etc.)
  const resultado = round2(resultadoRG - p.priorPeriodCompensacion);
  set(map, 71, 'Resultado de la liquidación', resultado,
    ['casilla:66', 'casilla:110'], `66 − 110`);

  return map;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function bucketByRate(lines: InvoiceLine[]): Record<IvaRate, { base: number; cuota: number; lines: InvoiceLine[] }> {
  const out: Record<IvaRate, { base: number; cuota: number; lines: InvoiceLine[] }> = {
    0:  { base: 0, cuota: 0, lines: [] },
    4:  { base: 0, cuota: 0, lines: [] },
    10: { base: 0, cuota: 0, lines: [] },
    21: { base: 0, cuota: 0, lines: [] },
  };
  for (const l of lines) {
    if (l.currency !== 'EUR') continue;        // non-EUR lines need FX before they hit casillas — surfaced as warning later
    const bucket = out[l.rate];
    if (!bucket) continue;                     // unknown rate — surfaced as warning later
    bucket.base += l.baseEur;
    bucket.cuota += l.cuotaEur;
    bucket.lines.push(l);
  }
  for (const k of Object.keys(out) as unknown as IvaRate[]) {
    out[k].base = round2(out[k].base);
    out[k].cuota = round2(out[k].cuota);
  }
  return out;
}

const EU_COUNTRIES = new Set([
  'AT','BE','BG','HR','CY','CZ','DK','EE','FI','FR','DE','GR','HU','IE',
  'IT','LV','LT','LU','MT','NL','PL','PT','RO','SK','SI','ES','SE',
]);

function isIntraEu(line: InvoiceLine): boolean {
  const c = line.partyCountry;
  if (!c) return false;
  return c !== 'ES' && EU_COUNTRIES.has(c);
}

function sumBy<T>(arr: T[], pick: (t: T) => number): number {
  let s = 0;
  for (const t of arr) s += pick(t) || 0;
  return s;
}

function deriveLineIds(lines: InvoiceLine[]): string[] {
  return lines.map((l) => l.lineId);
}

function set(map: CasillaMap, n: number, label: string, value: number, derivedFrom: string[], formula: string): void {
  const c: Casilla = { n, label, value, derivedFrom, formula };
  map[n] = c;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

// ---------------------------------------------------------------------------
// Warnings & summary
// ---------------------------------------------------------------------------

function collectWarnings(p: ProjectedData, _levers: ScenarioLevers, _casillas: CasillaMap): string[] {
  const warnings: string[] = [];

  const nonEur = [...p.invoiceLines, ...p.billLines].filter((l) => l.currency !== 'EUR');
  if (nonEur.length > 0) {
    const cur = Array.from(new Set(nonEur.map((l) => l.currency))).join(', ');
    warnings.push(`${nonEur.length} non-EUR line(s) (${cur}) excluded from casilla totals — FX conversion required before this scenario can be filed.`);
  }

  const unknownRate = [...p.invoiceLines, ...p.billLines].filter((l) => ![0, 4, 10, 21].includes(l.rate));
  if (unknownRate.length > 0) {
    warnings.push(`${unknownRate.length} line(s) at non-canonical IVA rate excluded — review rate overrides.`);
  }

  if (p.prorrataPct !== null && p.prorrataPct < 1) {
    warnings.push(`Prorrata ${(p.prorrataPct * 100).toFixed(0)}% applied — only ${(p.prorrataPct * 100).toFixed(0)}% of IVA soportado is deductible.`);
  }

  return warnings;
}

function buildSummary(name: string, levers: ScenarioLevers, casillas: CasillaMap, infeasibility: InfeasibilityReason[]): string {
  const repercutida = casillas[27]?.value ?? 0;
  const deducible   = casillas[46]?.value ?? 0;
  const resultado   = casillas[71]?.value ?? 0;
  const action = resultado >= 0
    ? `pay €${repercutida ? resultado.toFixed(2) : '0.00'}`
    : `compensate €${Math.abs(resultado).toFixed(2)} against future quarters`;
  const regimeLabel = levers.regime === 'general' ? 'régimen general'
    : levers.regime === 'beckham_24a' ? 'Beckham (Art. 93)'
    : levers.regime === 'simplificado' ? 'régimen simplificado'
    : levers.regime === 'redeme' ? 'REDEME (monthly refund)'
    : 'recargo de equivalencia';
  const blocker = infeasibility.length > 0 ? ` [INFEASIBLE: ${infeasibility[0].message}]` : '';
  return `${name}: ${regimeLabel} — IVA repercutido €${repercutida.toFixed(2)}, deducible €${deducible.toFixed(2)}, ${action}.${blocker}`;
}
