/**
 * Modelo 303 — what-if super-flow LangGraph.
 *
 * Engineered for tax-structure iteration. Pipeline:
 *
 *   load_base_data
 *     → pull this quarter's invoice + bill lines from Holded
 *       (canonical Toast-of-the-Spanish-world: machine-collected from the
 *       user's Holded tenant, not user-entered into the agent)
 *
 *   load_signals
 *     → read :BeckhamSignal/QUALIFYING_BASIS from the tenant graph
 *     → detect late-quarter invoices (last 5 days of Q)
 *     → detect contested bills (currently a stub — Holded doesn't expose
 *       the flag yet; future enrichment)
 *
 *   seed_scenarios
 *     → baseline (always)
 *     → with_beckham (if Beckham signal positive)
 *     → with_redeme (if intra-EU bills OR annual turnover ≥ €6M)
 *     → defer_late_q_invoices (if any)
 *     → exclude_contested_bills (if any)
 *     → + any additionalScenarios passed by the user via the agent
 *
 *   compute_all_scenarios
 *     → for each scenario: validateFeasibility → projectBaseDataWithLevers
 *       → computeCasillas → emit Scenario
 *
 *   build_comparison_table
 *     → rank feasible scenarios by netTaxQuarter
 *     → compute vsBaselineDelta per scenario
 *     → build chart manifest (KPI of baseline, comparison table, casilla
 *       diff card per scenario)
 *
 *   persist_scenarios_to_graph
 *     → :Modelo303Run → :Modelo303Scenario → :Modelo303Casilla
 *     → :LeverApplied (provenance for each lever the scenario activated)
 *     → :DERIVED_FROM edges from casillas to their source invoice/bill ids
 *
 *   persist_to_profile
 *     → bump fiscal.lastModelo303RunAt
 *     → record the most-recent run summary (year, quarter, baselineNetTax,
 *       bestNetTax, savingsVsBaseline)
 *
 *   render_result
 *     → produce the public Modelo303Result object the tool returns
 *
 * Note: submission to AEAT is NOT in this graph. Submission lives behind
 * a separate interrupt-gated graph that only fires once the user explicitly
 * selects a scenario via `select_modelo_303_scenario` and confirms with
 * the period code. Until that gate, every scenario is exploratory — zero
 * AEAT side-effects.
 */

import { StateGraph, Annotation, START, END } from '@langchain/langgraph';
import { createHash } from 'node:crypto';

import { callToolForTenant } from '../../../../core/agents/mcp.js';
import { graphQuery, graphWrite } from '../../../../core/db/graph.js';
import { updateProfileSection, bumpActivity } from '../../../../core/profile/profile.js';
import type { TenantId } from '../../../../core/types/branded.js';

import {
  compute303,
} from '../engine/compute-303.js';
import {
  seedScenarios,
  leversFromPatch,
  detectLateQuarterInvoices,
} from '../engine/seed-scenarios.js';
import type {
  BaseData,
  InvoiceLine,
  IvaRate,
  Modelo303ChartSpec,
  Modelo303ComparisonRow,
  Modelo303Result,
  Modelo303RunInput,
  Scenario,
  ScenarioComparison,
  ScenarioLevers,
} from '../engine/types.js';

const HOLDED_MCP_SERVER_NAME = 'holded';

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

interface SeededScenarioInput {
  id: string;
  name: string;
  parentId?: string;
  levers: ScenarioLevers;
}

const State = Annotation.Root({
  input:    Annotation<Modelo303RunInput>({ default: () => ({} as any), reducer: (_, v) => v }),
  baseData: Annotation<BaseData | null>({ default: () => null, reducer: (_, v) => v }),
  signals:  Annotation<{
    beckhamQualifying: 'POSITIVE' | 'NEGATIVE' | 'UNKNOWN';
    lateQuarterInvoiceIds: string[];
    contestedBillIds: string[];
    annualTurnoverEur: number | null;
  }>({
    default: () => ({ beckhamQualifying: 'UNKNOWN', lateQuarterInvoiceIds: [], contestedBillIds: [], annualTurnoverEur: null }),
    reducer: (_, v) => v,
  }),
  seeded:   Annotation<SeededScenarioInput[]>({ default: () => [], reducer: (_, v) => v }),
  scenarios:Annotation<Scenario[]>({ default: () => [], reducer: (_, v) => v }),
  comparison: Annotation<ScenarioComparison[]>({ default: () => [], reducer: (_, v) => v }),
  chartManifest: Annotation<Modelo303ChartSpec[]>({ default: () => [], reducer: (_, v) => v }),
  result:   Annotation<Modelo303Result | null>({ default: () => null, reducer: (_, v) => v }),
});
type S = typeof State.State;
type U = Partial<S>;

