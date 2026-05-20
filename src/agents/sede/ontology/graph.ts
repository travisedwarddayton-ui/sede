/**
 * Sede Ontology-Build — engineered LangGraph.
 *
 * The pipeline that maintains the per-tenant semantic graph. Travis
 * 2026-05-18: "make langgraphs for all the query types" → "Now engineer
 * a LangGraph to build it". This is the build side.
 *
 * Pipeline (all idempotent, fail-soft per projector):
 *
 *   init_indexes
 *     ↓
 *   load_inventory                 ← discover what sources are available
 *     ↓
 *   project_cert_identity          ← :Person, :Cert, :Nationality, :TaxResidency
 *   project_user_confirmations     ← :TaxRegime (user-confirmed)
 *   project_aeat_census            ← :TaxRegime (AEAT), :IaeActivity, :Address
 *   project_holded_counterparties  ← :Counterparty per Holded contact
 *   project_holded_income          ← :IncomeLine per Holded invoice
 *   project_holded_expenses        ← :ExpenseLine per Holded bill
 *   project_calendar_obligations   ← :Obligation per Calendario item
 *   project_eligibility_signals    ← :EligibilitySignal per Beckham signal
 *   project_aeat_filings           ← :Filing per AEAT filing-history record
 *   project_aeat_notifications     ← :Notification per AEAT mailbox item
 *   project_fiscal_periods         ← :FiscalYear, :FiscalQuarter (current ± 2y)
 *     ↓
 *   link_tax_kb_rules              ← search spain_tax_corpus for each
 *                                    Obligation / TaxRegime / IaeActivity,
 *                                    create :KbRuleRef shadows, link via
 *                                    DEFINED_BY / GROUNDED_IN edges
 *     ↓
 *   compute_diagnostics + render
 *
 * Output: a chart manifest the Sede agent renders showing what was
 * materialized, plus per-entity counts and the new edges added in this run.
 */

import { StateGraph, Annotation, START, END } from '@langchain/langgraph';

import { getProfile } from '../../../core/profile/profile.js';
import { personsCol } from '../../../core/db/mongo.js';
import { searchKb } from '../../../core/tax-kb/client.js';
import { resolveKbRule } from '../../../core/ontology/kb-resolver.js';
import { runDehuLogin } from '../../dehu/login/graph.js';
import { runSegSocialLogin } from '../../segsocial/login/graph.js';
import { runDgtLogin } from '../../dgt/login/graph.js';
import { runExtranjeriaLogin } from '../../extranjeria/login/graph.js';
import { runAjuntamentLogin } from '../../ajuntament/login/graph.js';
import { runCalendario } from '../../aeat/calendario/graph.js';
import { runBeckhamEligibility } from '../../aeat/beckham-eligibility/graph.js';
import { runAeatDownload } from '../../aeat/download/graph.js';
import { callToolForTenant } from '../../../core/agents/mcp.js';

import { initOntologyIndexes } from '../../../core/ontology/init.js';
import {
  recordSource,
  upsertPerson,
  upsertNationality,
  upsertTaxResidency,
  upsertCert,
  upsertTaxRegime,
  upsertIaeActivity,
  upsertAddress,
  upsertCounterparty,
  upsertIncomeLine,
  upsertExpenseLine,
  upsertFiscalYear,
  upsertFiscalQuarter,
  upsertObligation,
  upsertFiling,
  upsertNotification,
  upsertEligibilitySignal,
  upsertKbRuleRef,
  linkDefinedBy,
  linkGroundedIn,
  entityCountsByLabel,
} from '../../../core/ontology/writer.js';
import type { TenantId } from '../../../core/types/branded.js';
import type { QueryChartSpec, QueryResult, QueryDiagnostics, BaseQueryInput } from '../queries/types.js';

const HOLDED_MCP_SERVER_NAME = 'holded';

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

interface ProjectorRun {
  name:        string;
  ok:          boolean;
  entitiesCreatedOrUpdated: number;
  durationMs:  number;
  error?:      string;
}

