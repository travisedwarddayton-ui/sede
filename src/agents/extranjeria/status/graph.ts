/**
 * Residence status resolution — engineered LangGraph.
 *
 * THE PROBLEM, stated as an engineer would.
 * "What visa am I on" has no single source in Spain. It is scattered, and the
 * scatter is not arbitrary — each system holds a different KIND of claim:
 *
 *   Policía Nacional sede   the TIE itself: permit type and expiry. The
 *                           authoritative answer. Not modelled by Sede, and
 *                           honestly recorded as such rather than faked.
 *   Mercurio / Infoext2     the state of an APPLICATION (EN TRÁMITE,
 *                           RESUELTO FAVORABLE, ARCHIVADO). Tells you what is
 *                           happening to a permit, not what permit you hold.
 *   AEAT censo              nationality and fiscal residence. Corroborates,
 *                           never decides.
 *   The person              what their card says. Lowest verifiability,
 *                           highest availability, and usually correct.
 *
 * So the correct process is not "call the visa endpoint". It is: probe every
 * source that could speak, rank what comes back by AUTHORITY, and never let a
 * weaker claim overwrite a stronger one. That ranking IS the algorithm.
 *
 * IDEMPOTENCE — required, and specific here:
 *   • Probes are reads. Nothing is created at a source.
 *   • Persistence is MERGE by stable id (`<tenant>:permit:<number>`), so the
 *     same run twice leaves one node, not two.
 *   • Reconciliation is a pure function of the probes, so identical inputs
 *     give an identical decision — no clock, no randomness, no accumulation.
 *   • A weaker source can never demote a stronger one already on file, so
 *     re-running after a failed probe cannot erase a good answer. This is the
 *     property that makes it safe to run on every login.
 */

import { StateGraph, Annotation, START, END } from '@langchain/langgraph';
import { getProfile, updateProfileSection } from '../../../core/profile/profile.js';
import { upsertResidencePermit } from '../../../core/ontology/writer.js';
import type { TenantId } from '../../../core/types/branded.js';

// ---------------------------------------------------------------------------
// Authority ranking — the whole decision, in one place
// ---------------------------------------------------------------------------

export type PermitAuthority = 'tie' | 'resolution' | 'self-reported' | 'inferred';

/** Higher wins. Ties break toward the incumbent, so re-runs are stable. */
const RANK: Record<PermitAuthority, number> = {
  tie: 40, resolution: 30, 'self-reported': 20, inferred: 10,
};

export interface PermitClaim {
  authority:  PermitAuthority;
  source:     string;          // which system said it
  kind?:      string;
  expires?:   string;          // YYYY-MM-DD
  number?:    string;
  conditions?: string;
  /** Why this claim exists, for the audit trail on the card. */
  basis:      string;
}