// ---------------------------------------------------------------------------
// Node 1 — load this quarter's invoice + bill lines from Holded
// ---------------------------------------------------------------------------

async function load_base_data(s: S): Promise<U> {
  const { tenantId, period } = s.input;
  const { qStart, qEnd } = quarterBoundaries(period.year, period.quarter);

  // query_transactions is paginated at 500 and lacks an upper-bound date — we
  // pull from quarter start and filter the tail in-memory. Typical autónomo
  // volume fits well inside one page.
  const [txnsRaw, contactsRaw] = await Promise.all([
    callToolForTenant(tenantId, HOLDED_MCP_SERVER_NAME, 'query_transactions', {
      since: qStart.toISOString(),
      limit: 500,
    }),
    callToolForTenant(tenantId, HOLDED_MCP_SERVER_NAME, 'list_contacts', { limit: 200 }),
  ]);

  const allTxns = extractFromMcpResult(txnsRaw);
  const contacts = extractFromMcpResult(contactsRaw);

  const countryById = new Map<string, string | null>();
  for (const c of contacts) {
    const id = String(c?.id ?? '');
    if (!id) continue;
    const code = c?.billAddress?.countryCode ?? null;
    countryById.set(id, code ? String(code).toUpperCase() : null);
  }

  const inQuarter = allTxns.filter((t: any) => {
    if (!t?.date) return false;
    const d = new Date(t.date);
    return d >= qStart && d <= qEnd;
  });

  // Holded `query_transactions` returns transaction-level rows. We treat each
  // transaction as a single line (best-effort) — the canonical layer doesn't
  // currently expose multi-line invoices. When/if it does, this node fans out.
  const invoiceLines: InvoiceLine[] = [];
  const billLines: InvoiceLine[] = [];
  for (const t of inQuarter) {
    const type = t?.type === 'bill' ? 'bill' : 'invoice';
    const id = String(t?.transactionId ?? '');
    if (!id) continue;
    const partyId = t?.partyId ? String(t.partyId).replace(/^holded:/, '') : null;
    const rate = pickIvaRate(t);
    const baseEur = Number(t?.baseAmount ?? t?.amount ?? 0);
    const cuotaEur = Number(t?.taxAmount ?? (baseEur * (rate / 100)));
    const line: InvoiceLine = {
      lineId: id,
      invoiceId: id,
      date: String(t?.date ?? '').slice(0, 10),
      currency: String(t?.currency ?? 'EUR').toUpperCase(),
      baseEur: round2(baseEur),
      rate,
      cuotaEur: round2(cuotaEur),
      partyName: String(t?.partyName ?? '(unknown)'),
      partyCountry: partyId ? (countryById.get(partyId) ?? null) : null,
      description: String(t?.description ?? ''),
    };
    if (type === 'invoice') invoiceLines.push(line);
    else billLines.push(line);
  }

  // Prior-period compensación — read from the most recent BeckhamRun-style
  // header on the graph. For a first cut we read MAX casilla 71 (negative)
  // from prior Modelo303Run; absent that, default to 0.
  const priorPeriodCompensacion = await readPriorCompensacion(tenantId, period);

  const intraEuPartyIds = Array.from(countryById.entries())
    .filter(([_, c]) => c && c !== 'ES' && c.length === 2)
    .map(([id]) => id);

  const snapshotId = createHash('sha256')
    .update(`${tenantId}:${period.year}:Q${period.quarter}:${qStart.toISOString()}:${inQuarter.length}`)
    .digest('hex')
    .slice(0, 16);

  const baseData: BaseData = {
    tenantId,
    period,
    holdedSnapshotId: snapshotId,
    invoiceLines,
    billLines,
    priorPeriodCompensacion,
    intraEuPartyIds,
  };

  return { baseData };
}

