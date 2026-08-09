/**
 * Sede ontology — read helpers + Cypher query allow-list.
 *
 * Reads from the per-tenant FalkorDB graph against the canonical ontology.
 * Direct graphQuery is also available but these helpers cover the patterns
 * the agent + dashboard tools actually need.
 */

import { graphQuery } from '../db/graph.js';
import { LABELS, EDGES } from './types.js';

// ---------------------------------------------------------------------------
// Basic entity reads
// ---------------------------------------------------------------------------

export async function getPerson(tenantId: string): Promise<Record<string, any> | null> {
  const rows = await graphQuery<any>(
    tenantId,
    `MATCH (p:${LABELS.Person} { id: $id }) RETURN p LIMIT 1`,
    { id: tenantId },
  );
  return rows?.[0]?.p?.properties ?? rows?.[0]?.p ?? null;
}

export async function getActiveRegime(tenantId: string): Promise<Record<string, any> | null> {
  const rows = await graphQuery<any>(
    tenantId,
    `MATCH (p:${LABELS.Person} { id: $id })-[:${EDGES.HAS_REGIME}]->(r:${LABELS.TaxRegime})
     WHERE r.active = true
     RETURN r ORDER BY r.fromDate DESC LIMIT 1`,
    { id: tenantId },
  );
  return rows?.[0]?.r?.properties ?? rows?.[0]?.r ?? null;
}

export async function getUpcomingObligations(
  tenantId: string,
  withinDays: number = 90,
): Promise<Array<Record<string, any>>> {
  const horizon = new Date();
  horizon.setDate(horizon.getDate() + withinDays);
  const horizonStr = horizon.toISOString().slice(0, 10);
  const today = new Date().toISOString().slice(0, 10);
  const rows = await graphQuery<any>(
    tenantId,
    `MATCH (p:${LABELS.Person} { id: $id })-[:${EDGES.HAS_OBLIGATION}]->(o:${LABELS.Obligation})
     WHERE o.status = 'pending' AND o.dueDate >= $today AND o.dueDate <= $horizon
     RETURN o ORDER BY o.dueDate ASC`,
    { id: tenantId, today, horizon: horizonStr },
  );
  return rows.map((r) => r.o?.properties ?? r.o);
}

/**
 * Every notification we hold for this tenant, newest first, with the legal
 * clock attached.
 *
 * The clock is the point of the list. A notification sitting in DEHú is
 * treated as served 10 CALENDAR days after it was made available whether or
 * not anyone opened it, and the appeal and payment deadlines run from that
 * date. So each row carries `daysLeft` and `servedAt` rather than making the
 * reader do date arithmetic in their head.
 *
 * `deadline` is preferred when the portal supplied one (DEHú publishes its own
 * "Caducidad"); otherwise it is derived as date + 10 days. Which one was used
 * is reported in `clockSource`, because a derived date is a weaker claim than
 * one the portal stated and the UI should not present them identically.
 */
export interface NotificationRow {
  id:          string;
  source:      string;
  date:        string;            // YYYY-MM-DD, made available
  subject:     string;
  status:      string;
  emisor?:     string;
  servedAt:    string;            // YYYY-MM-DD the 10-day clock runs out
  clockSource: 'portal' | 'derived';
  daysLeft:    number;            // negative once already deemed served
  expired:     boolean;
}

const NOTIFICATION_CLOCK_DAYS = 10;

/**
 * The ten-day clock for one notification, as a pure function.
 *
 * Split out from the graph read on purpose: this is the only part that can be
 * wrong in a way that costs someone an appeal, and it is the only part that can
 * be tested without inventing notifications in a real tenant's graph.
 */
export function notificationClock(
  date: string | null | undefined,
  portalDeadline: string | null | undefined,
  now: Date,
): { servedAt: string; clockSource: 'portal' | 'derived'; daysLeft: number } {
  const day = (s: string) => s.slice(0, 10);
  let servedAt = portalDeadline ? day(String(portalDeadline)) : '';
  let clockSource: 'portal' | 'derived' = 'portal';

  if (!servedAt && date) {
    const d0 = new Date(day(String(date)) + 'T00:00:00Z');
    d0.setUTCDate(d0.getUTCDate() + NOTIFICATION_CLOCK_DAYS);
    servedAt = d0.toISOString().slice(0, 10);
    clockSource = 'derived';
  }
  if (!servedAt) return { servedAt: '', clockSource: 'derived', daysLeft: 0 };

  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return {
    servedAt,
    clockSource,
    daysLeft: Math.round((Date.parse(servedAt + 'T00:00:00Z') - today) / 86_400_000),
  };
}

