/**
 * Beckham (LIRPF Art. 93) — proactive advisory LangGraph.
 *
 * NOT a Q&A flow. The graph reads what we actually know about the user
 * from connected systems + the tenant graph, infers Beckham-relevant
 * status, persists each finding as a :BeckhamSignal node in the per-
 * tenant FalkorDB graph (db_<tenantId>) with provenance edges back to
 * the source records, and emits a card manifest that presents:
 *
 *   detected status  →  evidence  →  confidence  →  recommended action
 *
 * Inputs read from real sources (whatever the tenant has connected):
 *   • Cert identity (NIF/NIE prefix, issuer, validity)        — always present
 *   • Holded canonical transactions (multi-year)              — when integration connected
 *   • Holded contacts (countries, party kinds)                — ditto
 *   • Tenant graph :Email nodes (subject scan for AEAT acuses) — when email connected
 *
 * Honest about unknowns: when a system isn't connected, the
 * corresponding signal node is created with status='unknown' and the
 * card carries an explicit "connect X to firm up Y" recommendation —
 * NEVER a "what's your X?" question. The agent narrates findings.
 */

import { StateGraph, Annotation, START, END } from '@langchain/langgraph';
import { callToolForTenant } from '../../../core/agents/mcp.js';
import { graphQuery, graphWrite } from '../../../core/db/graph.js';
import { searchKb } from '../../../core/tax-kb/client.js';
import { updateProfileSection, updateProfileSource, bumpActivity } from '../../../core/profile/profile.js';
import type { TenantId } from '../../../core/types/branded.js';

const HOLDED_MCP_SERVER_NAME = 'holded';

// ---------------------------------------------------------------------------
// Inputs / outputs
// ---------------------------------------------------------------------------

export interface BeckhamEligibilityInput {
  tenantId: TenantId;
  /** Target tax year — drives the Holded multi-year window upper bound. */
  taxYear: number;
  /** Cert identity captured at login. */
  cert?: {
    nif?:       string;        // includes NIE leading X/Y/Z when applicable
    fullName?:  string;
    issuerCN?:  string;
    notBefore?: Date;
    notAfter?:  Date;
  };
  /** Which integrations are connected on this tenant — drives fail-soft. */
  connectedIntegrations?: string[];
  /** Optional override — number of past years of Holded data to pull (default 5). */
  lookbackYears?: number;
}

export type Confidence = 'high' | 'medium' | 'low' | 'unknown';

export type SignalStatus =
  | 'eligible-strong'    // data strongly supports eligibility for this gate
  | 'eligible-likely'
  | 'mixed'
  | 'incompatible'       // data contradicts eligibility for this gate
  | 'inconclusive'
  | 'unknown';           // data not available — needs a system connection

export interface BeckhamSignal {
  code:        string;        // e.g. "PROFILE_SHAPE", "CURRENT_REGIME"
  label:       string;        // human-readable card title
  status:      SignalStatus;
  confidence:  Confidence;
  /** One-line plain-English finding. */
  finding:     string;
  /** Concrete next action the user can take, or null when no action needed. */
  recommendedAction: string | null;
  /** Evidence rows — the source records that drove this signal. */
  evidence:    Array<{ source: string; ref: string; detail: string }>;
}

export interface KbCitation {
  label:      string;
  properties: Record<string, unknown>;
}

export type ChartSpec =
  | { type: 'kpi';         title: string; subtitle?: string; unit?: string; value: number; delta?: number; delta_label?: string }
  | { type: 'pie';         title: string; subtitle?: string; unit?: string; slices: Array<{ name: string; value: number }> }
  | { type: 'bar';         title: string; subtitle?: string; unit?: string; labels: string[]; series: Array<{ name: string; values: number[]; color?: string }> }
  | { type: 'line';        title: string; subtitle?: string; unit?: string; labels: string[]; series: Array<{ name: string; values: number[]; color?: string }> }
  | { type: 'stacked_bar'; title: string; subtitle?: string; unit?: string; labels: string[]; series: Array<{ name: string; values: number[]; color?: string }> }
  | { type: 'table';       title: string; subtitle?: string; columns: string[]; rows: any[][] };

export type OverallVerdict =
  | 'STRONG-CANDIDATE'    // profile shape + current regime + clock all support
  | 'LIKELY-CANDIDATE'
  | 'WEAK-CANDIDATE'
  | 'NOT-A-CANDIDATE'     // hard incompatibility detected
  | 'INSUFFICIENT-DATA';