// ---------------------------------------------------------------------------
// Node 2 — load tenant signals (Beckham qualifying + late-Q + contested)
// ---------------------------------------------------------------------------

async function load_signals(s: S): Promise<U> {
  const { tenantId } = s.input;
  const base = s.baseData!;

  // Beckham QUALIFYING_BASIS signal from the eligibility advisor — it lives on
  // the tenant graph as :BeckhamSignal{code:'QUALIFYING_BASIS', status: ...}.
  let beckhamQualifying: 'POSITIVE' | 'NEGATIVE' | 'UNKNOWN' = 'UNKNOWN';
  try {
    const rows = await graphQuery<any>(
      tenantId,
      `MATCH (sig:BeckhamSignal { code: 'QUALIFYING_BASIS' })
       RETURN sig.status AS status
       ORDER BY sig.computedAt DESC
       LIMIT 1`,
    );
    const status = rows?.[0]?.status ?? rows?.[0]?.[0];
    if (typeof status === 'string') {
      if (status === 'eligible-strong' || status === 'eligible-likely') beckhamQualifying = 'POSITIVE';
      else if (status === 'incompatible') beckhamQualifying = 'NEGATIVE';
    }
  } catch (_) {
    // Tenant has no eligibility run yet — keep UNKNOWN.
  }

  const lateQuarterInvoiceIds = detectLateQuarterInvoices(base);

  // contestedBillIds: not yet exposed by Holded canonical layer. Stub returns
  // empty — the seed-scenarios step will simply not generate that variant.
  const contestedBillIds: string[] = [];

  // annualTurnoverEur — sum of invoice lines this quarter × 4 as a coarse
  // projection. Replaced later if a true 4-quarter projection node is added.
  const annualTurnoverEur = round2(
    base.invoiceLines.reduce((acc, l) => acc + (l.currency === 'EUR' ? l.baseEur : 0), 0) * 4,
  );

  return {
    signals: { beckhamQualifying, lateQuarterInvoiceIds, contestedBillIds, annualTurnoverEur },
  };
}

// ---------------------------------------------------------------------------
// Node 3 — seed default + signal-driven + user-provided scenarios
// ---------------------------------------------------------------------------

function seed_scenarios(s: S): U {
  const seeds = seedScenarios(s.baseData!, s.signals);

  // Append user-provided additional scenarios (from agent loop).
  const additional = s.input.additionalScenarios ?? [];
  for (const a of additional) {
    seeds.push({
      id: a.id,
      name: a.name,
      parentId: a.parentId,
      levers: leversFromPatch(a.levers ?? {}),
    });
  }

  // De-duplicate on id (user can re-submit the same id to overwrite levers).
  const byId = new Map<string, SeededScenarioInput>();
  for (const sc of seeds) byId.set(sc.id, sc);

  return { seeded: Array.from(byId.values()) };
}

// ---------------------------------------------------------------------------
// Node 4 — compute every scenario (synchronous fan-out)
// ---------------------------------------------------------------------------

function compute_all_scenarios(s: S): U {
  const base = s.baseData!;
  const ctx = { baselineId: 'baseline', beckhamQualifying: s.signals.beckhamQualifying };

  const scenarios: Scenario[] = [];
  for (const seed of s.seeded) {
    scenarios.push(
      compute303(seed.id, seed.name, seed.parentId, base, seed.levers, ctx),
    );
  }
  return { scenarios };
}

// ---------------------------------------------------------------------------
// Node 5 — comparison table + chart manifest
// ---------------------------------------------------------------------------

