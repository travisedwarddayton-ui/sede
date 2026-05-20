/**
 * Sede query: find_next_deadlines — engineered LangGraph.
 *
 * Unified deadline feed across every government system Sede touches.
 *
 *   load_calendario        ← AEAT calendar (Modelo 100/303/130/…)
 *   load_dehu              ← DEHú notifications with deadlines (driver pending)
 *   load_seg_social        ← TGSS cotization windows (driver pending)
 *   merge_and_rank         ← chronological merge; confirmed first, candidates separate
 *   build_cards            ← unified deadline table + urgency KPIs
 *
 * Fail-soft per source — DEHú/Seg-Social drivers aren't built yet so they
 * return a "driver pending" stub. Calendario carries the load for v1.
 */

import { StateGraph, Annotation, START, END } from '@langchain/langgraph';

import { personsCol } from '../../../../core/db/mongo.js';
import { runCalendario } from '../../../aeat/calendario/graph.js';
import type { TenantId } from '../../../../core/types/branded.js';
import type { BaseQueryInput, QueryChartSpec, QueryResult, QueryDiagnostics } from '../types.js';

interface DeadlineEntry {
  source:        'aeat' | 'dehu' | 'seg_social' | 'dgt' | 'ajuntament';
  code:          string;
  title:         string;
  nextDue:       string;
  daysUntilNext: number;
  recurrenceLabel: string;
  appliesBecause: string[];
  inclusionGrade: 'confirmed' | 'candidate';
}

interface PrimitiveRun { name: string; ok: boolean; durationMs: number; error?: string }

const State = Annotation.Root({
  input:      Annotation<BaseQueryInput & { year?: number }>({ default: () => ({} as any), reducer: (_, v) => v }),
  cert:       Annotation<any>({ default: () => null, reducer: (_, v) => v }),
  connectedIntegrations: Annotation<string[]>({ default: () => [], reducer: (_, v) => v }),

  cal:        Annotation<any>({ default: () => null, reducer: (_, v) => v }),
  primitives: Annotation<PrimitiveRun[]>({ default: () => [], reducer: (_, v) => v }),

  confirmed:  Annotation<DeadlineEntry[]>({ default: () => [], reducer: (_, v) => v }),
  candidates: Annotation<DeadlineEntry[]>({ default: () => [], reducer: (_, v) => v }),

  cards:      Annotation<QueryChartSpec[]>({ default: () => [], reducer: (_, v) => v }),
  result:     Annotation<QueryResult | null>({ default: () => null, reducer: (_, v) => v }),
});
type S = typeof State.State;
type U = Partial<S>;

async function load_cert(s: S): Promise<U> {
  const col = await personsCol();
  const person = await col.findOne(
    { tenantId: s.input.tenantId },
    { projection: { _id: 0, certIdentity: 1, connectedIntegrations: 1 } },
  );
  return {
    cert: person?.certIdentity ?? null,
    connectedIntegrations: (person?.connectedIntegrations as string[] | undefined) ?? [],
  };
}

async function load_calendario(s: S): Promise<U> {
  const year = s.input.year ?? new Date().getFullYear();
  const t0 = Date.now();
  const primitives = [...s.primitives];
  try {
    const cal = await runCalendario({
      tenantId: s.input.tenantId,
      year,
      cert: s.cert ?? undefined,
      connectedIntegrations: s.connectedIntegrations,
    });
    primitives.push({ name: 'calendario', ok: true, durationMs: Date.now() - t0 });
    return { cal, primitives };
  } catch (err: any) {
    primitives.push({ name: 'calendario', ok: false, durationMs: Date.now() - t0, error: String(err?.message ?? err).slice(0, 200) });
    return { cal: null, primitives };
  }
}

async function load_dehu(s: S): Promise<U> {
  // DEHú driver not yet implemented — record the gap honestly.
  const primitives = [...s.primitives, { name: 'dehu', ok: false, durationMs: 0, error: 'driver_not_implemented' }];
  return { primitives };
}

async function load_seg_social(s: S): Promise<U> {
  const primitives = [...s.primitives, { name: 'seg_social', ok: false, durationMs: 0, error: 'driver_not_implemented' }];
  return { primitives };
}

function merge_and_rank(s: S): U {
  const confirmed: DeadlineEntry[] = [];
  const candidates: DeadlineEntry[] = [];

  for (const it of (s.cal?.items ?? [])) {
    if (!it.nextDue || typeof it.daysUntilNext !== 'number') continue;
    const entry: DeadlineEntry = {
      source: 'aeat',
      code: String(it.code),
      title: String(it.title),
      nextDue: String(it.nextDue),
      daysUntilNext: it.daysUntilNext,
      recurrenceLabel: String(it.recurrenceLabel),
      appliesBecause: Array.isArray(it.appliesBecause) ? it.appliesBecause : [],
      inclusionGrade: it.inclusionGrade === 'candidate' ? 'candidate' : 'confirmed',
    };
    if (entry.inclusionGrade === 'confirmed') confirmed.push(entry);
    else candidates.push(entry);
  }

  confirmed.sort((a, b) => a.daysUntilNext - b.daysUntilNext);
  candidates.sort((a, b) => a.daysUntilNext - b.daysUntilNext);
  return { confirmed, candidates };
}

