/**
 * Sede query: get_tax_status — engineered LangGraph.
 *
 * Unified snapshot across all the data sources Sede touches. Replaces the
 * old per-system "AEAT · Tributaria dashboard" — now query-shaped, not
 * system-shaped.
 *
 *   load_profile               ← consolidated user_profile doc
 *   pull_authoritative_data    ← AEAT download + Beckham advisor + Calendario
 *                                  (parallel, fail-soft per source)
 *   resolve_regime             ← authority hierarchy (AEAT > user-confirmed
 *                                  > heuristic candidate > unknown)
 *   build_cards                ← 10-card status manifest
 *   compute_diagnostics        ← what worked, what didn't (for the agent's
 *                                  closing sentence)
 *
 * Beckham guardrails (Travis 2026-05-18):
 *   • Regime is NEVER assumed from heuristics. The card surfaces
 *     "Unconfirmed — please confirm" when neither AEAT nor user has set
 *     fiscal.regime.
 *   • Beckham-only modelos (151/149) only appear as candidate suggestions
 *     until the regime is confirmed.
 */

import { StateGraph, Annotation, START, END } from '@langchain/langgraph';

import { getProfile } from '../../../../core/profile/profile.js';
import { personsCol } from '../../../../core/db/mongo.js';
import { runAeatDownload } from '../../../aeat/download/graph.js';
import { runBeckhamEligibility } from '../../../aeat/beckham-eligibility/graph.js';
import { runCalendario } from '../../../aeat/calendario/graph.js';
import type { TenantId } from '../../../../core/types/branded.js';
import type { BaseQueryInput, QueryChartSpec, QueryResult, QueryDiagnostics } from '../types.js';

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

interface PrimitiveRun {
  name: string;
  ok: boolean;
  durationMs: number;
  error?: string;
}

const State = Annotation.Root({
  input:    Annotation<BaseQueryInput>({ default: () => ({} as any), reducer: (_, v) => v }),

  profile:  Annotation<any>({ default: () => null, reducer: (_, v) => v }),
  cert:     Annotation<any>({ default: () => null, reducer: (_, v) => v }),
  connectedIntegrations: Annotation<string[]>({ default: () => [], reducer: (_, v) => v }),

  aeat:     Annotation<any>({ default: () => null, reducer: (_, v) => v }),
  beckham:  Annotation<any>({ default: () => null, reducer: (_, v) => v }),
  cal:      Annotation<any>({ default: () => null, reducer: (_, v) => v }),
  primitives: Annotation<PrimitiveRun[]>({ default: () => [], reducer: (_, v) => v }),

  cards:    Annotation<QueryChartSpec[]>({ default: () => [], reducer: (_, v) => v }),
  diagnostics: Annotation<QueryDiagnostics>({ default: () => ({ primitivesRun: [] }), reducer: (_, v) => v }),

  result:   Annotation<QueryResult | null>({ default: () => null, reducer: (_, v) => v }),
});
type S = typeof State.State;
type U = Partial<S>;

// ---------------------------------------------------------------------------
// Node 1 — load consolidated profile + cert identity
// ---------------------------------------------------------------------------

async function load_profile(s: S): Promise<U> {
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

  return {
    profile,
    cert: person?.certIdentity ?? null,
    connectedIntegrations: (person?.connectedIntegrations as string[] | undefined) ?? [],
  };
}

// ---------------------------------------------------------------------------
// Node 2 — fan-out pulls (AEAT download + Beckham + Calendario), fail-soft
// ---------------------------------------------------------------------------

async function pull_authoritative_data(s: S): Promise<U> {
  const year = new Date().getFullYear();
  const tenantId = s.input.tenantId;
  const cert = s.cert ?? undefined;
  const connectedIntegrations = s.connectedIntegrations;

  const primitives: PrimitiveRun[] = [];

  const trackPromise = async <T>(name: string, p: Promise<T>): Promise<T | null> => {
    const t0 = Date.now();
    try {
      const r = await p;
      primitives.push({ name, ok: true, durationMs: Date.now() - t0 });
      return r;
    } catch (err: any) {
      primitives.push({ name, ok: false, durationMs: Date.now() - t0, error: String(err?.message ?? err).slice(0, 200) });
      return null;
    }
  };

  const [aeat, beckham, cal] = await Promise.all([
    trackPromise('aeat_download', runAeatDownload({ tenantId } as any)),
    trackPromise('beckham_advisor', runBeckhamEligibility({ tenantId, taxYear: year, cert, connectedIntegrations } as any)),
    trackPromise('calendario',      runCalendario({ tenantId, year, cert, connectedIntegrations } as any)),
  ]);

  return { aeat, beckham, cal, primitives };
}