function build_comparison_table(s: S): U {
  const baseline = s.scenarios.find((sc) => sc.id === 'baseline') ?? s.scenarios[0];
  const baselineNet = baseline?.netTaxQuarter ?? 0;

  const feasible = s.scenarios.filter((sc) => sc.feasible);
  const ranked = [...feasible].sort((a, b) => a.netTaxQuarter - b.netTaxQuarter);
  const rankById = new Map<string, number>();
  ranked.forEach((sc, i) => rankById.set(sc.id, i + 1));

  const comparison: ScenarioComparison[] = s.scenarios.map((sc) => ({
    scenarioId: sc.id,
    name:       sc.name,
    feasible:   sc.feasible,
    infeasibilityReasons: sc.infeasibilityReasons,
    netTaxQuarter: sc.netTaxQuarter,
    netTaxAnnualProjected: sc.netTaxAnnualProjected,
    vsBaselineDelta: round2(sc.netTaxQuarter - baselineNet),
    leversApplied: sc.levers,
    rank: rankById.get(sc.id) ?? 0,
    warnings: sc.warnings,
  }));

  // Chart manifest
  const manifest: Modelo303ChartSpec[] = [];

  manifest.push({
    type: 'kpi',
    title: 'Baseline result (casilla 71)',
    subtitle: `${s.input.period.year} Q${s.input.period.quarter}`,
    unit: '€',
    value: baselineNet,
  });

  if (ranked.length > 0 && ranked[0].id !== baseline.id) {
    manifest.push({
      type: 'kpi',
      title: `Best feasible scenario — ${ranked[0].name}`,
      subtitle: `vs baseline: ${formatDelta(ranked[0].netTaxQuarter - baselineNet)}`,
      unit: '€',
      value: ranked[0].netTaxQuarter,
    });
  }

  const rows: Modelo303ComparisonRow[] = comparison.map((c) => ({
    scenarioId: c.scenarioId,
    name:       c.name,
    netTaxQuarter: c.netTaxQuarter,
    vsBaselineDelta: c.vsBaselineDelta,
    rank: c.feasible ? c.rank : null,
    feasible: c.feasible,
    infeasibilityNote: c.feasible ? undefined : (c.infeasibilityReasons[0]?.message ?? 'infeasible'),
    warnings: c.warnings,
  }));

  manifest.push({
    type: 'comparison',
    title: 'Scenario comparison',
    subtitle: 'Sorted by quarterly tax. Pick one to file.',
    rows,
  });

  // One casillas card per scenario showing diff vs baseline.
  for (const sc of s.scenarios) {
    const baselineCasillas = baseline.casillaMap;
    const casillaRows = Object.values(sc.casillaMap)
      .sort((a, b) => a.n - b.n)
      .map((c) => ({
        n: c.n,
        label: c.label,
        value: c.value,
        deltaVsBaseline: round2(c.value - (baselineCasillas[c.n]?.value ?? 0)),
      }));
    manifest.push({
      type: 'casillas',
      title: `Casillas — ${sc.name}`,
      subtitle: sc.summary,
      scenarioId: sc.id,
      rows: casillaRows,
    });

    // Levers card — only when scenario has non-default levers.
    const leverRows: Array<{ kind: string; description: string }> = [];
    if (sc.levers.regime !== 'general') leverRows.push({ kind: 'regime', description: `Regime: ${sc.levers.regime}` });
    if (Object.keys(sc.levers.ivaRateOverrides).length > 0) leverRows.push({ kind: 'ivaRateOverrides', description: `${Object.keys(sc.levers.ivaRateOverrides).length} rate override(s)` });
    if (Object.keys(sc.levers.deductionInclusion).length > 0) leverRows.push({ kind: 'deductionInclusion', description: `${Object.keys(sc.levers.deductionInclusion).length} bill(s) excluded` });
    if (Object.keys(sc.levers.periodReassignment).length > 0) leverRows.push({ kind: 'periodReassignment', description: `${Object.keys(sc.levers.periodReassignment).length} doc(s) reassigned to a different quarter` });
    if (sc.levers.prorrataPct !== null) leverRows.push({ kind: 'prorrata', description: `Prorrata ${((sc.levers.prorrataPct ?? 0) * 100).toFixed(0)}%` });
    if (sc.levers.compensacionCuotasOverride !== null) leverRows.push({ kind: 'compensacion', description: `Compensación override: €${sc.levers.compensacionCuotasOverride.toFixed(2)}` });
    if (sc.levers.modelo349OptIn) leverRows.push({ kind: '349', description: 'Modelo 349 opt-in for intra-EU recap' });
    if (leverRows.length > 0) {
      manifest.push({
        type: 'levers',
        title: `Levers applied — ${sc.name}`,
        scenarioId: sc.id,
        rows: leverRows,
      });
    }
  }

  return { comparison, chartManifest: manifest };
}

