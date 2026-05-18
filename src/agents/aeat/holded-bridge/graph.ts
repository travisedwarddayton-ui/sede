/**
 * Holded ↔ Modelo 151 bridge — LangGraph that turns a tenant's Holded
 * canonical transactions into:
 *
 *   (a) a suggested BeckhamEstimatorInput pre-filled from the data
 *   (b) anomaly flags for the user to review
 *   (c) a chart manifest (kpi / pie / bar / line / stacked_bar specs)
 *       the Modelo 151 agent emits via its existing `chart` tool
 *
 * The graph itself doesn't render charts — it returns SPECS that map 1:1
 * to the chart tool's input schema. The agent's chat loop reads the
 * manifest from the tool response and emits chart_use blocks accordingly.
 *
 * Classification policy (deterministic, multi-signal, no LLM in the loop):
 *
 *   1. If currency != EUR  → foreign-source (strong signal)
 *   2. If contact country == ES → Spanish-source
 *   3. If contact country known and != ES → foreign-source
 *   4. If description contains "Art. 69" / "no sujeta a IVA" → foreign-source
 *      (textbook autónomo billing abroad)
 *   5. Else → unclassified (raised as user-review anomaly)
 *
 * This is honest about uncertainty rather than guessing — Beckham filers
 * who file the wrong source classification pay clawbacks.
 */

import { StateGraph, Annotation, START, END } from '@langchain/langgraph';
import { callToolForTenant } from '../../../core/agents/mcp.js';
import type { TenantId } from '../../../core/types/branded.js';
import type { BeckhamEstimatorInput, AdvisoryFlag } from '../beckham-151/graph.js';

const HOLDED_MCP_SERVER_NAME = 'holded';

// ---------------------------------------------------------------------------
// Inputs / outputs
// ---------------------------------------------------------------------------

export interface HoldedBridgeInput {
  tenantId: TenantId;
  taxYear:  number;
  modelo149ElectionYear: number;
}

export type SourceClassification = 'spanish' | 'foreign' | 'unclassified';

export interface ClassifiedTxn {
  transactionId: string;
  type:         'invoice' | 'bill';
  date:         Date;
  amount:       number;
  currency:     string;
  partyId:      string | null;
  partyName:    string;
  partyCountry: string | null;
  description:  string;
  source:       SourceClassification;
  reason:       string;
}

export interface BucketTotals {
  spanishSourceRevenueEur:        number;
  foreignSourceRevenueEur:        number;
  unclassifiedRevenueEur:         number;
  spanishSourcePurchaseEur:       number;
  foreignSourcePurchaseEur:       number;
  totalRevenueAllCurrencies:      { currency: string; total: number }[];
}

export type ChartSpec =
  | { type: 'kpi';         title: string; unit?: string; value: number; delta?: number; delta_label?: string }
  | { type: 'pie';         title: string; subtitle?: string; unit?: string; slices: Array<{ name: string; value: number }> }
  | { type: 'bar';         title: string; subtitle?: string; unit?: string; labels: string[]; series: Array<{ name: string; values: number[]; color?: string }> }
  | { type: 'line';        title: string; subtitle?: string; unit?: string; labels: string[]; series: Array<{ name: string; values: number[]; color?: string }> }
  | { type: 'stacked_bar'; title: string; subtitle?: string; unit?: string; labels: string[]; series: Array<{ name: string; values: number[]; color?: string }> }
  | { type: 'table';       title: string; subtitle?: string; columns: string[]; rows: any[][] };