// ---------------------------------------------------------------------------
// Node 3 — build the 10-card manifest (cards-only, no diagnostics yet)
// ---------------------------------------------------------------------------

function build_cards(s: S): U {
  const cards: QueryChartSpec[] = [];
  const aeat = s.aeat;
  const beckham = s.beckham;
  const cal = s.cal;
  const profile = s.profile;

  // ─── HERO ROW ───────────────────────────────────────────────────────────
  // 1) Tax regime — strict authority hierarchy
  const liveRegime          = aeat?.attempts?.find?.((a: any) => a.endpointId === 'censo')?.data?.regime;
  const userConfirmedRegime = profile?.fiscal?.regime;
  const regimeConfirmedAt   = profile?.fiscal?.regimeConfirmedAt;
  const candidateKinds: string[] = (profile?.fiscal?.candidateFilerKinds ?? []) as string[];
  const beckhamCandidate    = candidateKinds.includes('beckham');

  const labelFor = (r: string): string =>
    r === 'beckham'                 ? 'Beckham (Art. 93 LIRPF)'
    : r === 'standard-irpf'         ? 'Standard IRPF (employee)'
    : r === 'autonomo-irpf-general' ? 'Autónomo — IRPF general'
    : r === 'sociedad'              ? 'Sociedad (Impuesto sobre Sociedades)'
    : r === 'irnr'                  ? 'IRNR (non-resident)'
    : r;

  let regimeLabel: string, regimeSubtitle: string;
  let regimeSeverity: 'ok' | 'warn' | 'idle' = 'idle';
  if (liveRegime) {
    regimeLabel = String(liveRegime);
    regimeSubtitle = 'Confirmed by AEAT datos censales';
    regimeSeverity = 'ok';
  } else if (userConfirmedRegime && userConfirmedRegime !== 'unknown') {
    regimeLabel = labelFor(userConfirmedRegime);
    const dateStr = regimeConfirmedAt ? ` — confirmed ${new Date(regimeConfirmedAt).toISOString().slice(0, 10)}` : '';
    regimeSubtitle = `User-confirmed${dateStr}`;
    regimeSeverity = 'ok';
  } else if (beckhamCandidate) {
    regimeLabel = 'Unconfirmed — please confirm';
    regimeSubtitle = 'Heuristics suggest you may be Beckham-eligible. Tell me your actual regime so I stop guessing.';
    regimeSeverity = 'warn';
  } else {
    regimeLabel = 'Unconfirmed — please confirm';
    regimeSubtitle = 'I need your regime: standard autónomo IRPF general, Beckham (Art. 93), employed standard IRPF, sociedad, or non-resident IRNR.';
    regimeSeverity = 'warn';
  }
  cards.push({ type: 'status_kpi', title: 'Tax regime', subtitle: regimeSubtitle, status: regimeLabel, severity: regimeSeverity });

  // 2) Next deadline — CONFIRMED items only
  const confirmedItems = (cal?.items ?? []).filter((it: any) => it.inclusionGrade !== 'candidate');
  const candidateItems = (cal?.items ?? []).filter((it: any) => it.inclusionGrade === 'candidate');
  const nextItem = confirmedItems.find((it: any) => it.nextDue);
  const daysUntil = nextItem?.daysUntilNext;
  const deadlineSeverity: 'ok' | 'warn' | 'bad' | 'idle' = nextItem
    ? (typeof daysUntil === 'number' && daysUntil <= 14 ? 'bad'
      : typeof daysUntil === 'number' && daysUntil <= 30 ? 'warn'
      : 'ok')
    : 'idle';
  cards.push({
    type: 'status_kpi',
    title: 'Next deadline',
    subtitle: nextItem ? nextItem.title : 'No upcoming filings before year-end',
    status: nextItem ? `${nextItem.nextDue} · ${daysUntil ?? '?'} days away` : 'Nothing on your AEAT calendar',
    severity: deadlineSeverity,
  });

  // 3) Beckham eligibility — distinct from regime
  const supportive = beckham?.signals?.filter((g: any) => g.status === 'eligible-strong' || g.status === 'eligible-likely').length ?? 0;
  const totalSig = beckham?.signals?.length ?? 0;
  cards.push({
    type: 'status_kpi',
    title: 'Beckham eligibility',
    subtitle: beckham?.verdict?.headline ?? 'Eligibility advisor not yet run',
    status: beckham ? `${supportive} / ${totalSig} signals supportive · ${beckham.verdict.confidence} confidence` : 'Not enough data yet',
    severity: !beckham ? 'idle'
      : beckham.verdict.overall === 'STRONG-CANDIDATE' || beckham.verdict.overall === 'LIKELY-CANDIDATE' ? 'ok'
      : beckham.verdict.overall === 'NOT-A-CANDIDATE' ? 'bad'
      : 'warn',
  });

  // ─── STATUS ROW ─────────────────────────────────────────────────────────
  // 4) Debt status
  const deudasAttempt = aeat?.attempts?.find?.((a: any) => a.endpointId === 'deudas');
  const cleanDebt = deudasAttempt?.data?.clean === true;
  const debtAmount = deudasAttempt?.data?.totalDebtEur;
  cards.push({
    type: 'status_kpi',
    title: 'Debt status',
    subtitle: cleanDebt ? 'No outstanding debts with AEAT.' : debtAmount ? `Outstanding: €${debtAmount}` : 'AEAT auth-chain blocked deep parse — not yet confirmed.',
    status: cleanDebt ? '✓ Clean — no debts' : debtAmount ? `€${debtAmount} outstanding` : 'Unconfirmed',
    severity: cleanDebt ? 'ok' : debtAmount ? 'bad' : 'idle',
  });

  // 5) AEAT notifications
  const notifAttempt = aeat?.attempts?.find?.((a: any) => a.endpointId === 'notifications');
  const notifCount   = (notifAttempt?.data?.count as number) ?? 0;
  cards.push({
    type: 'status_kpi',
    title: 'AEAT notifications',
    subtitle: notifCount > 0 ? 'Unread messages in your AEAT mailbox' : 'AEAT page rendered; parser refinement pending',
    status: notifCount > 0 ? `${notifCount} unread message(s)` : 'No messages parsed yet',
    severity: notifCount > 0 ? 'warn' : 'idle',
  });

  // 6) Open procedures
  const exAttempt = aeat?.attempts?.find?.((a: any) => a.endpointId === 'expedientes');
  const openProc  = (exAttempt?.data?.open as number) ?? 0;
  cards.push({
    type: 'status_kpi',
    title: 'Open procedures',
    subtitle: openProc > 0 ? 'AEAT expedientes currently open' : 'Nothing parsed yet from the procedures page',
    status: openProc > 0 ? `${openProc} open expediente(s)` : 'None',
    severity: openProc > 0 ? 'warn' : 'idle',
  });

  // 7) Foreign-source income share (real % from Holded)
  const eurRev = beckham?.holdedSignal?.eurRevenueEur ?? 0;
  const fxRev = beckham?.holdedSignal?.foreignCurrencyRevenue?.reduce((a: number, fx: any) => a + fx.total, 0) ?? 0;
  const totalRev = eurRev + fxRev;
  const fxPct = totalRev > 0 ? ((totalRev - eurRev) / totalRev) * 100 : 0;
  cards.push({
    type: 'kpi',
    title: 'Foreign-source income share',
    subtitle: totalRev > 0 ? `From Holded — €${eurRev.toLocaleString('en-US')} EUR + foreign FX` : 'No Holded revenue data',
    value: Math.round(fxPct),
    unit: '%',
  });

  // ─── DETAIL ──────────────────────────────────────────────────────────────
  // 8) Confirmed modelos
  cards.push({
    type: 'table',
    title: 'Modelos applicable to you',
    subtitle: `${confirmedItems.length} confirmed filing(s) on your calendar`,
    columns: ['Form', 'Cadence', 'Next due', 'Days', 'Why it applies'],
    rows: confirmedItems.slice(0, 12).map((it: any) => [
      `Modelo ${it.code}`,
      it.recurrenceLabel,
      it.nextDue ?? '—',
      it.daysUntilNext == null ? '—' : String(it.daysUntilNext),
      (it.appliesBecause ?? []).join(', ') || '—',
    ]),
  });

  // 8b) Candidate suggestions — only when present
  if (candidateItems.length > 0) {
    cards.push({
      type: 'table',
      title: 'Candidate suggestions — confirm your regime to lock these',
      subtitle: 'Eligibility shapes detected from data heuristics. NOT filings you owe — forms you might consider after confirming your regime.',
      columns: ['Form', 'Cadence', 'Why suggested'],
      rows: candidateItems.slice(0, 8).map((it: any) => [
        `Modelo ${it.code}`,
        it.recurrenceLabel,
        (it.appliesBecause ?? []).join(', ') || 'eligibility heuristic',
      ]),
    });
  }

  // 9) Beckham signals (transparency)
  if (beckham?.signals?.length) {
    cards.push({
      type: 'table',
      title: 'Beckham eligibility signals',
      subtitle: 'Each signal inferred from your real data — eligibility, not election.',
      columns: ['Signal', 'Status', 'Confidence', 'Action'],
      rows: beckham.signals.map((sig: any) => [
        sig.label,
        sig.status.toUpperCase(),
        sig.confidence,
        (sig.recommendedAction ?? '—').slice(0, 90),
      ]),
    });
  }

  // 10) AEAT filings on record
  const filingsAttempt = aeat?.attempts?.find?.((a: any) => a.endpointId === 'filings_history');
  const filings = Array.isArray(filingsAttempt?.data?.filings) ? filingsAttempt.data.filings : [];
  cards.push({
    type: 'table',
    title: 'AEAT filings on record',
    subtitle: filings.length > 0 ? `${filings.length} declaration(s) parsed from AEAT` : 'AEAT auth-chain blocked — filings list not yet parsed',
    columns: ['Year', 'Form'],
    rows: filings.length > 0 ? filings.slice(0, 30).map((f: any) => [String(f.year), `Modelo ${f.modelo}`]) : [['—', 'pending']],
  });

  return { cards };
}