// ---------------------------------------------------------------------------
// Node 6 — persist scenarios to the tenant graph
// ---------------------------------------------------------------------------

async function persist_scenarios_to_graph(s: S): Promise<U> {
  const tenantId = s.input.tenantId;
  const { year, quarter } = s.input.period;
  const runKey = `${tenantId}:303:${year}:Q${quarter}`;
  const now = new Date().toISOString();

  // Header — one Modelo303Run per (tenant, year, quarter). Refresh-overwrite.
  await graphWrite(
    tenantId,
    `MERGE (run:Modelo303Run { runKey: $runKey })
       SET run.tenantId = $tenantId, run.year = $year, run.quarter = $quarter,
           run.computedAt = $now, run.holdedSnapshotId = $snap`,
    { runKey, tenantId, year, quarter, now, snap: s.baseData!.holdedSnapshotId },
  );

  // Drop prior scenarios + casillas + levers for this run (full refresh).
  await graphWrite(
    tenantId,
    `MATCH (run:Modelo303Run { runKey: $runKey })-[:HAS_SCENARIO]->(sc:Modelo303Scenario)
     OPTIONAL MATCH (sc)-[:RESULTS_IN]->(c:Modelo303Casilla)
     OPTIONAL MATCH (sc)-[:APPLIES_LEVER]->(lv:LeverApplied)
     DETACH DELETE c, lv, sc`,
    { runKey },
  );

  // Persist each scenario.
  for (const sc of s.scenarios) {
    await graphWrite(
      tenantId,
      `MATCH (run:Modelo303Run { runKey: $runKey })
       CREATE (sc:Modelo303Scenario {
         scenarioKey: $scenarioKey, id: $id, name: $name, parentId: $parentId,
         feasible: $feasible, netTaxQuarter: $net, summary: $summary,
         createdAt: $now, isSelected: false
       })
       CREATE (run)-[:HAS_SCENARIO]->(sc)`,
      {
        runKey,
        scenarioKey: `${runKey}:${sc.id}`,
        id: sc.id,
        name: sc.name,
        parentId: sc.parentId ?? '',
        feasible: sc.feasible,
        net: sc.netTaxQuarter,
        summary: sc.summary,
        now,
      },
    );

    // Persist casillas
    for (const c of Object.values(sc.casillaMap)) {
      await graphWrite(
        tenantId,
        `MATCH (sc:Modelo303Scenario { scenarioKey: $scenarioKey })
         CREATE (c:Modelo303Casilla { n: $n, label: $label, value: $value, formula: $formula })
         CREATE (sc)-[:RESULTS_IN]->(c)`,
        {
          scenarioKey: `${runKey}:${sc.id}`,
          n: c.n,
          label: c.label,
          value: c.value,
          formula: c.formula ?? '',
        },
      );
    }

    // Persist applied levers — one node per non-default lever.
    const leverNodes = leverNodesFor(sc.levers);
    for (const lv of leverNodes) {
      await graphWrite(
        tenantId,
        `MATCH (sc:Modelo303Scenario { scenarioKey: $scenarioKey })
         CREATE (lv:LeverApplied { kind: $kind, payload: $payload })
         CREATE (sc)-[:APPLIES_LEVER]->(lv)`,
        {
          scenarioKey: `${runKey}:${sc.id}`,
          kind: lv.kind,
          payload: lv.payload,
        },
      );
    }
  }

  return {};
}