const State = Annotation.Root({
  input:    Annotation<BaseQueryInput>({ default: () => ({} as any), reducer: (_, v) => v }),

  profile:  Annotation<any>({ default: () => null, reducer: (_, v) => v }),
  cert:     Annotation<any>({ default: () => null, reducer: (_, v) => v }),
  connectedIntegrations: Annotation<string[]>({ default: () => [], reducer: (_, v) => v }),
  inventory: Annotation<Record<string, boolean>>({ default: () => ({}), reducer: (_, v) => v }),

  cal:      Annotation<any>({ default: () => null, reducer: (_, v) => v }),
  beckham:  Annotation<any>({ default: () => null, reducer: (_, v) => v }),
  aeat:     Annotation<any>({ default: () => null, reducer: (_, v) => v }),
  holdedTxns:   Annotation<any[]>({ default: () => [], reducer: (_, v) => v }),
  holdedContacts: Annotation<any[]>({ default: () => [], reducer: (_, v) => v }),

  projectors:  Annotation<ProjectorRun[]>({ default: () => [], reducer: (cur, next) => [...cur, ...next] }),
  countsBefore: Annotation<Record<string, number>>({ default: () => ({}), reducer: (_, v) => v }),
  countsAfter:  Annotation<Record<string, number>>({ default: () => ({}), reducer: (_, v) => v }),

  cards:    Annotation<QueryChartSpec[]>({ default: () => [], reducer: (_, v) => v }),
  result:   Annotation<QueryResult | null>({ default: () => null, reducer: (_, v) => v }),
});
type S = typeof State.State;
type U = Partial<S>;

// ---------------------------------------------------------------------------
// Trace helper
// ---------------------------------------------------------------------------

async function runProjector<T>(
  name: string,
  fn: () => Promise<{ count: number; result?: T }>,
): Promise<ProjectorRun> {
  const t0 = Date.now();
  try {
    const { count } = await fn();
    return { name, ok: true, entitiesCreatedOrUpdated: count, durationMs: Date.now() - t0 };
  } catch (err: any) {
    return {
      name, ok: false, entitiesCreatedOrUpdated: 0, durationMs: Date.now() - t0,
      error: String(err?.message ?? err).slice(0, 200),
    };
  }
}

// ---------------------------------------------------------------------------
// Node 1 — init FalkorDB indexes for every entity label
// ---------------------------------------------------------------------------

async function init_indexes(s: S): Promise<U> {
  await initOntologyIndexes(s.input.tenantId);
  const countsBefore = await entityCountsByLabel(s.input.tenantId);
  return { countsBefore };
}

// ---------------------------------------------------------------------------
// Node 2 — load profile + cert + integration inventory
// ---------------------------------------------------------------------------

async function load_inventory(s: S): Promise<U> {
  const [profile, person] = await Promise.all([
    getProfile(s.input.tenantId).catch(() => null),
    (async () => {
      const col = await personsCol();
      return col.findOne(
        { tenantId: s.input.tenantId },
        { projection: { _id: 0, certIdentity: 1, connectedIntegrations: 1 } },
      );
    })().catch(() => null),
  ]);
  const connectedIntegrations = (person?.connectedIntegrations as string[] | undefined) ?? [];
  const inventory: Record<string, boolean> = {
    cert:    !!person?.certIdentity,
    profile: !!profile,
    holded:  connectedIntegrations.includes('holded'),
    aeat:    !!person?.certIdentity,    // cert presence is the prerequisite for AEAT download
  };
  return { profile, cert: person?.certIdentity ?? null, connectedIntegrations, inventory };
}

// ---------------------------------------------------------------------------
// Node 3 — pull upstream graphs in parallel so projectors run against fresh data
// ---------------------------------------------------------------------------