function build_cards(s: S): U {
  const cards: QueryChartSpec[] = [];
  const next = s.confirmed[0];
  const urgent = s.confirmed.filter((d) => d.daysUntilNext <= 30);

  cards.push({
    type: 'status_kpi',
    title: 'Next deadline',
    subtitle: next ? next.title : 'No upcoming confirmed deadlines',
    status: next ? `${next.nextDue} · ${next.daysUntilNext} day(s) away` : 'Nothing on your calendar',
    severity: !next ? 'idle' : next.daysUntilNext <= 14 ? 'bad' : next.daysUntilNext <= 30 ? 'warn' : 'ok',
  });

  cards.push({
    type: 'kpi',
    title: 'Filings due in next 30 days',
    subtitle: 'Confirmed only (excludes candidate suggestions).',
    value: urgent.length,
    unit: ' filings',
  });

  cards.push({
    type: 'table',
    title: 'Upcoming deadlines',
    subtitle: `${s.confirmed.length} confirmed across your connected systems.`,
    columns: ['Form', 'Source', 'Due', 'Days', 'Cadence', 'Why it applies'],
    rows: s.confirmed.slice(0, 20).map((d) => [
      `Modelo ${d.code}`,
      d.source.toUpperCase(),
      d.nextDue,
      String(d.daysUntilNext),
      d.recurrenceLabel,
      d.appliesBecause.join(', ') || '—',
    ]),
  });

  if (s.candidates.length > 0) {
    cards.push({
      type: 'table',
      title: 'Candidate suggestions — confirm regime to lock these',
      subtitle: 'Not filings you owe — eligibility-only hints surfaced for your awareness.',
      columns: ['Form', 'Source', 'Cadence', 'Why suggested'],
      rows: s.candidates.slice(0, 10).map((d) => [
        `Modelo ${d.code}`,
        d.source.toUpperCase(),
        d.recurrenceLabel,
        d.appliesBecause.join(', ') || 'eligibility heuristic',
      ]),
    });
  }

  return { cards };
}

function render_result(s: S): U {
  const next = s.confirmed[0];
  const notes: string[] = [];
  for (const p of s.primitives) {
    if (!p.ok && p.error === 'driver_not_implemented') notes.push(`driver_pending:${p.name}`);
  }
  if (next && next.daysUntilNext <= 14) notes.push(`urgent_deadline:${next.code}:${next.daysUntilNext}d`);

  const diagnostics: QueryDiagnostics = {
    primitivesRun: s.primitives,
    notes,
  };

  const summary =
    `${s.confirmed.length} confirmed deadline(s)` +
    (s.candidates.length > 0 ? `, ${s.candidates.length} candidate suggestion(s)` : '') +
    (next ? `. Next: ${next.code} on ${next.nextDue} (${next.daysUntilNext}d).` : '. No upcoming filings.');

  const result: QueryResult = {
    query: 'find_next_deadlines',
    tenantId: s.input.tenantId,
    summary,
    chartManifest: s.cards,
    diagnostics,
  };
  return { result };
}

export function buildDeadlinesGraph() {
  const g = new StateGraph(State)
    .addNode('load_cert',         load_cert)
    .addNode('load_calendario',   load_calendario)
    .addNode('load_dehu',         load_dehu)
    .addNode('load_seg_social',   load_seg_social)
    .addNode('merge_and_rank',    merge_and_rank)
    .addNode('build_cards',       build_cards)
    .addNode('render_result',     render_result);

  g.addEdge(START,              'load_cert');
  g.addEdge('load_cert',        'load_calendario');
  g.addEdge('load_calendario',  'load_dehu');
  g.addEdge('load_dehu',        'load_seg_social');
  g.addEdge('load_seg_social',  'merge_and_rank');
  g.addEdge('merge_and_rank',   'build_cards');
  g.addEdge('build_cards',      'render_result');
  g.addEdge('render_result',    END);
  return g.compile();
}

export async function findNextDeadlines(tenantId: TenantId, year?: number): Promise<QueryResult> {
  const graph = buildDeadlinesGraph();
  const final = await graph.invoke({ input: { tenantId, year } });
  if (!final.result) throw new Error('find_next_deadlines produced no result');
  return final.result;
}