function leverNodesFor(levers: ScenarioLevers): Array<{ kind: string; payload: string }> {
  const out: Array<{ kind: string; payload: string }> = [];
  if (levers.regime !== 'general') out.push({ kind: 'regime', payload: levers.regime });
  if (Object.keys(levers.ivaRateOverrides).length > 0) out.push({ kind: 'ivaRateOverrides', payload: JSON.stringify(levers.ivaRateOverrides) });
  if (Object.keys(levers.deductionInclusion).length > 0) out.push({ kind: 'deductionInclusion', payload: JSON.stringify(levers.deductionInclusion) });
  if (Object.keys(levers.periodReassignment).length > 0) out.push({ kind: 'periodReassignment', payload: JSON.stringify(levers.periodReassignment) });
  if (levers.prorrataPct !== null) out.push({ kind: 'prorrata', payload: String(levers.prorrataPct) });
  if (levers.compensacionCuotasOverride !== null) out.push({ kind: 'compensacion', payload: String(levers.compensacionCuotasOverride) });
  if (levers.modelo349OptIn) out.push({ kind: 'modelo349OptIn', payload: 'true' });
  if (levers.verifactuMode !== 'voluntary') out.push({ kind: 'verifactuMode', payload: levers.verifactuMode });
  return out;
}

// ---------------------------------------------------------------------------
// Node 7 — persist the run summary to the consolidated user profile
// ---------------------------------------------------------------------------

async function persist_to_profile(s: S): Promise<U> {
  const tenantId = s.input.tenantId;
  const baseline = s.scenarios.find((sc) => sc.id === 'baseline');
  const best = [...s.scenarios].filter((sc) => sc.feasible).sort((a, b) => a.netTaxQuarter - b.netTaxQuarter)[0];

  await updateProfileSection(tenantId, 'fiscal', {
    // Surface latest Modelo 303 posture on the consolidated doc so the
    // dashboard / tax assistant agent can quote without re-running.
    lastModelo303: {
      year: s.input.period.year,
      quarter: s.input.period.quarter,
      computedAt: new Date(),
      baselineNet: baseline?.netTaxQuarter ?? null,
      bestNet: best?.netTaxQuarter ?? null,
      bestScenarioId: best?.id ?? null,
      savingsVsBaseline: baseline && best ? round2(baseline.netTaxQuarter - best.netTaxQuarter) : null,
      scenarioCount: s.scenarios.length,
    },
  });
  await bumpActivity(tenantId, 'taxQueriesCount', 'lastTaxQueryAt');

  return {};
}

// ---------------------------------------------------------------------------
// Node 8 — render final result
// ---------------------------------------------------------------------------