export interface BeckhamEligibilityResult {
  taxYear: number;
  verdict: {
    overall:     OverallVerdict;
    confidence:  Confidence;
    headline:    string;
    rationale:   string;
  };
  signals:     BeckhamSignal[];
  estimatedAnnualSavingsEur?: number;
  kbCitations: KbCitation[];
  /** Holded fingerprint surfaced for downstream consumers (unified AEAT
   *  dashboard reads `holdedSignal.eurRevenueEur` + `foreignCurrencyRevenue`
   *  to compute the foreign-source share). */
  holdedSignal: {
    txnsLoaded:             number;
    eurRevenueEur:          number;
    foreignCurrencyRevenue: Array<{ currency: string; total: number }>;
    customerCountries:      Array<{ country: string; revenueEur: number; count: number }>;
    earliestInvoiceDate?:   string;
  };
  chartManifest: ChartSpec[];
  summary:     string;
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

interface RawHoldedData {
  txns:        any[];
  contacts:    any[];
  contactsById: Map<string, any>;
}

interface ProfileShape {
  totalEurRevenue:    number;
  totalForeignFx:     Array<{ currency: string; total: number }>;
  byYear:             Array<{ year: number; eur: number; fx: number; txns: number }>;
  byCustomerCountry:  Array<{ country: string; revenueEur: number; count: number }>;
  earliestActivity?:  Date;
  latestActivity?:    Date;
  aeatBillsObserved:  Array<{ date: Date; description: string; amount: number; modeloCode?: string }>;
  segsocialPayments:  Array<{ date: Date; amount: number; description: string }>;
  beckhamReferences:  Array<{ date: Date; description: string; amount: number }>;
  contactKindCounts:  { customer: number; supplier: number; other: number };
  parityHints:        string[];   // free-form observations the LLM may quote
}

const State = Annotation.Root({
  input:        Annotation<BeckhamEligibilityInput>({ default: () => ({} as any), reducer: (_, v) => v }),

  holdedRaw:    Annotation<RawHoldedData>({
    default: () => ({ txns: [], contacts: [], contactsById: new Map() }),
    reducer: (_, v) => v,
  }),
  profile:      Annotation<ProfileShape | null>({ default: () => null, reducer: (_, v) => v }),
  signals:      Annotation<BeckhamSignal[]>({ default: () => [], reducer: (curr, next) => [...curr, ...next] }),
  kbCitations:  Annotation<KbCitation[]>({ default: () => [], reducer: (_, v) => v }),
  estSavings:   Annotation<number | undefined>({ default: () => undefined, reducer: (_, v) => v }),

  result:       Annotation<BeckhamEligibilityResult | null>({ default: () => null, reducer: (_, v) => v }),
});

type S = typeof State.State;
type U = Partial<S>;

// ---------------------------------------------------------------------------
// Modelo / AEAT pattern matching — used to detect tax-payment behavior in
// Holded bill descriptions. Conservative regexes, case-insensitive.
// ---------------------------------------------------------------------------

const MODELO_RX = /\bmodelo\s*0?(100|130|131|151|303|349|390|720|111|115|180|184|190|200|210)\b/i;
const AEAT_PARTY_RX = /\b(agencia\s+tributaria|aeat|hacienda)\b/i;
const SEGSOCIAL_RX  = /\b(seguridad\s+social|tgss|tesorer[ií]a.*social|cuota\s+aut[óo]nomo)\b/i;
const BECKHAM_REF_RX = /\b(beckham|r[eé]gimen\s+especial.*desplazad|art[íi]?culo\s*9?3.*lirpf|impatriad)\b/i;

// ---------------------------------------------------------------------------
// Node 1 — load every signal source we can reach
// ---------------------------------------------------------------------------

async function load_signals(s: S): Promise<U> {
  const connected = new Set(s.input.connectedIntegrations ?? []);
  const lookbackYears = s.input.lookbackYears ?? 5;
  const since = new Date(Date.UTC(s.input.taxYear - lookbackYears + 1, 0, 1)).toISOString();

  let txns: any[]      = [];
  let contacts: any[]  = [];

  if (connected.has('holded')) {
    try {
      const [t, c] = await Promise.all([
        callToolForTenant(s.input.tenantId, HOLDED_MCP_SERVER_NAME, 'query_transactions', {
          since,
          limit: 500,
        }),
        callToolForTenant(s.input.tenantId, HOLDED_MCP_SERVER_NAME, 'list_contacts', { limit: 200 }),
      ]);
      txns     = extractFromMcpResult(t);
      contacts = extractFromMcpResult(c);
    } catch {
      // Holded ingestion in flight or transient error — proceed with what we have.
    }
  }

  const contactsById = new Map<string, any>();
  for (const k of contacts) {
    const id = String(k?.id ?? '');
    if (id) contactsById.set(id, k);
  }

  return { holdedRaw: { txns, contacts, contactsById } };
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
// Node 2 — derive the profile shape from raw transactions
// ---------------------------------------------------------------------------

function shape_profile(s: S): U {
  const { txns, contactsById } = s.holdedRaw;

  const fxMap          = new Map<string, number>();
  const byYear         = new Map<number, { eur: number; fx: number; txns: number }>();
  const byCustCountry  = new Map<string, { rev: number; n: number }>();
  const aeatBills: ProfileShape['aeatBillsObserved'] = [];
  const segPay: ProfileShape['segsocialPayments']    = [];
  const beckhamRefs: ProfileShape['beckhamReferences'] = [];
  const contactKinds   = { customer: 0, supplier: 0, other: 0 };
  const parityHints: string[] = [];

  let totalEur = 0;
  let earliest: Date | undefined;
  let latest:   Date | undefined;

  for (const t of txns) {
    const type      = t?.type === 'bill' ? 'bill' : 'invoice';
    const currency  = String(t?.currency ?? 'EUR').toUpperCase();
    const amount    = Number(t?.amount ?? 0);
    const date      = t?.date ? new Date(t.date) : undefined;
    const partyId   = t?.partyId ? String(t.partyId).replace(/^holded:/, '') : null;
    const partyName = String(t?.partyName ?? '');
    const desc      = String(t?.description ?? '');
    const year      = date ? date.getUTCFullYear() : 0;

    if (year > 0) {
      const cur = byYear.get(year) ?? { eur: 0, fx: 0, txns: 0 };
      cur.txns += 1;
      if (type === 'invoice') {
        if (currency === 'EUR') cur.eur += amount;
        else                    cur.fx  += amount;
      }
      byYear.set(year, cur);
    }

    if (type === 'invoice') {
      if (currency === 'EUR') totalEur += amount;
      else fxMap.set(currency, (fxMap.get(currency) ?? 0) + amount);

      const contact = partyId ? contactsById.get(partyId) : null;
      const country = contact?.billAddress?.countryCode ? String(contact.billAddress.countryCode).toUpperCase() : null;
      if (country) {
        const cur = byCustCountry.get(country) ?? { rev: 0, n: 0 };
        cur.n += 1;
        if (currency === 'EUR') cur.rev += amount;
        byCustCountry.set(country, cur);
      }
    }

    // AEAT bills — Hacienda payments
    if (type === 'bill' && date) {
      if (AEAT_PARTY_RX.test(partyName) || AEAT_PARTY_RX.test(desc) || MODELO_RX.test(desc)) {
        const m = desc.match(MODELO_RX);
        aeatBills.push({
          date,
          description: desc,
          amount,
          modeloCode: m ? m[1] : undefined,
        });
      }
      if (SEGSOCIAL_RX.test(partyName) || SEGSOCIAL_RX.test(desc)) {
        segPay.push({ date, description: desc, amount });
      }
    }

    // Beckham/Art.93 references anywhere — invoice or bill
    if (date && BECKHAM_REF_RX.test(desc)) {
      beckhamRefs.push({ date, description: desc, amount });
    }

    if (date && (!earliest || date < earliest)) earliest = date;
    if (date && (!latest   || date > latest))   latest   = date;
  }

  // Contact-kind tally
  for (const c of contactsById.values()) {
    const kind = String(c?.type ?? c?.kind ?? '').toLowerCase();
    if      (kind.includes('client')   || kind === 'customer') contactKinds.customer += 1;
    else if (kind.includes('supplier') || kind === 'provider') contactKinds.supplier += 1;
    else                                                       contactKinds.other    += 1;
  }

  // Parity hints — observations the rationale may quote
  if (txns.length === 0) parityHints.push('No Holded transactions visible — Holded may not be connected or ingestion is in flight.');
  if (contactsById.size === 0 && txns.length > 0) parityHints.push('Transactions present but no contacts loaded — country inference will be weak.');

  const profile: ProfileShape = {
    totalEurRevenue:    round2(totalEur),
    totalForeignFx:     Array.from(fxMap.entries())
      .map(([currency, total]) => ({ currency, total: round2(total) }))
      .sort((a, b) => b.total - a.total),
    byYear: Array.from(byYear.entries())
      .map(([year, v]) => ({ year, eur: round2(v.eur), fx: round2(v.fx), txns: v.txns }))
      .sort((a, b) => a.year - b.year),
    byCustomerCountry: Array.from(byCustCountry.entries())
      .map(([country, { rev, n }]) => ({ country, revenueEur: round2(rev), count: n }))
      .sort((a, b) => b.revenueEur - a.revenueEur),
    earliestActivity:  earliest,
    latestActivity:    latest,
    aeatBillsObserved: aeatBills,
    segsocialPayments: segPay,
    beckhamReferences: beckhamRefs,
    contactKindCounts: contactKinds,
    parityHints,
  };

  return { profile };
}

// ---------------------------------------------------------------------------
// Node 3 — KB citations
// ---------------------------------------------------------------------------

async function load_kb_citations(_: S): Promise<U> {
  // The Spanish corpus uses legal terminology, not the popular name "Beckham".
  // Search the two phrases that actually match in the corpus + the Modelo 151
  // form. Fail-soft per query so a single miss doesn't lose the others.
  const queries = ['trabajadores desplazados', 'régimen especial', 'Modelo 151'];
  const seen = new Set<string>();
  const citations: KbCitation[] = [];
  for (const q of queries) {
    try {
      const r = await searchKb(q, { limit: 3 });
      for (const h of r.hits) {
        const key = `${h.labels?.join(',')}::${JSON.stringify(h.properties)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        citations.push({
          label:      h.labels?.[0] ?? '(no label)',
          properties: h.properties,
        });
      }
    } catch { /* one bad query doesn't kill the others */ }
    if (citations.length >= 6) break;
  }
  return { kbCitations: citations };
}

// ---------------------------------------------------------------------------
// Node 4 — infer each signal deterministically from the profile + cert
// ---------------------------------------------------------------------------

function infer_signals(s: S): U {
  const p = s.profile!;
  const signals: BeckhamSignal[] = [];

  signals.push(inferProfileShape(p));
  signals.push(inferQualifyingBasis(p));
  signals.push(inferCurrentRegime(p));
  signals.push(inferResidencyTimeline(p, s.input.cert));
  signals.push(inferModelo149Status(p, signals));
  signals.push(inferSixYearClock(p, s.input.taxYear, signals));
  signals.push(inferAdjacentObligations(p));

  return { signals };
}

function inferProfileShape(p: ProfileShape): BeckhamSignal {
  const totalRev = p.totalEurRevenue + p.totalForeignFx.reduce((a, fx) => a + fx.total, 0);
  if (totalRev === 0) {
    return {
      code: 'PROFILE_SHAPE',
      label: 'Income profile',
      status: 'unknown',
      confidence: 'unknown',
      finding: 'No revenue records visible — Holded not connected or empty.',
      recommendedAction: 'Connect Holded so Sede can read your invoice history.',
      evidence: [],
    };
  }
  const fxPct = totalRev > 0 ? (totalRev - p.totalEurRevenue) / totalRev : 0;
  const topCountries = p.byCustomerCountry.slice(0, 3).map((c) => `${c.country} (${c.count} customers)`);

  if (fxPct >= 0.7) {
    return {
      code: 'PROFILE_SHAPE',
      label: 'Income profile',
      status: 'eligible-strong',
      confidence: 'high',
      finding: `${(fxPct * 100).toFixed(0)}% of revenue is foreign-source (€${fmt(p.totalEurRevenue)} EUR vs €${fmt(totalRev - p.totalEurRevenue)} non-EUR). Top customer locations: ${topCountries.join(', ') || 'unknown'}. This is the digital-nomad / HQP shape Beckham was designed for.`,
      recommendedAction: 'Beckham looks like the right regime. Verify Modelo 149 was filed within 6 months of your Spanish residency start.',
      evidence: [
        ...p.totalForeignFx.slice(0, 3).map((fx) => ({ source: 'holded', ref: `currency:${fx.currency}`, detail: `${fx.currency} ${fmt(fx.total)} invoiced` })),
        ...p.byCustomerCountry.slice(0, 3).map((c) => ({ source: 'holded', ref: `country:${c.country}`, detail: `${c.count} customers in ${c.country}, €${fmt(c.revenueEur)} EUR revenue` })),
      ],
    };
  }

  if (fxPct >= 0.3) {
    return {
      code: 'PROFILE_SHAPE',
      label: 'Income profile',
      status: 'mixed',
      confidence: 'medium',
      finding: `${(fxPct * 100).toFixed(0)}% foreign-source — a mixed profile. Beckham viable if the Spanish-source slice is genuine employment / director income, less attractive if it's autónomo invoicing to Spanish customers.`,
      recommendedAction: 'Confirm what the Spanish-source slice represents. If it\'s Spanish-employer payroll → Beckham still works. If it\'s autónomo invoicing → compare net tax under Beckham vs standard.',
      evidence: p.byCustomerCountry.slice(0, 4).map((c) => ({ source: 'holded', ref: `country:${c.country}`, detail: `${c.count} customers, €${fmt(c.revenueEur)} EUR revenue` })),
    };
  }

  return {
    code: 'PROFILE_SHAPE',
    label: 'Income profile',
    status: 'incompatible',
    confidence: 'medium',
    finding: `Revenue is almost entirely Spanish-source (€${fmt(p.totalEurRevenue)} EUR, only ${(fxPct * 100).toFixed(0)}% foreign). Beckham still works for Spanish-employer payroll, but autónomos invoicing Spanish clients usually don't benefit.`,
    recommendedAction: 'If you\'re salaried at a Spanish employer Beckham still applies. If you\'re autónomo with Spanish clients, run the standard-IRPF comparison before electing Beckham.',
    evidence: p.byCustomerCountry.slice(0, 4).map((c) => ({ source: 'holded', ref: `country:${c.country}`, detail: `€${fmt(c.revenueEur)} EUR revenue from ${c.count} customers` })),
  };
}

function inferQualifyingBasis(p: ProfileShape): BeckhamSignal {
  const totalRev = p.totalEurRevenue + p.totalForeignFx.reduce((a, fx) => a + fx.total, 0);
  const fxPct = totalRev > 0 ? (totalRev - p.totalEurRevenue) / totalRev : 0;
  const usCountry = p.byCustomerCountry.find((c) => c.country === 'US');
  const ukCountry = p.byCustomerCountry.find((c) => c.country === 'GB' || c.country === 'UK');
  const esCountry = p.byCustomerCountry.find((c) => c.country === 'ES');

  // Single-foreign-customer-dominance pattern → looks like an employed-by-foreign-co
  // pattern (digital nomad). Many-foreign-customers, fewer Spanish → freelance HQP.
  if (fxPct >= 0.6 && usCountry && (usCountry.count >= 5 || (!esCountry || usCountry.revenueEur > esCountry.revenueEur * 3))) {
    return {
      code: 'QUALIFYING_BASIS',
      label: 'Qualifying basis (Art. 93.1.b)',
      status: 'eligible-likely',
      confidence: 'medium',
      finding: `Heavy US customer base (${usCountry.count} customers) with low Spanish customer share — fits the "digital nomad" basis under Art. 93.1.b.4º (foreign employer + work-from-Spain visa). Could also be HQP/startup advisory.`,
      recommendedAction: 'Confirm which subsection of Art. 93.1.b applies: (a) employment contract, (b) director, (c) HQP, (d) digital nomad, (e) researcher. The acuse from the visa class often pre-determines this.',
      evidence: [
        { source: 'holded', ref: 'country:US', detail: `${usCountry.count} US customers, €${fmt(usCountry.revenueEur)} EUR revenue` },
        ...(ukCountry ? [{ source: 'holded', ref: 'country:GB', detail: `${ukCountry.count} UK customers` }] : []),
        ...(esCountry ? [{ source: 'holded', ref: 'country:ES', detail: `${esCountry.count} ES customers (relatively small)` }] : []),
      ],
    };
  }
  if (totalRev === 0) {
    return {
      code: 'QUALIFYING_BASIS',
      label: 'Qualifying basis (Art. 93.1.b)',
      status: 'unknown',
      confidence: 'unknown',
      finding: 'Cannot infer basis — no revenue data available.',
      recommendedAction: 'Connect Holded or upload payslips so Sede can detect the basis automatically.',
      evidence: [],
    };
  }
  return {
    code: 'QUALIFYING_BASIS',
    label: 'Qualifying basis (Art. 93.1.b)',
    status: 'inconclusive',
    confidence: 'low',
    finding: 'Profile does not match a textbook basis pattern unambiguously. Could fit employment, HQP, or director paths.',
    recommendedAction: 'Tell me your visa / contract type and I\'ll match it to the correct subsection of Art. 93.1.b.',
    evidence: p.byCustomerCountry.slice(0, 3).map((c) => ({ source: 'holded', ref: `country:${c.country}`, detail: `${c.count} customers, €${fmt(c.revenueEur)} EUR revenue` })),
  };
}

function inferCurrentRegime(p: ProfileShape): BeckhamSignal {
  // Modelo 130 = autónomo quarterly fractional IRPF. Beckham filers DO NOT pay it.
  const m130 = p.aeatBillsObserved.filter((b) => b.modeloCode === '130');
  const m100 = p.aeatBillsObserved.filter((b) => b.modeloCode === '100');
  const m151 = p.aeatBillsObserved.filter((b) => b.modeloCode === '151');
  const m303 = p.aeatBillsObserved.filter((b) => b.modeloCode === '303');

  if (m151.length > 0) {
    return {
      code: 'CURRENT_REGIME',
      label: 'Current tax regime',
      status: 'eligible-strong',
      confidence: 'high',
      finding: `Modelo 151 filings observed in Holded (${m151.length} payment(s)) — already filing under Beckham. The regime is active.`,
      recommendedAction: 'Use the Beckham · Modelo 151 sub-agent at filing season to compute the year\'s liability.',
      evidence: m151.slice(0, 3).map((b) => ({ source: 'holded', ref: `bill:${b.date.toISOString().slice(0, 10)}`, detail: `Modelo 151 — €${fmt(b.amount)}` })),
    };
  }

  if (m130.length > 0) {
    return {
      code: 'CURRENT_REGIME',
      label: 'Current tax regime',
      status: 'incompatible',
      confidence: 'high',
      finding: `Modelo 130 (autónomo quarterly fractional IRPF) paid ${m130.length} time(s). Beckham filers do NOT pay Modelo 130 — you're under the standard IRPF regime today.`,
      recommendedAction: 'If you believe you qualify for Beckham, file Modelo 149 *before* the 6-month-from-arrival window closes. If you\'re past it, Beckham is forfeit for this stay.',
      evidence: m130.slice(0, 3).map((b) => ({ source: 'holded', ref: `bill:${b.date.toISOString().slice(0, 10)}`, detail: `Modelo 130 — €${fmt(b.amount)}` })),
    };
  }

  if (m100.length > 0) {
    return {
      code: 'CURRENT_REGIME',
      label: 'Current tax regime',
      status: 'mixed',
      confidence: 'medium',
      finding: `Modelo 100 (standard annual IRPF) observed. Beckham filers use Modelo 151 instead — this suggests you're on standard IRPF today.`,
      recommendedAction: 'If your profile fits Beckham, consider filing Modelo 149 within the 6-month window of your next qualifying move.',
      evidence: m100.slice(0, 3).map((b) => ({ source: 'holded', ref: `bill:${b.date.toISOString().slice(0, 10)}`, detail: `Modelo 100 — €${fmt(b.amount)}` })),
    };
  }

  if (m303.length > 0) {
    return {
      code: 'CURRENT_REGIME',
      label: 'Current tax regime',
      status: 'inconclusive',
      confidence: 'medium',
      finding: `IVA Modelo 303 paid ${m303.length} time(s) — confirms you're an active autónomo, but VAT filings are compatible with both Beckham and standard IRPF. No Modelo 130 (IRPF fractional) seen, which slightly favors Beckham.`,
      recommendedAction: 'Sede needs an AEAT lookup to confirm regime. Once the AEAT driver is online I can pull "datos fiscales" to verify directly.',
      evidence: m303.slice(0, 3).map((b) => ({ source: 'holded', ref: `bill:${b.date.toISOString().slice(0, 10)}`, detail: `Modelo 303 — €${fmt(b.amount)}` })),
    };
  }

  return {
    code: 'CURRENT_REGIME',
    label: 'Current tax regime',
    status: 'unknown',
    confidence: 'unknown',
    finding: 'No AEAT tax payments visible in Holded. Either you don\'t track them in Holded or there were none in the lookback window.',
    recommendedAction: 'Once the AEAT driver ships, Sede will pull your filing history directly. For now you can tell me which modelos you file annually.',
    evidence: [],
  };
}

function inferResidencyTimeline(p: ProfileShape, cert?: BeckhamEligibilityInput['cert']): BeckhamSignal {
  const earliest = p.earliestActivity;
  const certIssued = cert?.notBefore;
  const nif = cert?.nif ?? '';
  const isNie = /^[XYZ]/i.test(nif);

  const ev: BeckhamSignal['evidence'] = [];
  if (certIssued) ev.push({ source: 'cert', ref: `notBefore:${certIssued.toISOString().slice(0, 10)}`, detail: `Spanish digital cert issued ${certIssued.toISOString().slice(0, 10)} by ${cert?.issuerCN ?? 'unknown CA'}` });
  if (nif)        ev.push({ source: 'cert', ref: `nif:${nif}`, detail: isNie ? `NIE format (${nif.charAt(0).toUpperCase()}-prefix) — foreigner with Spanish residency` : `DNI format — Spanish national` });
  if (earliest)   ev.push({ source: 'holded', ref: `firstActivity:${earliest.toISOString().slice(0, 10)}`, detail: `Earliest Holded transaction ${earliest.toISOString().slice(0, 10)}` });

  if (!earliest && !certIssued) {
    return {
      code: 'RESIDENCY_TIMELINE',
      label: 'Spanish-residency timeline',
      status: 'unknown',
      confidence: 'unknown',
      finding: 'No timeline anchors found — no Holded transactions and no cert issuance date.',
      recommendedAction: 'Upload your cert and connect Holded so Sede can anchor your residency timeline.',
      evidence: ev,
    };
  }

  // Earliest of (first Holded activity, cert issuance) is a reasonable lower
  // bound for "started Spanish activity". The 5-year prior-non-residency
  // requirement compares to that anchor.
  const anchorDate = earliest && certIssued
    ? (earliest < certIssued ? earliest : certIssued)
    : (earliest ?? certIssued)!;
  const yearsAgo = Math.floor((Date.now() - anchorDate.getTime()) / (1000 * 60 * 60 * 24 * 365.25));

  if (isNie && yearsAgo <= 2) {
    return {
      code: 'RESIDENCY_TIMELINE',
      label: 'Spanish-residency timeline',
      status: 'eligible-likely',
      confidence: 'medium',
      finding: `Spanish activity began ~${yearsAgo} year(s) ago (${anchorDate.toISOString().slice(0, 10)}). NIE format ${nif.charAt(0).toUpperCase()}-prefix consistent with recent inbound arrival — the typical Beckham filer.`,
      recommendedAction: 'For 5-year prior-non-residency proof keep evidence of non-Spanish tax residency in the 5 years before the anchor date (foreign tax returns, foreign address registration, etc.).',
      evidence: ev,
    };
  }
  if (isNie && yearsAgo <= 6) {
    return {
      code: 'RESIDENCY_TIMELINE',
      label: 'Spanish-residency timeline',
      status: 'mixed',
      confidence: 'medium',
      finding: `Spanish activity ~${yearsAgo} years old. Within the 6-year Beckham window if Modelo 149 was filed at arrival.`,
      recommendedAction: 'Check the Modelo 149 acuse — without it, AEAT will treat you as standard-IRPF regardless of profile shape.',
      evidence: ev,
    };
  }
  if (isNie && yearsAgo > 6) {
    return {
      code: 'RESIDENCY_TIMELINE',
      label: 'Spanish-residency timeline',
      status: 'incompatible',
      confidence: 'medium',
      finding: `Spanish activity ${yearsAgo} years old — past the 6-year Beckham clock if you ever elected it. Beckham is one-shot, can't re-elect after a 5-year gap from prior use.`,
      recommendedAction: 'Plan around standard IRPF. Use the Renta · Modelo 100 sub-agent.',
      evidence: ev,
    };
  }

  // DNI (Spanish national)
  return {
    code: 'RESIDENCY_TIMELINE',
    label: 'Spanish-residency timeline',
    status: 'inconclusive',
    confidence: 'low',
    finding: `DNI format suggests Spanish national. Beckham can still apply (e.g., a Spaniard who lived abroad 5+ years and returned) but the prior-non-residency proof is the load-bearing piece.`,
    recommendedAction: 'If you spent 5+ years tax-resident outside Spain immediately before your last move back, Beckham may apply. Otherwise standard IRPF.',
    evidence: ev,
  };
}

function inferModelo149Status(p: ProfileShape, prior: BeckhamSignal[]): BeckhamSignal {
  // Strongest signal — explicit Beckham/Art.93 reference in any Holded record.
  if (p.beckhamReferences.length > 0) {
    const first = p.beckhamReferences[0];
    return {
      code: 'MODELO_149_STATUS',
      label: 'Modelo 149 election',
      status: 'eligible-strong',
      confidence: 'high',
      finding: `Explicit Beckham/Art. 93 reference found in Holded record dated ${first.date.toISOString().slice(0, 10)}: "${first.description.slice(0, 100)}". Modelo 149 likely on file.`,
      recommendedAction: 'Confirm the Modelo 149 acuse with AEAT (download from sede.agenciatributaria.gob.es).',
      evidence: p.beckhamReferences.slice(0, 3).map((b) => ({ source: 'holded', ref: `record:${b.date.toISOString().slice(0, 10)}`, detail: b.description.slice(0, 120) })),
    };
  }

  // Modelo 151 paid → 149 was filed at some point.
  const m151 = p.aeatBillsObserved.find((b) => b.modeloCode === '151');
  if (m151) {
    return {
      code: 'MODELO_149_STATUS',
      label: 'Modelo 149 election',
      status: 'eligible-strong',
      confidence: 'high',
      finding: `Modelo 151 was paid (${m151.date.toISOString().slice(0, 10)}) — Modelo 149 must have been filed earlier to make that legal. Election is on file.`,
      recommendedAction: 'Use the Beckham · Modelo 151 sub-agent for this year\'s filing.',
      evidence: [{ source: 'holded', ref: `bill:${m151.date.toISOString().slice(0, 10)}`, detail: `Modelo 151 paid €${fmt(m151.amount)}` }],
    };
  }

  // Modelo 130 paid → Beckham NOT on file.
  const m130 = p.aeatBillsObserved.find((b) => b.modeloCode === '130');
  if (m130) {
    return {
      code: 'MODELO_149_STATUS',
      label: 'Modelo 149 election',
      status: 'incompatible',
      confidence: 'high',
      finding: `Modelo 130 paid (${m130.date.toISOString().slice(0, 10)}) — Beckham filers don't pay 130, so 149 was never filed (or was rejected).`,
      recommendedAction: 'If still within 6 months of arrival, file Modelo 149 immediately. If past the window, Beckham is forfeit for this stay.',
      evidence: [{ source: 'holded', ref: `bill:${m130.date.toISOString().slice(0, 10)}`, detail: `Modelo 130 paid €${fmt(m130.amount)}` }],
    };
  }

  // Otherwise — no signal either way.
  const profileShape = prior.find((sig) => sig.code === 'PROFILE_SHAPE');
  const looksBeckham = profileShape?.status === 'eligible-strong';
  return {
    code: 'MODELO_149_STATUS',
    label: 'Modelo 149 election',
    status: looksBeckham ? 'inconclusive' : 'unknown',
    confidence: 'low',
    finding: looksBeckham
      ? 'Profile fits Beckham but no Modelo 149 / 151 trace in Holded. Election cannot be confirmed without AEAT access.'
      : 'No Modelo 149 / 151 trace and the profile doesn\'t obviously fit Beckham.',
    recommendedAction: looksBeckham
      ? 'AEAT integration would confirm filing status. For now, upload the Modelo 149 acuse PDF if you have it.'
      : 'Standard-IRPF flow is more likely the right fit. Check the Renta · Modelo 100 sub-agent.',
    evidence: [],
  };
}

function inferSixYearClock(p: ProfileShape, taxYear: number, prior: BeckhamSignal[]): BeckhamSignal {
  // Only computable if we have a M149 election year. Heuristic: use the year
  // of the *earliest* Beckham reference, or year of the earliest Modelo 151
  // payment, or year-of-cert-issuance when residency looks recent.
  const m149Status = prior.find((sig) => sig.code === 'MODELO_149_STATUS');

  let electionYear: number | undefined;
  let evidence: BeckhamSignal['evidence'] = [];

  if (p.beckhamReferences.length > 0) {
    const e = p.beckhamReferences.reduce((acc, b) => (!acc || b.date < acc ? b.date : acc), undefined as Date | undefined);
    if (e) {
      electionYear = e.getUTCFullYear();
      evidence.push({ source: 'holded', ref: `beckhamRef:${e.toISOString().slice(0, 10)}`, detail: `Earliest Beckham reference in Holded` });
    }
  } else {
    const m151s = p.aeatBillsObserved.filter((b) => b.modeloCode === '151');
    if (m151s.length > 0) {
      const earliest = m151s.reduce((acc, b) => (!acc || b.date < acc ? b.date : acc), undefined as Date | undefined);
      if (earliest) {
        // M151 filings happen the year AFTER the tax year, so election ≤ year before earliest filing
        electionYear = earliest.getUTCFullYear() - 1;
        evidence.push({ source: 'holded', ref: `m151:${earliest.toISOString().slice(0, 10)}`, detail: `Earliest Modelo 151 — implies election ≤ ${electionYear}` });
      }
    }
  }

  if (!electionYear) {
    return {
      code: 'SIX_YEAR_CLOCK',
      label: 'Six-year clock',
      status: m149Status?.status === 'eligible-strong' ? 'inconclusive' : 'unknown',
      confidence: 'unknown',
      finding: 'Election year could not be inferred — no Beckham reference or Modelo 151 payment found in Holded.',
      recommendedAction: 'Upload the Modelo 149 acuse PDF or wait for the AEAT driver to land.',
      evidence: [],
    };
  }

  const yearOfSix = taxYear - electionYear + 1;
  const finalYear = electionYear + 5;
  let status: SignalStatus;
  let finding: string;
  let action: string | null;

  if (yearOfSix < 1) {
    status = 'inconclusive';
    finding = `Inferred election year ${electionYear} is after the requested tax year ${taxYear}.`;
    action = 'Re-check the election year — there may be a future-dated reference confusing the inference.';
  } else if (yearOfSix > 6) {
    status = 'incompatible';
    finding = `Inferred election year ${electionYear} → six-year clock ended ${finalYear}. ${taxYear} is year ${yearOfSix} (past the regime).`;
    action = 'Switch to standard IRPF (Modelo 100) for filings from ' + (finalYear + 1) + ' onwards.';
  } else if (yearOfSix === 6) {
    status = 'mixed';
    finding = `Final Beckham year (year 6 of 6) — last filing is ${finalYear}, then standard IRPF.`;
    action = 'Plan year-end positioning: deferring foreign income realisation to ' + (finalYear + 1) + ' loses the Beckham exclusion.';
  } else {
    status = 'eligible-strong';
    finding = `Year ${yearOfSix} of 6 — Beckham regime active through ${finalYear}.`;
    action = `Use Modelo 151 each spring until ${finalYear + 1}.`;
  }

  return {
    code: 'SIX_YEAR_CLOCK',
    label: 'Six-year clock',
    status,
    confidence: 'medium',
    finding,
    recommendedAction: action,
    evidence,
  };
}

function inferAdjacentObligations(p: ProfileShape): BeckhamSignal {
  // Modelo 720 (foreign asset declaration). Beckham doesn't exempt it.
  const m720 = p.aeatBillsObserved.filter((b) => b.modeloCode === '720');
  const m200 = p.aeatBillsObserved.filter((b) => b.modeloCode === '200');  // Wealth tax

  if (m720.length > 0 || m200.length > 0) {
    const refs: BeckhamSignal['evidence'] = [];
    if (m720.length > 0) refs.push({ source: 'holded', ref: 'modelo:720', detail: `Modelo 720 filed (${m720.length} time(s))` });
    if (m200.length > 0) refs.push({ source: 'holded', ref: 'modelo:200', detail: `Modelo 200 (wealth) filed (${m200.length} time(s))` });
    return {
      code: 'ADJACENT_OBLIGATIONS',
      label: 'Adjacent obligations (Modelo 720 / wealth)',
      status: 'mixed',
      confidence: 'medium',
      finding: 'You already file at least one Beckham-adjacent return (720 or wealth). These survive Beckham unchanged.',
      recommendedAction: 'Stay current on these — Modelo 720 deadline is March 31 of the year after the asset was held.',
      evidence: refs,
    };
  }

  // No 720/wealth observed — could be benign (no foreign assets) or a gap.
  return {
    code: 'ADJACENT_OBLIGATIONS',
    label: 'Adjacent obligations (Modelo 720 / wealth)',
    status: 'unknown',
    confidence: 'low',
    finding: 'No Modelo 720 or wealth-tax filings observed in Holded. Either you have no foreign assets > €50k per category, or these aren\'t tracked in Holded.',
    recommendedAction: 'If you hold any foreign bank / brokerage / property > €50k in a category, Modelo 720 is required regardless of Beckham status.',
    evidence: [],
  };
}

// ---------------------------------------------------------------------------
// Node 5 — estimate savings if profile shape suggests labor income
// ---------------------------------------------------------------------------

function estimate_savings(s: S): U {
  const p = s.profile!;
  // Use the Spanish-source EUR revenue as a labor proxy — only valid when the
  // user is salaried at a Spanish employer. We flag the estimate as such.
  const labor = p.totalEurRevenue;
  if (labor <= 0) return { estSavings: undefined };
  const beckhamTax = Math.min(labor, 600_000) * 0.24 + Math.max(0, labor - 600_000) * 0.47;
  const standardTax = applyGeneralIrpfBrackets(labor);
  return { estSavings: round2(standardTax - beckhamTax) };
}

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
  let remaining = amount; let from = 0; let tax = 0;
  for (const b of brackets) {
    if (remaining <= 0) break;
    const inHere = Math.min(remaining, b.upTo - from);
    tax += inHere * b.rate;
    remaining -= inHere;
    from = b.upTo;
  }
  return round2(tax);
}

// ---------------------------------------------------------------------------
// Node 6 — persist every signal to the tenant FalkorDB graph
// ---------------------------------------------------------------------------

async function persist_to_graph(s: S): Promise<U> {
  const tenantId = s.input.tenantId;
  const now = new Date().toISOString();
  const taxYear = s.input.taxYear;

  // Header node — one per tenant + taxYear. Replaces the prior run's signals
  // for the same tax year via MERGE so the dashboard always reads the latest.
  await graphWrite(
    tenantId,
    `MERGE (run:BeckhamRun { tenantTaxYear: $key })
       SET run.tenantId = $tenantId, run.taxYear = $taxYear, run.computedAt = $now`,
    { key: `${tenantId}:${taxYear}`, tenantId, taxYear, now },
  );

  // Drop the previous run's :BeckhamSignal nodes for this tax-year so the
  // refresh is authoritative. Delete by relationship from the run header.
  await graphWrite(
    tenantId,
    `MATCH (run:BeckhamRun { tenantTaxYear: $key })-[:HAS_SIGNAL]->(sig:BeckhamSignal)
     DETACH DELETE sig`,
    { key: `${tenantId}:${taxYear}` },
  );

  // Persist each signal as its own node, linked from the run, with evidence
  // edges pointing at the source records (best-effort string match on the
  // ref — exact graph linking is followup).
  for (const sig of s.signals) {
    await graphWrite(
      tenantId,
      `MATCH (run:BeckhamRun { tenantTaxYear: $key })
       CREATE (sig:BeckhamSignal {
         code: $code, label: $label, status: $status, confidence: $confidence,
         finding: $finding, recommendedAction: $action, evidenceCount: $evCount,
         computedAt: $now
       })
       CREATE (run)-[:HAS_SIGNAL]->(sig)`,
      {
        key:       `${tenantId}:${taxYear}`,
        code:      sig.code,
        label:     sig.label,
        status:    sig.status,
        confidence: sig.confidence,
        finding:   sig.finding,
        action:    sig.recommendedAction ?? '',
        evCount:   sig.evidence.length,
        now,
      },
    );
    for (const ev of sig.evidence) {
      await graphWrite(
        tenantId,
        `MATCH (sig:BeckhamSignal { code: $code }), (run:BeckhamRun { tenantTaxYear: $key })
         WHERE (run)-[:HAS_SIGNAL]->(sig)
         CREATE (ev:BeckhamEvidence { source: $source, ref: $ref, detail: $detail })
         CREATE (sig)-[:BASED_ON]->(ev)`,
        { code: sig.code, key: `${tenantId}:${taxYear}`, source: ev.source, ref: ev.ref, detail: ev.detail },
      );
    }
  }

  return {};
}

// ---------------------------------------------------------------------------
// Node 7 — compose verdict + chart manifest
// ---------------------------------------------------------------------------

function render_dashboard(s: S): U {
  const sig = s.signals;
  const p = s.profile!;

  // Overall verdict — derived from a small priority order:
  //   any 'incompatible' high-confidence → NOT-A-CANDIDATE
  //   profile + basis + 149 + clock all 'eligible-strong'/'eligible-likely' → STRONG
  //   else weighted blend.
  const hasHardIncompat = sig.some((g) => g.status === 'incompatible' && (g.confidence === 'high' || g.confidence === 'medium'));
  const strong = sig.filter((g) => g.status === 'eligible-strong').length;
  const likely = sig.filter((g) => g.status === 'eligible-likely').length;
  const mixed  = sig.filter((g) => g.status === 'mixed').length;
  const unknown = sig.filter((g) => g.status === 'unknown' || g.status === 'inconclusive').length;

  let overall: OverallVerdict;
  let headline: string;
  let rationale: string;
  let confidence: Confidence;

  if (hasHardIncompat) {
    overall = 'NOT-A-CANDIDATE';
    confidence = 'high';
    headline = 'Beckham not viable for this profile.';
    const block = sig.find((g) => g.status === 'incompatible' && g.confidence === 'high') ?? sig.find((g) => g.status === 'incompatible');
    rationale = block ? `Blocking signal: ${block.label} — ${block.finding}` : 'Hard incompatibility detected.';
  } else if (strong + likely >= 3 && unknown <= 2) {
    overall = 'STRONG-CANDIDATE';
    confidence = 'high';
    headline = 'Strong Beckham candidate — profile, basis, and timeline all align.';
    rationale = `${strong} strong-fit signals + ${likely} likely-fit out of ${sig.length}.`;
  } else if (strong + likely >= 2) {
    overall = 'LIKELY-CANDIDATE';
    confidence = 'medium';
    headline = 'Likely Beckham candidate — a few gaps to close.';
    rationale = `${strong + likely} supporting signals, ${unknown} need confirmation.`;
  } else if (unknown >= sig.length - 1) {
    overall = 'INSUFFICIENT-DATA';
    confidence = 'low';
    headline = 'Not enough data yet — connect Holded + upload cert for inference.';
    rationale = 'Most signals are inconclusive because the source systems are not connected.';
  } else {
    overall = 'WEAK-CANDIDATE';
    confidence = 'low';
    headline = 'Weak Beckham case — profile leans toward standard IRPF.';
    rationale = `Only ${strong + likely} positive signals; ${mixed} mixed; ${unknown} inconclusive.`;
  }

  // Chart manifest
  const manifest: ChartSpec[] = [];

  // 1) KPI — verdict
  manifest.push({
    type: 'kpi',
    title: `Beckham verdict — ${overall}`,
    subtitle: `${headline} — confidence: ${confidence}.`,
    value: strong + likely,
    unit: `/${sig.length} supportive signals`,
  });

  // 2) KPI — Holded data coverage
  manifest.push({
    type: 'kpi',
    title: 'Source coverage',
    subtitle: `${p.byYear.length} year(s) of Holded data, ${p.byCustomerCountry.length} customer countries, ${p.aeatBillsObserved.length} AEAT bill(s) observed.`,
    value: s.holdedRaw.txns.length,
    unit: ' transactions',
  });

  // 3) KPI — estimated annual savings (if profile shape has Spanish-source labor)
  if (typeof s.estSavings === 'number' && p.totalEurRevenue > 0) {
    manifest.push({
      type: 'kpi',
      title: 'Estimated annual savings vs standard IRPF',
      subtitle: `Assumes the €${fmt(p.totalEurRevenue)} EUR revenue is Spanish-employer payroll (not autónomo).`,
      value: s.estSavings,
      unit: '€',
    });
  }

  // 4) Signals table — every detected signal with action
  manifest.push({
    type: 'table',
    title: 'Detected signals',
    subtitle: `What the data says — pulled live, persisted to the tenant graph.`,
    columns: ['Signal', 'Status', 'Confidence', 'Finding', 'Recommended action'],
    rows: sig.map((g) => [
      g.label,
      statusLabel(g.status),
      g.confidence,
      g.finding,
      g.recommendedAction ?? '—',
    ]),
  });

  // 5) Revenue currency mix
  if (p.totalForeignFx.length > 0 || p.totalEurRevenue > 0) {
    const slices = [
      ...(p.totalEurRevenue > 0 ? [{ name: 'EUR', value: p.totalEurRevenue }] : []),
      ...p.totalForeignFx.map((fx) => ({ name: fx.currency, value: fx.total })),
    ];
    manifest.push({
      type: 'pie',
      title: 'Revenue currency mix',
      subtitle: 'Non-EUR share is the strongest Beckham-shape indicator.',
      unit: '€',
      slices,
    });
  }

  // 6) Customer countries
  if (p.byCustomerCountry.length > 0) {
    const top = p.byCustomerCountry.slice(0, 8);
    manifest.push({
      type: 'bar',
      title: 'Customer countries by EUR revenue',
      subtitle: 'Geographic concentration narrows the qualifying-basis subsection.',
      unit: '€',
      labels: top.map((c) => c.country),
      series: [{ name: 'Revenue', values: top.map((c) => c.revenueEur) }],
    });
  }

  // 7) Year-over-year activity
  if (p.byYear.length > 1) {
    manifest.push({
      type: 'stacked_bar',
      title: 'Yearly revenue (EUR vs FX)',
      subtitle: 'Activity duration anchors the residency timeline.',
      unit: '€',
      labels: p.byYear.map((y) => String(y.year)),
      series: [
        { name: 'EUR',          values: p.byYear.map((y) => y.eur), color: '#22c55e' },
        { name: 'Foreign FX',   values: p.byYear.map((y) => y.fx),  color: '#eab308' },
      ],
    });
  }

  // 8) Evidence table — the source records driving the strongest signals
  const allEv = sig.flatMap((g) => g.evidence.map((e) => ({ signal: g.label, ...e })));
  if (allEv.length > 0) {
    manifest.push({
      type: 'table',
      title: 'Evidence trail',
      subtitle: 'Every signal links back to source records — written to db_<tenant> as :BASED_ON edges.',
      columns: ['Signal', 'Source', 'Ref', 'Detail'],
      rows: allEv.slice(0, 20).map((e) => [e.signal, e.source, e.ref, e.detail]),
    });
  }

  // 9) KB citations (if KB layer is online)
  if (s.kbCitations.length > 0) {
    manifest.push({
      type: 'table',
      title: 'Tax-KB rule citations',
      subtitle: 'Spain Tax Knowledgebase — Beckham / Art. 93 LIRPF nodes.',
      columns: ['Node', 'Title / Ref'],
      rows: s.kbCitations.slice(0, 6).map((c) => [
        c.label,
        String(c.properties?.title ?? c.properties?.name ?? c.properties?.text ?? c.properties?.ref ?? '(see properties)').slice(0, 120),
      ]),
    });
  }

  const summary =
    `${headline} ${rationale} ` +
    (p.byYear.length > 0
      ? `Holded: ${p.byYear.length} year(s), €${fmt(p.totalEurRevenue)} EUR + ${p.totalForeignFx.map((fx) => `${fx.currency} ${fmt(fx.total)}`).join(' / ') || 'no FX'}. `
      : 'No Holded data. ') +
    (s.estSavings != null ? `Estimated savings vs standard IRPF: €${fmt(s.estSavings)} (assuming the EUR revenue is Spanish payroll). ` : '') +
    `${strong + likely} supportive / ${sig.filter((g) => g.status === 'incompatible').length} blocking / ${unknown} inconclusive of ${sig.length} signals.`;

  const result: BeckhamEligibilityResult = {
    taxYear: s.input.taxYear,
    verdict: { overall, confidence, headline, rationale },
    signals: sig,
    estimatedAnnualSavingsEur: s.estSavings,
    kbCitations: s.kbCitations,
    holdedSignal: {
      txnsLoaded:             s.holdedRaw.txns.length,
      eurRevenueEur:          p.totalEurRevenue,
      foreignCurrencyRevenue: p.totalForeignFx,
      customerCountries:      p.byCustomerCountry,
      earliestInvoiceDate:    p.earliestActivity ? p.earliestActivity.toISOString().slice(0, 10) : undefined,
    },
    chartManifest: manifest,
    summary,
  };

  return { result };
}

function statusLabel(s: SignalStatus): string {
  if (s === 'eligible-strong') return 'STRONG ✓';
  if (s === 'eligible-likely') return 'LIKELY ✓';
  if (s === 'mixed')           return 'MIXED';
  if (s === 'incompatible')    return 'BLOCKS ✗';
  if (s === 'inconclusive')    return '—';
  return 'NO DATA';
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function round2(n: number): number { return Math.round(n * 100) / 100; }
function fmt(n: number): string {
  return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// ---------------------------------------------------------------------------
// Graph wiring
// ---------------------------------------------------------------------------

async function persist_to_profile_node(s: S): Promise<U> {
  const r = s.result;
  const p = s.profile;
  if (!r || !p) return {};
  const fxTotal  = p.totalForeignFx.reduce((a: number, fx: { total: number }) => a + fx.total, 0);
  const totalRev = p.totalEurRevenue + fxTotal;
  const foreignSourcePct = totalRev > 0 ? Math.round((fxTotal / totalRev) * 1000) / 1000 : 0;
  const currentRegime = s.signals.find((g) => g.code === 'CURRENT_REGIME');
  const regime: 'beckham' | 'standard-irpf' | 'unknown' =
    currentRegime?.status === 'eligible-strong' ? 'beckham' :
    currentRegime?.status === 'incompatible'    ? 'standard-irpf' :
    'unknown';
  await updateProfileSection(s.input.tenantId, 'fiscal', {
    regime,
    beckhamVerdict:    r.verdict.overall,
    beckhamConfidence: r.verdict.confidence,
    foreignSourcePct,
    summary:           r.summary,
  });
  if (s.holdedRaw.txns.length > 0) {
    await updateProfileSource(s.input.tenantId, 'holded', {
      connected:         true,
      txnCount:          s.holdedRaw.txns.length,
      eurRevenue:        p.totalEurRevenue,
      foreignFxRevenue:  p.totalForeignFx,
      customerCountries: p.byCustomerCountry,
      earliestActivity:  p.earliestActivity ? p.earliestActivity.toISOString().slice(0, 10) : undefined,
    });
  }
  await updateProfileSection(s.input.tenantId, 'activity', {
    lastBeckhamRefreshAt: new Date(),
  });
  return {};
}

export function buildBeckhamEligibilityGraph() {
  const g = new StateGraph(State)
    .addNode('load_signals',       load_signals)
    .addNode('shape_profile',      shape_profile)
    .addNode('load_kb_citations',  load_kb_citations)
    .addNode('infer_signals',      infer_signals)
    .addNode('estimate_savings',   estimate_savings)
    .addNode('persist_to_graph',   persist_to_graph)
    .addNode('render_dashboard',   render_dashboard)
    .addNode('persist_to_profile', persist_to_profile_node);

  g.addEdge(START,                  'load_signals');
  g.addEdge('load_signals',         'shape_profile');
  g.addEdge('shape_profile',        'load_kb_citations');
  g.addEdge('load_kb_citations',    'infer_signals');
  g.addEdge('infer_signals',        'estimate_savings');
  g.addEdge('estimate_savings',     'persist_to_graph');
  g.addEdge('persist_to_graph',     'render_dashboard');
  g.addEdge('render_dashboard',     'persist_to_profile');
  g.addEdge('persist_to_profile',   END);

  return g.compile();
}

export async function runBeckhamEligibility(
  input: BeckhamEligibilityInput,
): Promise<BeckhamEligibilityResult> {
  const graph = buildBeckhamEligibilityGraph();
  const final = await graph.invoke({ input });
  if (!final.result) throw new Error('Beckham eligibility returned no result');
  return final.result;
}

/**
 * Read-back — fetch the persisted BeckhamSignal nodes for a tenant + tax year
 * straight from the tenant graph. Useful for fast dashboard loads when nothing
 * has changed since the last inference run.
 */
export async function readPersistedBeckhamSignals(
  tenantId: string,
  taxYear: number,
): Promise<BeckhamSignal[]> {
  const rows = await graphQuery<any>(
    tenantId,
    `MATCH (run:BeckhamRun { tenantTaxYear: $key })-[:HAS_SIGNAL]->(sig:BeckhamSignal)
     OPTIONAL MATCH (sig)-[:BASED_ON]->(ev:BeckhamEvidence)
     RETURN sig, collect({ source: ev.source, ref: ev.ref, detail: ev.detail }) AS evidence`,
    { key: `${tenantId}:${taxYear}` },
  );
  return rows.map((r) => {
    const sig = (r.sig?.properties ?? r.sig) as any;
    const evRaw = (r.evidence ?? []) as Array<{ source?: string; ref?: string; detail?: string }>;
    return {
      code:              String(sig.code ?? ''),
      label:             String(sig.label ?? ''),
      status:            (sig.status ?? 'unknown') as SignalStatus,
      confidence:        (sig.confidence ?? 'unknown') as Confidence,
      finding:           String(sig.finding ?? ''),
      recommendedAction: sig.recommendedAction ? String(sig.recommendedAction) : null,
      evidence:          evRaw.filter((e) => e?.source).map((e) => ({
        source: String(e.source),
        ref:    String(e.ref ?? ''),
        detail: String(e.detail ?? ''),
      })),
    };
  });
}