// ---------------------------------------------------------------------------
// Node 4 — compute diagnostics + assemble result
// ---------------------------------------------------------------------------

function compute_diagnostics_and_render(s: S): U {
  const aeat = s.aeat;
  const aeatOk = aeat?.certAccepted === true;
  const filingsAttempt = aeat?.attempts?.find?.((a: any) => a.endpointId === 'filings_history');
  const filings = Array.isArray(filingsAttempt?.data?.filings) ? filingsAttempt.data.filings : [];
  const notifAttempt = aeat?.attempts?.find?.((a: any) => a.endpointId === 'notifications');
  const notifCount = (notifAttempt?.data?.count as number) ?? 0;
  const deudasAttempt = aeat?.attempts?.find?.((a: any) => a.endpointId === 'deudas');
  const aeatRich = filings.length > 0 || notifCount > 0 || !!deudasAttempt?.data?.totalDebtEur;

  const notes: string[] = [];
  const userConfirmedRegime = s.profile?.fiscal?.regime;
  if (!userConfirmedRegime || userConfirmedRegime === 'unknown') {
    notes.push('regime_unconfirmed');
  }
  if (aeatOk && !aeatRich) {
    notes.push('aeat_cert_ok_parsers_pending');
  }
  const cal = s.cal;
  const nextItem = (cal?.items ?? []).filter((it: any) => it.inclusionGrade !== 'candidate').find((it: any) => it.nextDue);
  if (nextItem && typeof nextItem.daysUntilNext === 'number' && nextItem.daysUntilNext <= 14) {
    notes.push(`urgent_deadline:${nextItem.code}:${nextItem.daysUntilNext}d`);
  }

  const diagnostics: QueryDiagnostics = {
    primitivesRun: s.primitives,
    aeatCertAccepted: aeatOk,
    aeatRichDataParsed: aeatRich,
    notes,
  };

  // Plain-English summary — agent adapts in its own voice
  const supportive = s.beckham?.signals?.filter((g: any) => g.status === 'eligible-strong' || g.status === 'eligible-likely').length ?? 0;
  const confirmedItems = (cal?.items ?? []).filter((it: any) => it.inclusionGrade !== 'candidate');
  const summary =
    `Tax status: ${userConfirmedRegime && userConfirmedRegime !== 'unknown' ? userConfirmedRegime : 'regime unconfirmed'}. ` +
    `${confirmedItems.length} confirmed modelo(s) on your calendar. ` +
    (nextItem ? `Next deadline: ${nextItem.code} on ${nextItem.nextDue} (${nextItem.daysUntilNext}d). ` : '') +
    (supportive > 0 ? `${supportive} Beckham-eligibility signal(s) supportive. ` : '');

  const result: QueryResult = {
    query: 'get_tax_status',
    tenantId: s.input.tenantId,
    summary,
    chartManifest: s.cards,
    diagnostics,
  };

  return { diagnostics, result };
}

// ---------------------------------------------------------------------------
// Graph
// ---------------------------------------------------------------------------

export function buildTaxStatusGraph() {
  const g = new StateGraph(State)
    .addNode('load_profile',              load_profile)
    .addNode('pull_authoritative_data',   pull_authoritative_data)
    .addNode('build_cards',               build_cards)
    .addNode('compute_diagnostics_and_render', compute_diagnostics_and_render);

  g.addEdge(START,                            'load_profile');
  g.addEdge('load_profile',                   'pull_authoritative_data');
  g.addEdge('pull_authoritative_data',        'build_cards');
  g.addEdge('build_cards',                    'compute_diagnostics_and_render');
  g.addEdge('compute_diagnostics_and_render', END);

  return g.compile();
}

export async function getTaxStatus(tenantId: TenantId): Promise<QueryResult> {
  const graph = buildTaxStatusGraph();
  const final = await graph.invoke({ input: { tenantId } });
  if (!final.result) throw new Error('get_tax_status produced no result');
  return final.result;
}