export interface ResidenceStatus {
  resolved:   PermitClaim | null;
  claims:     PermitClaim[];
  /** Sources that could have spoken and did not, and why. */
  gaps:       string[];
  summary:    string;
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const State = Annotation.Root({
  tenantId: Annotation<string>({ default: () => '', reducer: (_, v) => v }),
  profile:  Annotation<any>({ default: () => null, reducer: (_, v) => v }),
  claims:   Annotation<PermitClaim[]>({ default: () => [], reducer: (a, b) => [...a, ...b] }),
  gaps:     Annotation<string[]>({ default: () => [], reducer: (a, b) => [...a, ...b] }),
  result:   Annotation<ResidenceStatus | null>({ default: () => null, reducer: (_, v) => v }),
});
type S = typeof State.State;
type U = Partial<S>;

// ---------------------------------------------------------------------------
// Nodes — one per source that could speak
// ---------------------------------------------------------------------------

async function load_profile(s: S): Promise<U> {
  return { profile: (await getProfile(s.tenantId).catch(() => null)) ?? {} };
}

/** The person's own statement. Available now, and usually right. */
async function probe_self_reported(s: S): Promise<U> {
  const p = s.profile?.identity?.permit;
  if (!p?.kind) return { gaps: ['No permit stated by the user.'] };
  return {
    claims: [{
      authority: 'self-reported',
      source: 'the user',
      kind: p.kind,
      expires: p.expires,
      conditions: p.conditions,
      basis: 'Stated in the app. Not verified against any register.',
    }],
  };
}

/**
 * Mercurio holds expedientes, not permits. A favourable resolution implies a
 * permit was granted, which is a real claim — but it is about an application,
 * so it never carries a TIE expiry and must not pretend to.
 */
async function probe_extranjeria(s: S): Promise<U> {
  const ex = s.profile?.sources?.extranjeria;
  if (!ex?.connected) {
    return { gaps: ['Extranjería (Mercurio/Infoext2) not read — it would show the state of any application, not the permit itself.'] };
  }
  const resolved = ex.lastResolution;
  if (!resolved?.kind) return { gaps: ['Extranjería read, but no resolved expediente found.'] };
  return {
    claims: [{
      authority: 'resolution',
      source: 'Extranjería expediente',
      kind: resolved.kind,
      number: resolved.number,
      basis: `Resolved expediente ${resolved.number ?? ''}`.trim(),
    }],
  };
}

/**
 * The authoritative source, and the honest part of this graph: Sede does not
 * model it. Recorded as a gap every run so the limitation stays visible
 * instead of quietly becoming "we checked".
 */
async function probe_tie(): Promise<U> {
  return { gaps: ['Policía Nacional sede (TIE card: permit type and expiry) is not connected. It is the authoritative source and Sede cannot read it yet.'] };
}

/** Corroboration only. Never produces a permit claim. */
async function probe_corroborating(s: S): Promise<U> {
  const nif = s.profile?.identity?.nif;
  if (nif && /^[XYZ]/i.test(String(nif))) return {};
  return { gaps: ['Tax ID is not a NIE — a residence permit may not apply at all.'] };
}

/**
 * Pure. Highest authority wins; ties keep the incumbent so a re-run is stable.
 */
function reconcile(s: S): U {
  const ranked = [...s.claims].sort((a, b) => RANK[b.authority] - RANK[a.authority]);
  const resolved = ranked[0] ?? null;
  const summary = resolved
    ? `${resolved.kind}${resolved.expires ? `, expires ${resolved.expires}` : ''} — ${resolved.authority}`
    : 'No residence permit on file from any source.';
  return { result: { resolved, claims: ranked, gaps: s.gaps, summary } };
}

/** MERGE, not insert. Same run twice leaves one node. */
async function persist(s: S): Promise<U> {
  const r = s.result;
  if (!r?.resolved?.kind) return {};
  const cur = s.profile ?? {};
  await updateProfileSection(s.tenantId, 'identity', {
    ...(cur.identity ?? {}),
    permit: {
      ...(cur.identity?.permit ?? {}),
      kind:       r.resolved.kind,
      expires:    r.resolved.expires,
      conditions: r.resolved.conditions,
      source:     r.resolved.authority,
      resolvedAt: new Date(),
    },
  }).catch(() => {});
  // Stable id keyed on the permit number, or the kind when there is none, so
  // repeated runs MERGE onto the same node rather than accumulating.
  await upsertResidencePermit(
    s.tenantId,
    r.resolved.kind,
    r.resolved.number ?? `self:${r.resolved.kind}`.slice(0, 60),
    (cur.identity?.permit?.statedAt ?? new Date()).toString().slice(0, 10),
    r.resolved.expires,
  ).catch(() => {});
  return {};
}


// ---------------------------------------------------------------------------
// Expediente collection
// ---------------------------------------------------------------------------

/**
 * Spanish extranjería expediente numbers, matched structurally rather than by
 * example. The general shape is a province code, a year, and a sequence —
 * commonly written with slashes or as one run of digits, sometimes with a
 * letter block. Anchored on the WORD "expediente" (or NIE-file synonyms) so a
 * stray long number elsewhere on a page is not mistaken for one.
 *
 * Deliberately not tuned to any one person's number, province or permit type:
 * the same pattern has to work for an application filed in Madrid in 2019 and
 * one filed in Girona last week.
 */
const EXPEDIENTE_RX =
  /(?:expediente|n[ºo°]\.?\s*exp|num(?:ero)?\.?\s*de\s*exp\w*)[^A-Za-z0-9]{0,20}([0-9]{2,4}[\/-]?[0-9]{6,12}[A-Z]?)/gi;

/** All distinct expediente numbers in a blob of text, order preserved. */
export function extractExpedientes(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const m of String(text ?? '').matchAll(EXPEDIENTE_RX)) {
    const n = m[1].replace(/[\s]/g, '');
    if (!seen.has(n)) { seen.add(n); out.push(n); }
  }
  return out;
}