async function pull_upstream_graphs(s: S): Promise<U> {
  const tenantId = s.input.tenantId;
  const year = new Date().getFullYear();
  const cert = s.cert ?? undefined;
  const connectedIntegrations = s.connectedIntegrations;

  const [aeat, beckham, cal, txns, contacts] = await Promise.all([
    s.inventory.aeat
      ? runAeatDownload({ tenantId } as any).catch(() => null)
      : Promise.resolve(null),
    runBeckhamEligibility({ tenantId, taxYear: year, cert, connectedIntegrations } as any).catch(() => null),
    runCalendario({ tenantId, year, cert, connectedIntegrations } as any).catch(() => null),
    s.inventory.holded
      ? (async () => {
          const yearStart = new Date(Date.UTC(year - 1, 0, 1)).toISOString();
          const raw = await callToolForTenant(tenantId, HOLDED_MCP_SERVER_NAME, 'query_transactions', { since: yearStart, limit: 500 });
          return extractFromMcpResult(raw);
        })().catch(() => [])
      : Promise.resolve([] as any[]),
    s.inventory.holded
      ? (async () => {
          const raw = await callToolForTenant(tenantId, HOLDED_MCP_SERVER_NAME, 'list_contacts', { limit: 200 });
          return extractFromMcpResult(raw);
        })().catch(() => [])
      : Promise.resolve([] as any[]),
  ]);
  return { aeat, beckham, cal, holdedTxns: txns, holdedContacts: contacts };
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
// Projector 1 — cert identity → :Person + :Cert + :Nationality + :TaxResidency
// ---------------------------------------------------------------------------

async function project_cert_identity(s: S): Promise<U> {
  const p = await runProjector('cert_identity', async () => {
    if (!s.cert) return { count: 0 };
    const tenantId = s.input.tenantId;
    const sourceId = await recordSource({
      tenantId, kind: 'cert',
      payload: { serial: s.cert.certSerial, issuerCN: s.cert.issuerCN },
      certUsed: s.cert.certSerial,
    });

    let count = 0;
    const nif = s.profile?.identity?.nif as string | undefined;
    const fullName = s.profile?.identity?.fullName as string | undefined;
    const primaryEmail = s.profile?.identity?.primaryEmail as string | undefined;

    await upsertPerson(tenantId, { nif, fullName, primaryEmail }, sourceId);
    count += 1;

    if (s.cert.certSerial && s.cert.issuerCN && s.cert.notBefore && s.cert.notAfter) {
      await upsertCert(
        tenantId,
        String(s.cert.certSerial),
        String(s.cert.issuerCN),
        new Date(s.cert.notBefore).toISOString(),
        new Date(s.cert.notAfter).toISOString(),
        sourceId,
      );
      count += 1;
    }

    // FNMT cert + Spanish NIE → Spanish tax residency since the cert's notBefore date.
    // We mark residency as Spanish on the basis that the user holds a Spanish cert and
    // a Spanish-issued NIE. (Authoritative residency comes from AEAT census; this is a
    // user-confirmed-by-action signal.)
    if (s.cert.notBefore) {
      const fromDate = new Date(s.cert.notBefore).toISOString().slice(0, 10);
      await upsertTaxResidency(tenantId, 'ES', fromDate, undefined, sourceId);
      count += 1;
    }

    // NIE Z-prefix → foreign nationality marker. We don't know the actual country,
    // so we only record "ES is NOT the primary nationality". The user can confirm later.
    if (nif && /^Z\d/.test(nif)) {
      await upsertNationality(tenantId, '__unknown_foreign', false, sourceId);
      count += 1;
    } else if (nif && /^[0-9]/.test(nif)) {
      await upsertNationality(tenantId, 'ES', true, sourceId);
      count += 1;
    }

    return { count };
  });
  return { projectors: [p] };
}

// ---------------------------------------------------------------------------
// Projector 2 — user-confirmed regime
// ---------------------------------------------------------------------------

async function project_user_confirmations(s: S): Promise<U> {
  const p = await runProjector('user_confirmations', async () => {
    const tenantId = s.input.tenantId;
    const fiscal = s.profile?.fiscal as any;
    if (!fiscal?.regime || fiscal.regime === 'unknown') return { count: 0 };
    const sourceId = await recordSource({
      tenantId, kind: 'user-confirmation',
      payload: { regime: fiscal.regime, confirmedAt: fiscal.regimeConfirmedAt },
    });
    const fromDate = fiscal.regimeConfirmedAt
      ? new Date(fiscal.regimeConfirmedAt).toISOString().slice(0, 10)
      : new Date().toISOString().slice(0, 10);
    await upsertTaxRegime(tenantId, fiscal.regime, fromDate, 'user', undefined, sourceId);
    return { count: 1 };
  });
  return { projectors: [p] };
}

// ---------------------------------------------------------------------------
// Projector 3 — AEAT census → :TaxRegime + :IaeActivity + :Address
// ---------------------------------------------------------------------------

async function project_aeat_census(s: S): Promise<U> {
  const p = await runProjector('aeat_census', async () => {
    const tenantId = s.input.tenantId;
    const aeat = s.aeat;
    if (!aeat?.attempts) return { count: 0 };

    const censoAttempt = aeat.attempts.find?.((a: any) => a.endpointId === 'censo');
    if (!censoAttempt?.data) return { count: 0 };

    const sourceId = await recordSource({
      tenantId, kind: 'aeat-census',
      payload: censoAttempt.data,
      certUsed: s.cert?.certSerial,
    });

    let count = 0;
    const censo = censoAttempt.data;
    if (censo.regime) {
      const fromDate = censo.altaDate ? String(censo.altaDate).slice(0, 10) : new Date().toISOString().slice(0, 10);
      await upsertTaxRegime(tenantId, normalizeRegime(censo.regime), fromDate, 'aeat', undefined, sourceId);
      count += 1;
    }
    if (Array.isArray(censo.iaeEpigrafes)) {
      const alta = censo.altaDate ? String(censo.altaDate).slice(0, 10) : new Date().toISOString().slice(0, 10);
      for (const epi of censo.iaeEpigrafes) {
        await upsertIaeActivity(tenantId, String(epi), alta, undefined, undefined, sourceId);
        count += 1;
      }
    }
    if (censo.fiscalAddress) {
      const a = String(censo.fiscalAddress);
      // Naive parse — refine later. For now, push the raw string as street + 'ES'.
      await upsertAddress(tenantId, a, '', 'ES', 'residential', undefined, undefined, sourceId);
      count += 1;
    }
    return { count };
  });
  return { projectors: [p] };
}

function normalizeRegime(s: string): any {
  const v = s.toLowerCase();
  if (v.includes('beckham') || v.includes('art. 93') || v.includes('art 93')) return 'beckham';
  if (v.includes('estimación directa') || v.includes('autónomo') || v.includes('autonomo')) return 'autonomo-irpf-general';
  if (v.includes('módulos') || v.includes('modulos')) return 'autonomo-modulos';
  if (v.includes('sociedad') || v.includes('IS')) return 'sociedad';
  if (v.includes('irnr') || v.includes('no residente')) return 'irnr';
  return 'standard-irpf';
}

// ---------------------------------------------------------------------------
// Projector 4 — Holded contacts → :Counterparty (returns id-map for downstream)
// ---------------------------------------------------------------------------

async function project_holded_counterparties(s: S): Promise<U> {
  const p = await runProjector('holded_counterparties', async () => {
    if (!s.holdedContacts?.length) return { count: 0 };
    const tenantId = s.input.tenantId;
    const sourceId = await recordSource({
      tenantId, kind: 'holded-mcp',
      payload: { contactCount: s.holdedContacts.length, kind: 'contacts' },
    });
    let count = 0;
    for (const c of s.holdedContacts) {
      const name = String(c?.name ?? c?.tradeName ?? '(unknown)');
      const nif = c?.code ? String(c.code) : (c?.nif ? String(c.nif) : undefined);
      const country = c?.billAddress?.countryCode ? String(c.billAddress.countryCode).toUpperCase() : undefined;
      const kind = c?.type === 'supplier' ? 'supplier' : 'client';
      await upsertCounterparty(tenantId, kind, name, nif, country, undefined, sourceId);
      count += 1;
    }
    return { count };
  });
  return { projectors: [p] };
}

// ---------------------------------------------------------------------------
// Projector 5 — Holded invoices → :IncomeLine
// ---------------------------------------------------------------------------

async function project_holded_income(s: S): Promise<U> {
  const p = await runProjector('holded_income', async () => {
    const tenantId = s.input.tenantId;
    if (!s.holdedTxns?.length) return { count: 0 };
    const invoices = s.holdedTxns.filter((t: any) => t?.type === 'invoice' || !t?.type);
    if (invoices.length === 0) return { count: 0 };
    const sourceId = await recordSource({
      tenantId, kind: 'holded-mcp',
      payload: { txnCount: invoices.length, kind: 'invoices' },
    });
    let count = 0;
    for (const t of invoices) {
      const id = String(t?.transactionId ?? '');
      if (!id) continue;
      const partyId = t?.partyId ? String(t.partyId).replace(/^holded:/, '') : null;
      const counterpartyId = partyId ? `${tenantId}:cp:${partyId}` : undefined;
      const baseEur = Number(t?.baseAmount ?? t?.amount ?? 0);
      const currency = String(t?.currency ?? 'EUR').toUpperCase();
      const ivaRate = pickIvaRate(t);
      await upsertIncomeLine({
        tenantId,
        sourceLineId: id,
        date: String(t?.date ?? '').slice(0, 10),
        amount: Number(t?.amount ?? baseEur),
        currency,
        baseEur,
        category: currency !== 'EUR' ? 'autonomo_es' : 'autonomo_es',
        ivaRate,
        ivaEur: Number(t?.taxAmount ?? 0),
        retentionEur: Number(t?.retentionAmount ?? 0),
        description: t?.description ? String(t.description).slice(0, 200) : undefined,
        counterpartyId,
      }, sourceId);
      count += 1;
    }
    return { count };
  });
  return { projectors: [p] };
}

function pickIvaRate(t: any): 0 | 4 | 10 | 21 {
  const r = Number(t?.taxRate ?? t?.ivaRate ?? 21);
  return (r === 0 || r === 4 || r === 10 || r === 21) ? r as 0|4|10|21 : 21;
}

// ---------------------------------------------------------------------------
// Projector 6 — Holded bills → :ExpenseLine
// ---------------------------------------------------------------------------

async function project_holded_expenses(s: S): Promise<U> {
  const p = await runProjector('holded_expenses', async () => {
    const tenantId = s.input.tenantId;
    if (!s.holdedTxns?.length) return { count: 0 };
    const bills = s.holdedTxns.filter((t: any) => t?.type === 'bill');
    if (bills.length === 0) return { count: 0 };
    const sourceId = await recordSource({
      tenantId, kind: 'holded-mcp',
      payload: { txnCount: bills.length, kind: 'bills' },
    });
    let count = 0;
    for (const t of bills) {
      const id = String(t?.transactionId ?? '');
      if (!id) continue;
      const partyId = t?.partyId ? String(t.partyId).replace(/^holded:/, '') : null;
      const counterpartyId = partyId ? `${tenantId}:cp:${partyId}` : undefined;
      const baseEur = Number(t?.baseAmount ?? t?.amount ?? 0);
      const currency = String(t?.currency ?? 'EUR').toUpperCase();
      const ivaRate = pickIvaRate(t);
      await upsertExpenseLine({
        tenantId,
        sourceLineId: id,
        date: String(t?.date ?? '').slice(0, 10),
        amount: Number(t?.amount ?? baseEur),
        currency,
        baseEur,
        category: 'operating',
        ivaRate,
        ivaEur: Number(t?.taxAmount ?? 0),
        irpfDeductible: true,
        ivaDeductible: true,
        description: t?.description ? String(t.description).slice(0, 200) : undefined,
        counterpartyId,
      }, sourceId);
      count += 1;
    }
    return { count };
  });
  return { projectors: [p] };
}

// ---------------------------------------------------------------------------
// Projector 7 — Calendario items → :Obligation
// ---------------------------------------------------------------------------

async function project_calendar_obligations(s: S): Promise<U> {
  const p = await runProjector('calendar_obligations', async () => {
    const tenantId = s.input.tenantId;
    if (!s.cal?.items?.length) return { count: 0 };
    const sourceId = await recordSource({
      tenantId, kind: 'inferred',
      payload: { source: 'calendario_graph', itemCount: s.cal.items.length },
    });
    let count = 0;
    const now = new Date();
    for (const it of s.cal.items) {
      if (!it.nextDue) continue;
      const due = new Date(it.nextDue);
      const days = Math.floor((due.getTime() - now.getTime()) / (1000 * 3600 * 24));
      const severity: 'soft' | 'warn' | 'bad' = days <= 14 ? 'bad' : days <= 30 ? 'warn' : 'soft';
      const period = inferPeriodForItem(it, due);
      await upsertObligation({
        tenantId,
        kind: 'tax_filing',
        code: String(it.code),
        period,
        dueDate: String(it.nextDue),
        severity,
        status: 'pending',
        inclusionGrade: (it.inclusionGrade === 'candidate' ? 'candidate' : 'confirmed'),
        appliesBecauseKinds: Array.isArray(it.appliesBecause) ? it.appliesBecause : [],
      }, sourceId);
      count += 1;
    }
    return { count };
  });
  return { projectors: [p] };
}

function inferPeriodForItem(it: any, due: Date): string {
  // Trimestral items map to YYYYQN (the quarter whose due-date is `due`).
  if (it.recurrenceLabel === 'Trimestral') {
    const m = due.getUTCMonth() + 1;
    // Q4 (Jan due) → previous-year Q4
    let year = due.getUTCFullYear();
    let quarter = 0;
    if (m === 1) { year = year - 1; quarter = 4; }
    else if (m === 4)  quarter = 1;
    else if (m === 7)  quarter = 2;
    else if (m === 10) quarter = 3;
    if (quarter > 0) return `${year}Q${quarter}`;
  }
  // Annual / annual-range → YYYY (the year the form covers, usually previous to due)
  return String(due.getUTCFullYear() - 1);
}

// ---------------------------------------------------------------------------
// Projector 8 — Beckham eligibility signals → :EligibilitySignal
// ---------------------------------------------------------------------------

async function project_eligibility_signals(s: S): Promise<U> {
  const p = await runProjector('eligibility_signals', async () => {
    const tenantId = s.input.tenantId;
    if (!s.beckham?.signals?.length) return { count: 0 };
    const sourceId = await recordSource({
      tenantId, kind: 'inferred',
      payload: { source: 'beckham_eligibility_graph', signalCount: s.beckham.signals.length },
    });
    let count = 0;
    for (const sig of s.beckham.signals) {
      await upsertEligibilitySignal(
        tenantId,
        'beckham',
        String(sig.code),
        String(sig.status),
        String(sig.confidence),
        String(sig.finding ?? ''),
        sourceId,
      );
      count += 1;
    }
    return { count };
  });
  return { projectors: [p] };
}

// ---------------------------------------------------------------------------
// Projector 9 — AEAT filings → :Filing
// ---------------------------------------------------------------------------

async function project_aeat_filings(s: S): Promise<U> {
  const p = await runProjector('aeat_filings', async () => {
    const tenantId = s.input.tenantId;
    if (!s.aeat?.attempts) return { count: 0 };
    const filings = s.aeat.attempts.find?.((a: any) => a.endpointId === 'filings_history')?.data?.filings;
    if (!Array.isArray(filings) || filings.length === 0) return { count: 0 };
    const sourceId = await recordSource({
      tenantId, kind: 'aeat-download',
      payload: { filingCount: filings.length },
      certUsed: s.cert?.certSerial,
    });
    let count = 0;
    for (const f of filings) {
      const modeloCode = String(f.modelo ?? '');
      const period = String(f.year ?? '');
      if (!modeloCode || !period) continue;
      await upsertFiling({
        tenantId,
        modeloCode,
        period,
        presentedAt: f.presentedAt ?? `${period}-12-31`,
        csvAcuse: String(f.csv ?? ''),
        amountEur: typeof f.amount === 'number' ? f.amount : undefined,
      }, sourceId);
      count += 1;
    }
    return { count };
  });
  return { projectors: [p] };
}

// ---------------------------------------------------------------------------
// Projector 10 — AEAT notifications → :Notification
// ---------------------------------------------------------------------------

async function project_aeat_notifications(s: S): Promise<U> {
  const p = await runProjector('aeat_notifications', async () => {
    const tenantId = s.input.tenantId;
    if (!s.aeat?.attempts) return { count: 0 };
    const notifs = s.aeat.attempts.find?.((a: any) => a.endpointId === 'notifications')?.data?.notifications;
    if (!Array.isArray(notifs) || notifs.length === 0) return { count: 0 };
    const sourceId = await recordSource({
      tenantId, kind: 'aeat-download',
      payload: { notifCount: notifs.length },
      certUsed: s.cert?.certSerial,
    });
    let count = 0;
    for (const n of notifs) {
      const externalId = String(n.id ?? n.expediente ?? n.subject ?? '');
      if (!externalId) continue;
      await upsertNotification(
        tenantId,
        'aeat',
        externalId,
        String(n.date ?? new Date().toISOString()),
        String(n.subject ?? '(no subject)'),
        n.read ? 'read' : 'unread',
        n.deadline ?? undefined,
        n.bodySnippet ?? undefined,
        sourceId,
      );
      count += 1;
    }
    return { count };
  });
  return { projectors: [p] };
}

// ---------------------------------------------------------------------------
// Projector 11 — Fiscal periods (current + ±2y) → :FiscalYear, :FiscalQuarter
// ---------------------------------------------------------------------------

async function project_fiscal_periods(s: S): Promise<U> {
  const p = await runProjector('fiscal_periods', async () => {
    const tenantId = s.input.tenantId;
    const sourceId = await recordSource({
      tenantId, kind: 'inferred',
      payload: { source: 'calendar', anchorYear: new Date().getFullYear() },
    });
    let count = 0;
    const thisYear = new Date().getFullYear();
    for (const y of [thisYear - 2, thisYear - 1, thisYear, thisYear + 1]) {
      await upsertFiscalYear(tenantId, y, sourceId);
      count += 1;
      for (const q of [1, 2, 3, 4] as const) {
        await upsertFiscalQuarter(tenantId, y, q, sourceId);
        count += 1;
      }
    }
    return { count };
  });
  return { projectors: [p] };
}

// ---------------------------------------------------------------------------
// Projector — Gov-system logins (parallel fan-out across 5 portals).
// Each login graph is fail-soft and emits its own :Source provenance event.
// ---------------------------------------------------------------------------

async function project_gov_logins(s: S): Promise<U> {
  const p = await runProjector('gov_logins', async () => {
    if (!s.inventory.cert) return { count: 0 };
    const tenantId = s.input.tenantId;
    const results = await Promise.all([
      runDehuLogin({ tenantId }).catch((err) => ({ system: 'dehu', authenticated: false, error: String(err?.message ?? err).slice(0, 120) } as any)),
      runSegSocialLogin({ tenantId }).catch((err) => ({ system: 'seg-social', authenticated: false, error: String(err?.message ?? err).slice(0, 120) } as any)),
      runDgtLogin({ tenantId }).catch((err) => ({ system: 'dgt', authenticated: false, error: String(err?.message ?? err).slice(0, 120) } as any)),
      runExtranjeriaLogin({ tenantId }).catch((err) => ({ system: 'extranjeria', authenticated: false, error: String(err?.message ?? err).slice(0, 120) } as any)),
      runAjuntamentLogin({ tenantId }).catch((err) => ({ system: 'ajuntament', authenticated: false, error: String(err?.message ?? err).slice(0, 120) } as any)),
    ]);
    // Count = number of authenticated systems. Each system's login graph
    // already persisted its own :Source + identity entities.
    const okCount = results.filter((r: any) => r?.authenticated).length;
    return { count: okCount };
  });
  return { projectors: [p] };
}

// ---------------------------------------------------------------------------
// Node 4 — Spain Tax KB linking pass. For each Obligation / TaxRegime /
//          IaeActivity in the user's graph, search the corpus for the
//          canonical rule, create a :KbRuleRef, edge via DEFINED_BY.
// ---------------------------------------------------------------------------

async function link_tax_kb_rules(s: S): Promise<U> {
  const p = await runProjector('tax_kb_links', async () => {
    const tenantId = s.input.tenantId;
    let count = 0;
    const sourceId = await recordSource({
      tenantId, kind: 'tax-kb',
      payload: { corpus: 'spain_tax_corpus' },
    });

    // For each Calendario obligation code, ask local Qwen vLLM to translate
    // the user-facing label into corpus-shaped Spanish phrases, then re-rank
    // the hits semantically to pick the canonical rule. Fail-soft per code.
    if (s.cal?.items?.length) {
      const seen = new Set<string>();
      for (const it of s.cal.items) {
        const code = String(it.code);
        if (seen.has(code)) continue;
        seen.add(code);
        try {
          const hint = `Modelo ${code}${it.title ? ' — ' + String(it.title).replace(/^Modelo \d+\s*[—-]?\s*/, '') : ''}`;
          const resolved = await resolveKbRule({ hint, kind: 'modelo', limit: 5 });
          if (!resolved) continue;
          const label = resolved.hit.labels?.[0] ?? 'Modelo';
          const kbRefId = await upsertKbRuleRef({
            tenantId, corpus: 'spain_tax_corpus', kbId: resolved.kbId,
            label, title: resolved.title, snippet: resolved.snippet,
          }, sourceId);
          const oblIdConfirmed = `${tenantId}:obl:tax_filing:${code}:${inferPeriodForItem(it, new Date(it.nextDue ?? new Date()))}`;
          await linkDefinedBy(tenantId, 'Obligation', oblIdConfirmed, kbRefId);
          count += 1;
        } catch { /* fail-soft */ }
      }
    }

    // Link the active TaxRegime to its rule.
    const fiscal = s.profile?.fiscal as any;
    if (fiscal?.regime && fiscal.regime !== 'unknown') {
      try {
        const hint =
          fiscal.regime === 'beckham' ? 'régimen especial trabajadores desplazados'
          : fiscal.regime === 'autonomo-irpf-general' ? 'estimación directa autónomo IRPF'
          : fiscal.regime === 'sociedad' ? 'Impuesto sobre Sociedades'
          : fiscal.regime === 'irnr' ? 'Impuesto sobre la Renta de no Residentes'
          : 'IRPF general';
        const resolved = await resolveKbRule({ hint, kind: 'regime', limit: 5 });
        if (resolved) {
          const label = resolved.hit.labels?.[0] ?? 'Regime';
          const kbRefId = await upsertKbRuleRef({
            tenantId, corpus: 'spain_tax_corpus', kbId: resolved.kbId,
            label, title: resolved.title, snippet: resolved.snippet,
          }, sourceId);
          await linkDefinedByRegime(tenantId, fiscal.regime, kbRefId);
          count += 1;
        }
      } catch { /* skip */ }
    }
    return { count };
  });
  return { projectors: [p] };
}

async function linkDefinedByRegime(tenantId: string, regimeKind: string, kbRefId: string): Promise<void> {
  const { graphWrite } = await import('../../../core/db/graph.js');
  await graphWrite(
    tenantId,
    `MATCH (r:TaxRegime { kind: $kind }), (ref:KbRuleRef { id: $kbRefId })
     WHERE r.active = true
     MERGE (r)-[:DEFINED_BY]->(ref)`,
    { kind: regimeKind, kbRefId },
  );
}

// ---------------------------------------------------------------------------
// Node 5 — diagnostics + render
// ---------------------------------------------------------------------------

async function compute_diagnostics_and_render(s: S): Promise<U> {
  const countsAfter = await entityCountsByLabel(s.input.tenantId);

  const cards: QueryChartSpec[] = [];
  const totalNow = Object.values(countsAfter).reduce((a, b) => a + b, 0);
  const totalBefore = Object.values(s.countsBefore).reduce((a, b) => a + b, 0);

  cards.push({
    type: 'kpi',
    title: 'Entities in your tax graph',
    subtitle: `${totalNow - totalBefore >= 0 ? '+' : ''}${totalNow - totalBefore} this run`,
    value: totalNow,
    unit: ' nodes',
  });

  cards.push({
    type: 'table',
    title: 'Projector run summary',
    subtitle: `${s.projectors.filter((p) => p.ok).length} ok · ${s.projectors.filter((p) => !p.ok).length} failed`,
    columns: ['Projector', 'OK', 'Entities', 'Latency', 'Error'],
    rows: s.projectors.map((p) => [
      p.name,
      p.ok ? '✓' : '✗',
      String(p.entitiesCreatedOrUpdated),
      `${p.durationMs}ms`,
      p.error ?? '',
    ]),
  });

  cards.push({
    type: 'table',
    title: 'Entity counts after build',
    subtitle: 'Per-label populations in this tenant\'s graph.',
    columns: ['Entity', 'Count', 'Δ'],
    rows: Object.entries(countsAfter)
      .filter(([, n]) => n > 0)
      .sort((a, b) => b[1] - a[1])
      .map(([k, n]) => [k, String(n), String(n - (s.countsBefore[k] ?? 0))]),
  });

  const diagnostics: QueryDiagnostics = {
    primitivesRun: s.projectors.map((p) => ({
      name: p.name, ok: p.ok, durationMs: p.durationMs, error: p.error,
    })),
    notes: [
      `entities_total:${totalNow}`,
      `entities_delta:${totalNow - totalBefore}`,
      ...s.projectors.filter((p) => !p.ok).map((p) => `projector_failed:${p.name}`),
    ],
  };

  const result: QueryResult = {
    query: 'build_personal_tax_graph',
    tenantId: s.input.tenantId,
    summary: `Built/refreshed your tax graph: ${totalNow} entities (${totalNow - totalBefore >= 0 ? '+' : ''}${totalNow - totalBefore} vs prior run) across ${s.projectors.filter((p) => p.ok).length} projectors.`,
    chartManifest: cards,
    diagnostics,
  };
  return { countsAfter, cards, result };
}

// ---------------------------------------------------------------------------
// Graph wiring
// ---------------------------------------------------------------------------

export function buildOntologyBuildGraph() {
  const g = new StateGraph(State)
    .addNode('init_indexes',                init_indexes)
    .addNode('load_inventory',              load_inventory)
    .addNode('pull_upstream_graphs',        pull_upstream_graphs)
    .addNode('project_cert_identity',       project_cert_identity)
    .addNode('project_user_confirmations',  project_user_confirmations)
    .addNode('project_aeat_census',         project_aeat_census)
    .addNode('project_holded_counterparties', project_holded_counterparties)
    .addNode('project_holded_income',       project_holded_income)
    .addNode('project_holded_expenses',     project_holded_expenses)
    .addNode('project_calendar_obligations',project_calendar_obligations)
    .addNode('project_eligibility_signals', project_eligibility_signals)
    .addNode('project_aeat_filings',        project_aeat_filings)
    .addNode('project_aeat_notifications',  project_aeat_notifications)
    .addNode('project_fiscal_periods',      project_fiscal_periods)
    .addNode('project_gov_logins',          project_gov_logins)
    .addNode('link_tax_kb_rules',           link_tax_kb_rules)
    .addNode('compute_diagnostics_and_render', compute_diagnostics_and_render);

  // Sequential so each projector sees the prior projector's nodes (e.g.
  // income lines need counterparties already in place to link cleanly).
  g.addEdge(START,                            'init_indexes');
  g.addEdge('init_indexes',                   'load_inventory');
  g.addEdge('load_inventory',                 'pull_upstream_graphs');
  g.addEdge('pull_upstream_graphs',           'project_cert_identity');
  g.addEdge('project_cert_identity',          'project_user_confirmations');
  g.addEdge('project_user_confirmations',     'project_aeat_census');
  g.addEdge('project_aeat_census',            'project_holded_counterparties');
  g.addEdge('project_holded_counterparties',  'project_holded_income');
  g.addEdge('project_holded_income',          'project_holded_expenses');
  g.addEdge('project_holded_expenses',        'project_calendar_obligations');
  g.addEdge('project_calendar_obligations',   'project_eligibility_signals');
  g.addEdge('project_eligibility_signals',    'project_aeat_filings');
  g.addEdge('project_aeat_filings',           'project_aeat_notifications');
  g.addEdge('project_aeat_notifications',     'project_fiscal_periods');
  g.addEdge('project_fiscal_periods',         'project_gov_logins');
  g.addEdge('project_gov_logins',             'link_tax_kb_rules');
  g.addEdge('link_tax_kb_rules',              'compute_diagnostics_and_render');
  g.addEdge('compute_diagnostics_and_render', END);

  return g.compile();
}

export async function buildPersonalTaxGraph(tenantId: TenantId): Promise<QueryResult> {
  const graph = buildOntologyBuildGraph();
  const final = await graph.invoke({ input: { tenantId } });
  if (!final.result) throw new Error('Ontology build produced no result');
  return final.result;
}