function render_result(s: S): U {
  const baseline = s.scenarios.find((sc) => sc.id === 'baseline');
  const feasible = s.scenarios.filter((sc) => sc.feasible);
  const best = [...feasible].sort((a, b) => a.netTaxQuarter - b.netTaxQuarter)[0];

  const baselineNet = baseline?.netTaxQuarter ?? 0;
  const bestNet     = best?.netTaxQuarter ?? baselineNet;
  const savings     = round2(baselineNet - bestNet);
  const action      = baselineNet >= 0 ? `to pay €${baselineNet.toFixed(2)}` : `to compensate €${Math.abs(baselineNet).toFixed(2)}`;
  const bestPhrase  = best && best.id !== baseline?.id && savings > 0
    ? ` Best feasible alternative — ${best.name} — saves €${savings.toFixed(2)} vs baseline.`
    : '';

  const summary =
    `Modelo 303 ${s.input.period.year} Q${s.input.period.quarter} — baseline is ${action}.` +
    ` ${s.scenarios.length} scenarios computed (${feasible.length} feasible).` +
    bestPhrase;

  const runId = createHash('sha256')
    .update(`${s.input.tenantId}:${s.input.period.year}:Q${s.input.period.quarter}:${s.baseData!.holdedSnapshotId}:${Date.now()}`)
    .digest('hex')
    .slice(0, 16);

  const result: Modelo303Result = {
    tenantId: s.input.tenantId,
    period:   s.input.period,
    runId,
    scenarios:  s.scenarios,
    comparison: s.comparison,
    selectedScenarioId: null,
    filingState: 'comparing',
    summary,
    chartManifest: s.chartManifest,
    diagnostics: {
      invoiceLinesLoaded: s.baseData!.invoiceLines.length,
      billLinesLoaded:    s.baseData!.billLines.length,
      scenariosComputed:  s.scenarios.length,
      feasibleCount:      feasible.length,
      holdedSnapshotId:   s.baseData!.holdedSnapshotId,
    },
  };

  return { result };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function quarterBoundaries(year: number, q: 1 | 2 | 3 | 4): { qStart: Date; qEnd: Date } {
  const startMonth = (q - 1) * 3;        // 0, 3, 6, 9
  const endMonth   = startMonth + 3;     // 3, 6, 9, 12
  const qStart = new Date(Date.UTC(year, startMonth, 1));
  const qEnd   = new Date(Date.UTC(year, endMonth, 0, 23, 59, 59));
  return { qStart, qEnd };
}

function pickIvaRate(t: any): IvaRate {
  const r = Number(t?.taxRate ?? t?.ivaRate ?? 21);
  if (r === 0 || r === 4 || r === 10 || r === 21) return r as IvaRate;
  // Default to 21 (standard rate) — the warnings node surfaces mismatches.
  return 21;
}

function extractFromMcpResult(raw: any): any[] {
  if (Array.isArray(raw)) return raw;
  const r = raw as { content?: Array<{ type?: string; text?: string }> } | undefined;
  if (!r || !Array.isArray(r.content)) return [];
  for (const part of r.content) {
    if (part?.type === 'text' && typeof part.text === 'string') {
      try {
        const parsed = JSON.parse(part.text);
        if (Array.isArray(parsed)) return parsed;
      } catch { /* skip */ }
    }
  }
  return [];
}

async function readPriorCompensacion(tenantId: TenantId, period: { year: number; quarter: 1 | 2 | 3 | 4 }): Promise<number> {
  const priorQ = period.quarter === 1 ? 4 : (period.quarter - 1) as 1 | 2 | 3 | 4;
  const priorY = period.quarter === 1 ? period.year - 1 : period.year;
  const priorKey = `${tenantId}:303:${priorY}:Q${priorQ}`;
  try {
    const rows = await graphQuery<any>(
      tenantId,
      `MATCH (run:Modelo303Run { runKey: $key })-[:HAS_SCENARIO]->(sc:Modelo303Scenario { id: 'baseline' })-[:RESULTS_IN]->(c:Modelo303Casilla { n: 71 })
       RETURN c.value AS value`,
      { key: priorKey },
    );
    const v = rows?.[0]?.value ?? rows?.[0]?.[0];
    if (typeof v === 'number' && v < 0) return Math.abs(v);  // prior period had a refund → carry forward as compensación
  } catch (_) { /* no prior run */ }
  return 0;
}

function formatDelta(d: number): string {
  if (d === 0) return 'no change';
  return d < 0 ? `saves €${Math.abs(d).toFixed(2)}` : `costs €${d.toFixed(2)} more`;
}

function round2(n: number): number { return Math.round(n * 100) / 100; }

// ---------------------------------------------------------------------------
// Graph
// ---------------------------------------------------------------------------

export function buildModelo303WhatIfGraph() {
  const g = new StateGraph(State)
    .addNode('load_base_data',             load_base_data)
    .addNode('load_signals',               load_signals)
    .addNode('seed_scenarios',             seed_scenarios)
    .addNode('compute_all_scenarios',      compute_all_scenarios)
    .addNode('build_comparison_table',     build_comparison_table)
    .addNode('persist_scenarios_to_graph', persist_scenarios_to_graph)
    .addNode('persist_to_profile',         persist_to_profile)
    .addNode('render_result',              render_result);

  g.addEdge(START,                       'load_base_data');
  g.addEdge('load_base_data',            'load_signals');
  g.addEdge('load_signals',              'seed_scenarios');
  g.addEdge('seed_scenarios',            'compute_all_scenarios');
  g.addEdge('compute_all_scenarios',     'build_comparison_table');
  g.addEdge('build_comparison_table',    'persist_scenarios_to_graph');
  g.addEdge('persist_scenarios_to_graph','persist_to_profile');
  g.addEdge('persist_to_profile',        'render_result');
  g.addEdge('render_result',             END);

  return g.compile();
}

export async function runModelo303WhatIf(input: Modelo303RunInput): Promise<Modelo303Result> {
  const graph = buildModelo303WhatIfGraph();
  const final = await graph.invoke({ input });
  if (!final.result) throw new Error('Modelo 303 what-if returned no result');
  return final.result;
}