export async function listNotifications(
  tenantId: string,
  now: Date = new Date(),
): Promise<NotificationRow[]> {
  const rows = await graphQuery<any>(
    tenantId,
    `MATCH (p:${LABELS.Person} { id: $id })-[:${EDGES.RECEIVED_NOTIFICATION}]->(n:${LABELS.Notification})
     RETURN n ORDER BY n.date DESC LIMIT 200`,
    { id: tenantId },
  );

  return rows
    .map((r) => r.n?.properties ?? r.n)
    .filter(Boolean)
    .map((n: any): NotificationRow => {
      const date = String(n.date ?? '').slice(0, 10);
      const clock = notificationClock(date, n.deadline ?? null, now);
      return {
        id:      String(n.id ?? ''),
        source:  String(n.source ?? 'dehu'),
        date,
        subject: String(n.subject ?? '(sin concepto)'),
        status:  String(n.status ?? 'unread'),
        emisor:  n.emisor ? String(n.emisor) : undefined,
        servedAt:    clock.servedAt,
        clockSource: clock.clockSource,
        daysLeft:    clock.daysLeft,
        expired:     String(n.status) === 'expired' || clock.daysLeft < 0,
      };
    })
    .sort((a, b) => a.servedAt.localeCompare(b.servedAt));   // most urgent clock first
}

export async function getEntityCount(tenantId: string, label: string): Promise<number> {
  try {
    const rows = await graphQuery<any>(
      tenantId,
      `MATCH (n:${label}) RETURN count(n) AS c`,
    );
    return Number(rows?.[0]?.c ?? rows?.[0]?.[0] ?? 0);
  } catch { return 0; }
}

// ---------------------------------------------------------------------------
// query_personal_tax_graph — Cypher allow-list (called by the Sede agent)
//
// We expose Cypher to the LLM behind a curated query catalog rather than
// letting it write arbitrary queries. Every named query is a pre-vetted
// pattern; the LLM picks one by slug and passes parameters.
// ---------------------------------------------------------------------------

export interface CatalogQuery {
  slug:        string;
  description: string;
  params:      Record<string, 'string' | 'number'>;
  cypher:      string;
}

export const QUERY_CATALOG: CatalogQuery[] = [
  {
    slug: 'data_affecting_iva_quarter',
    description: 'Every IncomeLine + ExpenseLine that feeds a given Modelo 303 quarter, plus their counterparties.',
    params: { year: 'number', quarter: 'number' },
    cypher: `
      MATCH (p:${LABELS.Person})-[:${EDGES.ACTIVE_IN}]->(fy:${LABELS.FiscalYear} { year: $year })
            -[:${EDGES.HAS_QUARTER}]->(fq:${LABELS.FiscalQuarter} { quarter: $quarter })
      OPTIONAL MATCH (line)-[:${EDGES.IN_PERIOD}]->(fq)
      WHERE line:${LABELS.IncomeLine} OR line:${LABELS.ExpenseLine}
      OPTIONAL MATCH (line)-[r:${EDGES.RECEIVED_FROM}|${EDGES.PAID_TO}]->(cp:${LABELS.Counterparty})
      RETURN line, type(r) AS rel, cp ORDER BY line.date ASC LIMIT 500
    `,
  },
  {
    slug: 'upcoming_obligations',
    description: 'All pending obligations with a due-date in the next N days, across every system.',
    params: { withinDays: 'number' },
    cypher: `
      MATCH (p:${LABELS.Person})-[:${EDGES.HAS_OBLIGATION}]->(o:${LABELS.Obligation})
      WHERE o.status = 'pending'
      RETURN o ORDER BY o.dueDate ASC LIMIT 50
    `,
  },
  {
    slug: 'foreign_assets_modelo_720',
    description: 'Foreign assets summed by category — Modelo 720 threshold check.',
    params: {},
    cypher: `
      MATCH (p:${LABELS.Person})-[:${EDGES.HOLDS_FOREIGN_ASSET}]->(fa:${LABELS.ForeignAsset})
      RETURN fa.kind AS category, sum(fa.valueEur) AS totalEur, collect(fa) AS assets
    `,
  },
  {
    slug: 'residency_days_in_country',
    description: 'Travel-log days in a country across a year (183-day test support).',
    params: { country: 'string', year: 'number' },
    cypher: `
      MATCH (p:${LABELS.Person})-[:${EDGES.TRAVELED}]->(t:${LABELS.TravelLog} { country: $country })
      WHERE t.enteredAt STARTS WITH toString($year)
      RETURN t ORDER BY t.enteredAt ASC
    `,
  },
  {
    slug: 'eligibility_summary',
    description: 'All eligibility signals + status, grouped by regime.',
    params: {},
    cypher: `
      MATCH (p:${LABELS.Person})-[:${EDGES.SOURCED_FROM}]->(e:${LABELS.EligibilitySignal})
      RETURN e.regime AS regime, collect({ code: e.signalCode, status: e.status, confidence: e.confidence, finding: e.finding }) AS signals
    `,
  },
];

export function findCatalogQuery(slug: string): CatalogQuery | null {
  return QUERY_CATALOG.find((q) => q.slug === slug) ?? null;
}

export async function runCatalogQuery(
  tenantId: string,
  slug: string,
  params: Record<string, any>,
): Promise<{ slug: string; description: string; rows: any[] } | { error: string }> {
  const q = findCatalogQuery(slug);
  if (!q) return { error: `Unknown query slug: ${slug}. Available: ${QUERY_CATALOG.map((c) => c.slug).join(', ')}` };
  for (const [k, t] of Object.entries(q.params)) {
    if (!(k in params)) return { error: `Missing required param ${k} (expected ${t}) for query ${slug}` };
  }
  const rows = await graphQuery<any>(tenantId, q.cypher, params);
  return { slug: q.slug, description: q.description, rows };
}