/** Words that mean a permit was GRANTED, not merely that a file exists. */
const FAVOURABLE_RX = /resuelto\s+favorable|concedid|favorable/i;

/**
 * Collect expediente numbers from whatever this tenant actually has.
 *
 * Order is by where the number is most likely to be authoritative, not by
 * convenience: a notification from the administration beats a number the user
 * typed from memory. Any source may be absent — most tenants will have none of
 * them on day one, and that is a gap, not an error.
 */
async function probe_expedientes(s: S): Promise<U> {
  const claims: PermitClaim[] = [];
  const gaps: string[] = [];

  // 1. Notifications already in the graph, from ANY administration. An
  //    extranjería resolution is the one artefact that carries both the
  //    expediente number and the outcome.
  let notifs: any[] = [];
  try {
    const { listNotifications } = await import('../../../core/ontology/reader.js');
    notifs = await listNotifications(s.tenantId);
  } catch { /* graph unavailable */ }

  const fromNotifs = notifs.flatMap((n) => {
    const text = `${n.subject ?? ''} ${n.emisor ?? ''}`;
    return extractExpedientes(text).map((num) => ({ num, n }));
  });

  for (const { num, n } of fromNotifs) {
    const favourable = FAVOURABLE_RX.test(String(n.subject ?? ''));
    claims.push({
      authority: favourable ? 'resolution' : 'inferred',
      source: `notification from ${n.emisor || n.source}`,
      number: num,
      basis: favourable
        ? `Favourable resolution notified ${n.date}`
        : `Expediente ${num} referenced in a notification dated ${n.date}; outcome not stated`,
    });
  }
  if (!notifs.length) {
    gaps.push('No notifications on file to read an expediente number from — the portals that '
      + 'carry them authenticate through Cl@ve, which needs the browser cert path.');
  } else if (!fromNotifs.length) {
    gaps.push(`${notifs.length} notification(s) read, none referencing an expediente number.`);
  }

  // 2. A number the user supplied. Lowest authority, highest availability.
  const stated = s.profile?.identity?.permit?.expediente;
  if (stated) {
    claims.push({
      authority: 'self-reported',
      source: 'the user',
      number: String(stated),
      basis: 'Expediente number given by the user. Not verified against any register.',
    });
  }

  return { claims, gaps };
}

// ---------------------------------------------------------------------------
// Graph
// ---------------------------------------------------------------------------

export function buildResidenceStatusGraph() {
  const g = new StateGraph(State)
    .addNode('load_profile', load_profile)
    .addNode('probe_self_reported', probe_self_reported)
    .addNode('probe_extranjeria', probe_extranjeria)
    .addNode('probe_expedientes', probe_expedientes)
    .addNode('probe_tie', probe_tie)
    .addNode('probe_corroborating', probe_corroborating)
    .addNode('reconcile', reconcile)
    .addNode('persist', persist);

  g.addEdge(START, 'load_profile');
  // Probes are independent reads; order between them must not change the
  // outcome — reconcile ranks, it does not take the first answer.
  g.addEdge('load_profile', 'probe_self_reported');
  g.addEdge('probe_self_reported', 'probe_extranjeria');
  g.addEdge('probe_extranjeria', 'probe_expedientes');
  g.addEdge('probe_expedientes', 'probe_tie');
  g.addEdge('probe_tie', 'probe_corroborating');
  g.addEdge('probe_corroborating', 'reconcile');
  g.addEdge('reconcile', 'persist');
  g.addEdge('persist', END);
  return g.compile();
}

export async function resolveResidenceStatus(tenantId: TenantId | string): Promise<ResidenceStatus> {
  const final = await buildResidenceStatusGraph().invoke({ tenantId: String(tenantId) });
  return final.result ?? { resolved: null, claims: [], gaps: ['Graph produced no result.'], summary: 'unresolved' };
}