export interface HoldedBridgeResult {
  taxYear: number;
  txnsLoaded: number;
  classification: {
    spanishCount: number;
    foreignCount: number;
    unclassifiedCount: number;
  };
  totals: BucketTotals;
  /** Pre-filled BeckhamEstimatorInput — the LLM should walk the user through this before calling compute_beckham_151_liability. */
  suggestedEstimatorInput: BeckhamEstimatorInput;
  anomalies: AdvisoryFlag[];
  chartManifest: ChartSpec[];
  /** Plain-English one-paragraph summary the LLM can quote. */
  summary: string;
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const State = Annotation.Root({
  input:        Annotation<HoldedBridgeInput>({ default: () => ({} as any), reducer: (_, v) => v }),

  rawTxns:      Annotation<any[]>({ default: () => [], reducer: (_, v) => v }),
  contactCountryById: Annotation<Map<string, string | null>>({ default: () => new Map(), reducer: (_, v) => v }),

  classified:   Annotation<ClassifiedTxn[]>({ default: () => [], reducer: (_, v) => v }),
  totals:       Annotation<BucketTotals | null>({ default: () => null, reducer: (_, v) => v }),
  anomalies:    Annotation<AdvisoryFlag[]>({ default: () => [], reducer: (curr, next) => [...curr, ...next] }),

  suggestedInput: Annotation<BeckhamEstimatorInput | null>({ default: () => null, reducer: (_, v) => v }),
  chartManifest:  Annotation<ChartSpec[]>({ default: () => [], reducer: (_, v) => v }),

  result:       Annotation<HoldedBridgeResult | null>({ default: () => null, reducer: (_, v) => v }),
});
type S = typeof State.State;
type U = Partial<S>;

// ---------------------------------------------------------------------------
// Node 1 — load tenant transactions for the year
// ---------------------------------------------------------------------------

async function load_year_transactions(s: S): Promise<U> {
  const yearStart = new Date(Date.UTC(s.input.taxYear,     0, 1)).toISOString();
  const yearEnd   = new Date(Date.UTC(s.input.taxYear + 1, 0, 1)).toISOString();

  // query_transactions doesn't accept a date *upper* bound — only `since`.
  // We over-pull from yearStart and filter the tail in-memory.
  // query_transactions caps at 500 per call. For tenants with more than
  // 500 in-year txns we paginate by tightening `since` cursor; for now
  // a single call is sufficient for the typical autónomo volume.
  const [txnsRaw, contactsRaw] = await Promise.all([
    callToolForTenant(s.input.tenantId, HOLDED_MCP_SERVER_NAME, 'query_transactions', {
      since: yearStart,
      limit: 500,
    }),
    callToolForTenant(s.input.tenantId, HOLDED_MCP_SERVER_NAME, 'list_contacts', { limit: 100 }),
  ]);

  const allTxns = extractFromMcpResult(txnsRaw);
  const inYear  = allTxns.filter((t: any) => t?.date && new Date(t.date) < new Date(yearEnd));

  // Build partyId → country map from list_contacts (raw Holded shape carries
  // billAddress.countryCode). Contacts are upstream of canonical parties, so
  // we have to read them raw — the canonical parties collection doesn't
  // currently persist country.
  const contacts = extractFromMcpResult(contactsRaw);
  const map = new Map<string, string | null>();
  for (const c of contacts) {
    const id = String(c?.id ?? '');
    if (!id) continue;
    const code = c?.billAddress?.countryCode ?? null;
    map.set(id, code ? String(code).toUpperCase() : null);
  }

  return { rawTxns: inYear, contactCountryById: map };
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

// ---------------------------------------------------------------------------
// Node 2 — classify each txn by source (Spanish / foreign / unclassified)
// ---------------------------------------------------------------------------

const FOREIGN_DESC_RX = /\bart(?:\.|ículo)?\s*69\b|no\s+sujeta\s+a\s+iva|prestación de servicios.*fuera del territorio|reverse[-\s]?charge|exenta.*art\.?\s*21/i;

function classify_source(s: S): U {
  const out: ClassifiedTxn[] = [];
  for (const raw of s.rawTxns) {
    const type     = raw.type === 'bill' ? 'bill' : 'invoice';
    const partyId  = raw.partyId ? String(raw.partyId).replace(/^holded:/, '') : null;
    const country  = partyId ? (s.contactCountryById.get(partyId) ?? null) : null;
    const currency = String(raw.currency ?? 'EUR').toUpperCase();
    const desc     = String(raw.description ?? '');

    let source: SourceClassification;
    let reason:  string;

    if (currency !== 'EUR') {
      source = 'foreign'; reason = `currency=${currency}`;
    } else if (country === 'ES') {
      source = 'spanish'; reason = 'contact.country=ES';
    } else if (country && country !== 'ES') {
      source = 'foreign'; reason = `contact.country=${country}`;
    } else if (FOREIGN_DESC_RX.test(desc)) {
      source = 'foreign'; reason = 'description matches Art.69 / no sujeta a IVA';
    } else {
      source = 'unclassified'; reason = 'no country + EUR + ambiguous description';
    }

    out.push({
      transactionId: String(raw.transactionId ?? ''),
      type,
      date: new Date(raw.date),
      amount: Number(raw.amount ?? 0),
      currency,
      partyId,
      partyName: String(raw.partyName ?? '(unknown)'),
      partyCountry: country,
      description: desc,
      source,
      reason,
    });
  }
  return { classified: out };
}

// ---------------------------------------------------------------------------
// Node 3 — aggregate into Beckham-relevant buckets
// ---------------------------------------------------------------------------

function aggregate_by_bucket(s: S): U {
  const revBy: Record<SourceClassification, number> = { spanish: 0, foreign: 0, unclassified: 0 };
  const expBy: Record<SourceClassification, number> = { spanish: 0, foreign: 0, unclassified: 0 };

  // Sum revenue/expense by source *in EUR units* only. Foreign-currency
  // amounts are NOT converted automatically — surfaced separately so the
  // user can see them. (FX conversion is a P1 follow-up.)
  const byCurrency = new Map<string, number>();

  for (const t of s.classified) {
    const bucket = t.type === 'invoice' ? revBy : expBy;
    // Only add EUR-denominated amounts to the per-source totals. Foreign-
    // currency totals are reported separately in totalRevenueAllCurrencies.
    if (t.currency === 'EUR') {
      bucket[t.source] += t.amount;
    }
    byCurrency.set(t.currency, (byCurrency.get(t.currency) ?? 0) + (t.type === 'invoice' ? t.amount : -t.amount));
  }

  const totalRevenueAllCurrencies = Array.from(byCurrency.entries())
    .map(([currency, total]) => ({ currency, total: round2(total) }))
    .sort((a, b) => b.total - a.total);

  return {
    totals: {
      spanishSourceRevenueEur:    round2(revBy.spanish),
      foreignSourceRevenueEur:    round2(revBy.foreign),
      unclassifiedRevenueEur:     round2(revBy.unclassified),
      spanishSourcePurchaseEur:   round2(expBy.spanish),
      foreignSourcePurchaseEur:   round2(expBy.foreign),
      totalRevenueAllCurrencies,
    },
  };
}

// ---------------------------------------------------------------------------
// Node 4 — detect anomalies that need user review
// ---------------------------------------------------------------------------

function detect_anomalies(s: S): U {
  const flags: AdvisoryFlag[] = [];
  const totals = s.totals!;
  const classified = s.classified;

  // Multi-currency mix
  const currencies = new Set(classified.map((t) => t.currency));
  if (currencies.size > 1) {
    const mix = totals.totalRevenueAllCurrencies.map((c) => `${c.currency} ${fmt(c.total)}`).join(', ');
    flags.push({
      code: 'MULTI_CURRENCY',
      severity: 'warn',
      message: `Multi-currency revenue mix (${mix}). Beckham liability is computed in EUR; non-EUR invoices need year-end FX conversion before they're counted. Confirm with the user.`,
    });
  }

  // Unclassified bucket
  if (classified.some((t) => t.source === 'unclassified')) {
    const sample = classified.filter((t) => t.source === 'unclassified').slice(0, 3).map((t) => t.partyName);
    flags.push({
      code: 'UNCLASSIFIED_SOURCE',
      severity: 'warn',
      message: `${classified.filter((t) => t.source === 'unclassified').length} transaction(s) could not be classified as Spanish vs foreign-source. Examples: ${sample.join(', ')}. Update the Holded contact's billing-address country to fix.`,
    });
  }

  // Single-customer concentration
  const byParty = new Map<string, number>();
  for (const t of classified) {
    if (t.type !== 'invoice' || t.currency !== 'EUR') continue;
    byParty.set(t.partyName, (byParty.get(t.partyName) ?? 0) + t.amount);
  }
  const totalEurRevenue = totals.spanishSourceRevenueEur + totals.foreignSourceRevenueEur + totals.unclassifiedRevenueEur;
  if (totalEurRevenue > 0) {
    const top = Array.from(byParty.entries()).sort((a, b) => b[1] - a[1])[0];
    if (top && (top[1] / totalEurRevenue) > 0.5) {
      flags.push({
        code: 'CUSTOMER_CONCENTRATION',
        severity: 'info',
        message: `${top[0]} accounts for ${((top[1] / totalEurRevenue) * 100).toFixed(0)}% of EUR revenue. High single-client concentration — worth flagging for the user.`,
      });
    }
  }

  // Year-end revenue spike (Q4 concentration)
  const monthly = bucketByMonth(classified.filter((t) => t.type === 'invoice' && t.currency === 'EUR'));
  const q4 = monthly.slice(9, 12).reduce((a, b) => a + b.spanish + b.foreign + b.unclassified, 0);
  const ytd = monthly.reduce((a, b) => a + b.spanish + b.foreign + b.unclassified, 0);
  if (ytd > 0 && q4 / ytd > 0.4) {
    flags.push({
      code: 'Q4_SPIKE',
      severity: 'info',
      message: `${((q4 / ytd) * 100).toFixed(0)}% of revenue landed in Q4. If any was deferrable to a non-Beckham year (after the 6-year clock expires) that could move material tax.`,
    });
  }

  return { anomalies: flags };
}

function bucketByMonth(txns: ClassifiedTxn[]): Array<{ month: string; spanish: number; foreign: number; unclassified: number }> {
  const out = Array.from({ length: 12 }, (_, i) => ({
    month: monthLabel(i),
    spanish: 0,
    foreign: 0,
    unclassified: 0,
  }));
  for (const t of txns) {
    const m = t.date.getUTCMonth();
    if (m < 0 || m > 11) continue;
    out[m][t.source] += t.amount;
  }
  return out;
}

function monthLabel(zeroIdx: number): string {
  return ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][zeroIdx];
}

// ---------------------------------------------------------------------------
// Node 5 — prepare a suggested BeckhamEstimatorInput
// ---------------------------------------------------------------------------

function prepare_estimator_input(s: S): U {
  const totals = s.totals!;
  // For a Beckham filer who's also self-employed in Spain, Spanish-source
  // autónomo revenue counts as labor income under the regime (24%/47%).
  // Foreign-source revenue is EXCLUDED. Unclassified we surface but don't
  // count — the LLM walks the user through reclassifying.
  const labor = totals.spanishSourceRevenueEur;
  const foreignReported = totals.foreignSourceRevenueEur;

  // Retentions on Holded invoices: not currently exposed by query_transactions.
  // Leaving at 0 here is honest — the LLM is instructed to ask the user.
  const retentions = 0;

  const suggested: BeckhamEstimatorInput = {
    taxYear:                       s.input.taxYear,
    modelo149ElectionYear:         s.input.modelo149ElectionYear,
    spanishLaborIncomeEur:         labor,
    spanishLaborRetentionsEur:     retentions,
    foreignIncomeDisclosedEur:     foreignReported,
    notes: `Pre-filled from Holded fiscal-year bridge ${s.input.taxYear}. ` +
           `${s.classified.length} txns loaded; ` +
           `${s.classified.filter((t) => t.source === 'spanish').length} Spanish, ` +
           `${s.classified.filter((t) => t.source === 'foreign').length} foreign, ` +
           `${s.classified.filter((t) => t.source === 'unclassified').length} unclassified.`,
  };

  return { suggestedInput: suggested };
}

// ---------------------------------------------------------------------------
// Node 6 — build the chart manifest
// ---------------------------------------------------------------------------

function prepare_chart_manifest(s: S): U {
  const totals = s.totals!;
  const totalEurRevenue = totals.spanishSourceRevenueEur + totals.foreignSourceRevenueEur + totals.unclassifiedRevenueEur;

  // 1) KPI — Spanish-source EUR revenue
  const k1: ChartSpec = {
    type: 'kpi',
    title: 'Spanish-source revenue',
    unit: '€',
    value: totals.spanishSourceRevenueEur,
  };

  // 2) KPI — Foreign-source revenue (excluded under Beckham)
  const k2: ChartSpec = {
    type: 'kpi',
    title: 'Foreign-source (Beckham-excluded)',
    unit: '€',
    value: totals.foreignSourceRevenueEur,
  };

  // 3) Pie — source classification split
  const p1: ChartSpec = {
    type: 'pie',
    title: 'Revenue by source classification',
    subtitle: `${s.input.taxYear} — EUR only`,
    unit: '€',
    slices: [
      { name: 'Spanish-source',  value: totals.spanishSourceRevenueEur },
      { name: 'Foreign-source',  value: totals.foreignSourceRevenueEur },
      { name: 'Unclassified',    value: totals.unclassifiedRevenueEur  },
    ].filter((sl) => sl.value > 0),
  };

  // 4) Bar — top customers by EUR revenue
  const customerTotals = new Map<string, number>();
  for (const t of s.classified) {
    if (t.type !== 'invoice' || t.currency !== 'EUR') continue;
    customerTotals.set(t.partyName, (customerTotals.get(t.partyName) ?? 0) + t.amount);
  }
  const top = Array.from(customerTotals.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10);
  const b1: ChartSpec = {
    type: 'bar',
    title: 'Top customers by revenue',
    subtitle: `Top ${top.length} — ${s.input.taxYear} EUR invoices`,
    unit: '€',
    labels: top.map(([name]) => truncate(name, 24)),
    series: [{ name: 'Revenue', values: top.map(([, v]) => round2(v)) }],
  };

  // 5) Line — monthly revenue trend (all classifications combined)
  const monthly = bucketByMonth(s.classified.filter((t) => t.type === 'invoice' && t.currency === 'EUR'));
  const l1: ChartSpec = {
    type: 'line',
    title: 'Monthly revenue',
    subtitle: `${s.input.taxYear} — EUR only`,
    unit: '€',
    labels: monthly.map((m) => m.month),
    series: [{
      name: 'Revenue',
      values: monthly.map((m) => round2(m.spanish + m.foreign + m.unclassified)),
    }],
  };

  // 6) Stacked bar — monthly Spanish vs foreign vs unclassified
  const sb1: ChartSpec = {
    type: 'stacked_bar',
    title: 'Spanish vs foreign per month',
    subtitle: `${s.input.taxYear} — EUR only`,
    unit: '€',
    labels: monthly.map((m) => m.month),
    series: [
      { name: 'Spanish',      values: monthly.map((m) => round2(m.spanish)),       color: '#22c55e' },
      { name: 'Foreign',      values: monthly.map((m) => round2(m.foreign)),       color: '#eab308' },
      { name: 'Unclassified', values: monthly.map((m) => round2(m.unclassified)),  color: '#6b7280' },
    ],
  };

  const manifest: ChartSpec[] = [k1, k2, p1, b1, l1, sb1];

  // Render final summary + commit result.
  const summary =
    `${s.classified.length} transactions loaded for ${s.input.taxYear}: ` +
    `${s.classified.filter((t) => t.source === 'spanish').length} Spanish-source, ` +
    `${s.classified.filter((t) => t.source === 'foreign').length} foreign, ` +
    `${s.classified.filter((t) => t.source === 'unclassified').length} unclassified. ` +
    `EUR revenue: €${fmt(totals.spanishSourceRevenueEur)} Spanish / €${fmt(totals.foreignSourceRevenueEur)} foreign. ` +
    `${s.anomalies.length} anomaly flag(s) raised. ` +
    `Suggested Beckham labor input: €${fmt(s.suggestedInput?.spanishLaborIncomeEur ?? 0)}.`;

  const result: HoldedBridgeResult = {
    taxYear:    s.input.taxYear,
    txnsLoaded: s.classified.length,
    classification: {
      spanishCount:      s.classified.filter((t) => t.source === 'spanish').length,
      foreignCount:      s.classified.filter((t) => t.source === 'foreign').length,
      unclassifiedCount: s.classified.filter((t) => t.source === 'unclassified').length,
    },
    totals,
    suggestedEstimatorInput: s.suggestedInput!,
    anomalies: s.anomalies,
    chartManifest: manifest,
    summary,
  };

  return { chartManifest: manifest, result };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function round2(n: number): number { return Math.round(n * 100) / 100; }
function fmt(n: number): string {
  return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function truncate(s: string, n: number): string {
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

// ---------------------------------------------------------------------------
// Graph
// ---------------------------------------------------------------------------

export function buildHoldedBridgeGraph() {
  const g = new StateGraph(State)
    .addNode('load_year_transactions',  load_year_transactions)
    .addNode('classify_source',         classify_source)
    .addNode('aggregate_by_bucket',     aggregate_by_bucket)
    .addNode('detect_anomalies',        detect_anomalies)
    .addNode('prepare_estimator_input', prepare_estimator_input)
    .addNode('prepare_chart_manifest',  prepare_chart_manifest);

  g.addEdge(START,                       'load_year_transactions');
  g.addEdge('load_year_transactions',    'classify_source');
  g.addEdge('classify_source',           'aggregate_by_bucket');
  g.addEdge('aggregate_by_bucket',       'detect_anomalies');
  g.addEdge('detect_anomalies',          'prepare_estimator_input');
  g.addEdge('prepare_estimator_input',   'prepare_chart_manifest');
  g.addEdge('prepare_chart_manifest',    END);

  return g.compile();
}

export async function runHoldedBridge(input: HoldedBridgeInput): Promise<HoldedBridgeResult> {
  const graph = buildHoldedBridgeGraph();
  const final = await graph.invoke({ input });
  if (!final.result) throw new Error('Holded bridge returned no result');
  return final.result;
}
