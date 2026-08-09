/**
 * AEAT Calendario del Contribuyente — engineered LangGraph (grounded).
 *
 * REFACTORED 2026-05-18 (Travis): the prior version collapsed heuristic
 * inference and authoritative fact into a single `detected: true/false`,
 * which silently shifted users to regimes they hadn't elected (e.g.
 * auto-Beckham from Z-NIE + foreign-source income). The new pipeline
 * separates the two with an explicit grounding gate + authority hierarchy:
 *
 *   load_holded_data
 *     → load_authoritative_facts  (AEAT datos censales, when reachable)
 *     → load_user_confirmations   (profile.fiscal.regime + regimeConfirmedAt)
 *     → infer_candidate_signals   (Holded heuristics — produce CANDIDATES)
 *     → ground_filer_kinds        (authority hierarchy):
 *                                    1. authoritative source → CONFIRMED
 *                                    2. user confirmation    → CONFIRMED
 *                                    3. heuristic match      → CANDIDATE
 *                                    4. nothing              → UNKNOWN
 *     → filter_catalog            (uses CONFIRMED only for hard inclusion/exclusion)
 *     → enrich_with_kb
 *     → persist_to_graph + render
 *
 * Output: two separate streams on every CalendarioItem.appliesBecause now
 * encodes the evidence grade. Items can be:
 *   • applies-confirmed   — strong inclusion; uses confirmed filer kinds
 *   • applies-candidate   — soft suggestion; surfaces "consider filing X"
 *
 * Beckham-specific guardrails:
 *   • beckham filer-kind requires CONFIRMED evidence (AEAT regime or
 *     user-confirmed profile.fiscal.regime='beckham' or 149 acuse). Never
 *     inferred from heuristics like Z-NIE / foreign-source / advisor signals.
 *   • Without confirmation, 130/100 stay on the calendar, 149/151 surface
 *     ONLY as candidate suggestions ("eligible — consider electing").
 */

import { StateGraph, Annotation, START, END } from '@langchain/langgraph';
import { callToolForTenant } from '../../../core/agents/mcp.js';
import { graphQuery, graphWrite } from '../../../core/db/graph.js';
import { searchKb } from '../../../core/tax-kb/client.js';
import { updateProfileSection, getProfile } from '../../../core/profile/profile.js';
import type { TenantId } from '../../../core/types/branded.js';
import { CALENDAR_CATALOG, computeDueDates, type CatalogEntry, type FilerKind } from './catalog.js';

// ---------------------------------------------------------------------------
// Evidence grade — the authority of each filer-kind signal
// ---------------------------------------------------------------------------

export type EvidenceGrade =
  | 'authoritative'   // From an upstream system of record (AEAT datos censales, 149 acuse)
  | 'user-confirmed'  // User explicitly answered via confirm_tax_regime
  | 'heuristic'       // Inferred from Holded shape — CANDIDATE only, never confirmed
  | 'absence';        // Negative — explicit "this kind does NOT apply"

export type Status =
  | 'confirmed'       // Either authoritative or user-confirmed
  | 'candidate'       // Heuristic match — surface as suggestion, not as fact
  | 'absent'          // Confirmed-not-applicable
  | 'unknown';        // No signal either way

const HOLDED_MCP_SERVER_NAME = 'holded';

// ---------------------------------------------------------------------------
// Inputs / outputs
// ---------------------------------------------------------------------------

export interface CalendarioInput {
  tenantId: TenantId;
  /** Year of the calendar to render (default = current year). */
  year: number;
  /** Cert identity captured at login — drives NIE/DNI inference. */
  cert?: {
    nif?:       string;
    issuerCN?:  string;
    notBefore?: Date;
    notAfter?:  Date;
  };
  /** Which integrations are connected on this tenant. */
  connectedIntegrations?: string[];
}

export interface FilerKindInference {
  kind:        FilerKind;
  status:      Status;                 // confirmed | candidate | absent | unknown
  grade:       EvidenceGrade;          // what produced the status
  rationale:   string;
  evidence:    Array<{ source: string; ref: string; detail: string; grade: EvidenceGrade }>;
  /**
   * @deprecated use `status` / `grade` instead — kept for backward
   * compatibility with downstream consumers that still read `detected`.
   * `detected===true` ONLY when status==='confirmed'.
   */
  detected:    boolean;
  /** @deprecated kept for backward compatibility. */
  confidence:  'high' | 'medium' | 'low' | 'unknown';
}

export interface CalendarioItem {
  code:           string;
  title:          string;
  description:    string;
  requirements:   string[];
  recurrenceLabel:string;        // human-readable, e.g. "Trimestral", "Anual"
  /** Concrete due-date strings (YYYY-MM-DD) for the requested year. */
  dueDates:       string[];
  /** First future due date relative to today, or null if all past. */
  nextDue:        string | null;
  /** Days remaining until nextDue (negative if past). */
  daysUntilNext:  number | null;
  appliesBecause: FilerKind[];   // which filer kinds triggered inclusion
  /**
   * Whether the inclusion is grounded in confirmed evidence or is a soft
   * candidate suggestion ("eligible — consider electing").
   */
  inclusionGrade: 'confirmed' | 'candidate';
  penaltyNote:    string;
  kbCitations:    Array<{ label: string; properties: Record<string, unknown> }>;
}

export type ChartSpec =
  | { type: 'kpi';         title: string; subtitle?: string; unit?: string; value: number; delta?: number; delta_label?: string }
  | { type: 'pie';         title: string; subtitle?: string; unit?: string; slices: Array<{ name: string; value: number }> }
  | { type: 'bar';         title: string; subtitle?: string; unit?: string; labels: string[]; series: Array<{ name: string; values: number[]; color?: string }> }
  | { type: 'line';        title: string; subtitle?: string; unit?: string; labels: string[]; series: Array<{ name: string; values: number[]; color?: string }> }
  | { type: 'stacked_bar'; title: string; subtitle?: string; unit?: string; labels: string[]; series: Array<{ name: string; values: number[]; color?: string }> }
  | { type: 'table';       title: string; subtitle?: string; columns: string[]; rows: any[][] };

export interface CalendarioResult {
  year:        number;
  filerKinds:  FilerKindInference[];
  items:       CalendarioItem[];
  /** Compact payload for the front-end calendar view. */
  calendarPayload: Array<{ date: string; code: string; title: string; daysUntil: number }>;
  chartManifest: ChartSpec[];
  summary:     string;
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

interface HoldedFingerprint {
  txns:                  any[];
  /** Bills that mention withholding — the Modelo 111 signal. Heuristic. */
  hasWithholdingBills?:  boolean;
  /** EUR invoice revenue whose description mentions retención. */
  retainedEurRevenue?:   number;
  contactsById:          Map<string, any>;
  hasModelo303Bills:     boolean;
  hasModelo130Bills:     boolean;
  hasIntracomInvoices:   boolean;
  hasRentalBills:        boolean;
  totalEurRevenue:       number;
  totalForeignFx:        number;
}

interface AuthoritativeFacts {
  /** Regime returned by AEAT datos censales — when reachable. */
  aeatRegime: string | null;
  /** Whether AEAT explicitly returned beckham. */
  beckhamConfirmedByAeat: boolean;
  /** IAE epígrafes from datos censales — autónomo evidence. */
  iaeEpigrafes: string[];
  /** Alta date — autónomo evidence. */
  altaDate: string | null;
}

interface UserConfirmations {
  /** User-confirmed regime, if any. */
  regime: 'beckham' | 'standard-irpf' | 'autonomo-irpf-general' | 'sociedad' | 'irnr' | null;
  regimeConfirmedAt: Date | null;
}

interface CandidateSignals {
  beckhamEligibleByAdvisor: boolean;  // Heuristic — eligibility, not election
  zNiePrefix: boolean;                 // Heuristic — non-resident NIE format
  foreignSourcePct: number;            // Heuristic — high foreign share is Beckham-shaped
}

const State = Annotation.Root({
  input:        Annotation<CalendarioInput>({ default: () => ({} as any), reducer: (_, v) => v }),

  holded:       Annotation<HoldedFingerprint>({
    default: () => ({
      txns: [], contactsById: new Map(),
      hasWithholdingBills: false, retainedEurRevenue: 0,
      hasModelo303Bills: false, hasModelo130Bills: false,
      hasIntracomInvoices: false, hasRentalBills: false,
      totalEurRevenue: 0, totalForeignFx: 0,
    }),
    reducer: (_, v) => v,
  }),
  facts:         Annotation<AuthoritativeFacts>({
    default: () => ({ aeatRegime: null, beckhamConfirmedByAeat: false, iaeEpigrafes: [], altaDate: null }),
    reducer: (_, v) => v,
  }),
  confirmations: Annotation<UserConfirmations>({
    default: () => ({ regime: null, regimeConfirmedAt: null }),
    reducer: (_, v) => v,
  }),
  candidates:    Annotation<CandidateSignals>({
    default: () => ({ beckhamEligibleByAdvisor: false, zNiePrefix: false, foreignSourcePct: 0 }),
    reducer: (_, v) => v,
  }),

  filerKinds:   Annotation<FilerKindInference[]>({ default: () => [], reducer: (_, v) => v }),
  catalogHit:   Annotation<Array<{ entry: CatalogEntry; grade: 'confirmed' | 'candidate' }>>({ default: () => [], reducer: (_, v) => v }),
  items:        Annotation<CalendarioItem[]>({ default: () => [], reducer: (_, v) => v }),

  result:       Annotation<CalendarioResult | null>({ default: () => null, reducer: (_, v) => v }),
});

type S = typeof State.State;
type U = Partial<S>;


// ---------------------------------------------------------------------------
// Transaction classification — pure, exported for test.
//
// Extracted from load_signals because the rule that matters here is a
// DIRECTION rule and it was wrong: rent you pay and rent you receive matched
// the same regex, so an autónomo letting a property was flagged as one paying
// for premises and handed Modelo 115. A rule that subtle needs a test, and a
// test needs it out of the I/O node.
// ---------------------------------------------------------------------------

export function summariseTxns(txns: any[], contactsById: Map<string, any>) {
  // Detect specific Modelo references in bill descriptions + EU-intracom hint
  const MODELO_RX = /\bmodelo\s*0?(303|130|111|115|349|390|190|180|347|720|100|151|200)\b/i;
  const RENTAL_RX = /\balquiler|arrendamient|leasing/i;
  /** Retención wording as it appears on Spanish invoices and bills. */
  const WITHHOLD_RX = /\bretenci[óo]n|\bretenido|\bIRPF\b|\b-?1[59]\s?%\s*IRPF|\b7\s?%\s*IRPF/i;
  /**
   * ...and the phrases that mean the opposite. "Venta sin retención" contains
   * the word and means there is none, so a bare keyword match counted exempt
   * income as retained and would have pushed the 70% Modelo 130 test over the
   * line on invoices that state they carry nothing.
   */
  const NOT_WITHHELD_RX = /\b(sin|no\s+sujet\w*(\s+a)?|exent\w*(\s+de)?)\s+retenci[óo]n/i;
  const mentionsWithholding = (t: string) => WITHHOLD_RX.test(t) && !NOT_WITHHELD_RX.test(t);
  let hasM303 = false, hasM130 = false, hasIntracom = false, hasRental = false;
  let hasWithholding = false;
  let totalEur = 0, totalFx = 0, retainedEur = 0;

  const euCountries = new Set(['DE','FR','IT','NL','BE','AT','PT','IE','PL','CZ','SK','HU','DK','SE','FI','EL','LU','MT','CY','EE','LV','LT','SI','HR','BG','RO']);

  for (const t of txns) {
    const type = t?.type === 'bill' ? 'bill' : 'invoice';
    const desc = String(t?.description ?? '');
    const currency = String(t?.currency ?? 'EUR').toUpperCase();
    const amount = Number(t?.amount ?? 0);

    const modeloMatch = desc.match(MODELO_RX);
    if (type === 'bill' && modeloMatch) {
      const code = modeloMatch[1];
      if (code === '303') hasM303 = true;
      if (code === '130') hasM130 = true;
    }
    // Rent you PAY (a bill) is what creates the Modelo 115 obligation. Rent you
    // RECEIVE is an invoice and creates the opposite position — this used to
    // match either, so an autónomo letting a property was flagged as one paying
    // for premises. Same regex, opposite meaning, wrong filing.
    if (type === 'bill' && RENTAL_RX.test(desc)) hasRental = true;
    // Withholding IRPF on what you pay is what creates Modelo 111. Heuristic:
    // the bill says so. There is no structured retención field on the MCP
    // transaction shape, so this stays a candidate signal, never authoritative.
    if (type === 'bill' && mentionsWithholding(desc)) hasWithholding = true;
    // The 70% test for Modelo 130 needs the share of professional income that
    // carries retención, so track both sides of that ratio as they go past.
    if (type === 'invoice' && currency === 'EUR') {
      if (mentionsWithholding(desc)) retainedEur += amount;
    }

    if (type === 'invoice') {
      if (currency === 'EUR') totalEur += amount;
      else totalFx += amount;

      const partyId = t?.partyId ? String(t.partyId).replace(/^holded:/, '') : null;
      const contact = partyId ? contactsById.get(partyId) : null;
      const country = contact?.billAddress?.countryCode ? String(contact.billAddress.countryCode).toUpperCase() : null;
      if (country && euCountries.has(country)) hasIntracom = true;
    }
  }

  return { hasM303, hasM130, hasIntracom, hasRental, hasWithholding, totalEur, totalFx, retainedEur };
}

// ---------------------------------------------------------------------------
// Node 1 — load real signals from connected systems
// ---------------------------------------------------------------------------

async function load_signals(s: S): Promise<U> {
  const connected = new Set(s.input.connectedIntegrations ?? []);
  let txns: any[]     = [];
  let contacts: any[] = [];

  if (connected.has('holded')) {
    try {
      const since = new Date(Date.UTC(s.input.year - 1, 0, 1)).toISOString();
      const [t, c] = await Promise.all([
        callToolForTenant(s.input.tenantId, HOLDED_MCP_SERVER_NAME, 'query_transactions', { since, limit: 500 }),
        callToolForTenant(s.input.tenantId, HOLDED_MCP_SERVER_NAME, 'list_contacts', { limit: 200 }),
      ]);
      txns     = extractFromMcpResult(t);
      contacts = extractFromMcpResult(c);
    } catch { /* fail-soft */ }
  }

  const contactsById = new Map<string, any>();
  for (const c of contacts) {
    const id = String(c?.id ?? '');
    if (id) contactsById.set(id, c);
  }

  const sums = summariseTxns(txns, contactsById);
  const { hasM303, hasM130, hasIntracom, hasRental, hasWithholding, totalEur, totalFx, retainedEur } = sums;

  return {
    holded: {
      txns,
      contactsById,
      hasWithholdingBills: hasWithholding,
      retainedEurRevenue:  retainedEur,
      hasModelo303Bills:   hasM303,
      hasModelo130Bills:   hasM130,
      hasIntracomInvoices: hasIntracom,
      hasRentalBills:      hasRental,
      totalEurRevenue:     totalEur,
      totalForeignFx:      totalFx,
    },
  };
}

// ---------------------------------------------------------------------------
// Node — load authoritative facts (AEAT datos censales when reachable)
// ---------------------------------------------------------------------------

async function load_authoritative_facts(s: S): Promise<U> {
  // Read AEAT-derived fields from the consolidated profile (those land
  // via the AEAT download LangGraph). Until the SelectorAccesos parser
  // is finalised these will be empty for most tenants — which is the
  // correct fail-closed state. We never invent authoritative facts.
  const profile = await getProfile(s.input.tenantId).catch(() => null);
  const aeat = profile?.sources?.aeat;
  const aeatRegime = aeat?.regime ? String(aeat.regime) : null;
  const beckhamConfirmedByAeat = !!aeatRegime && /beckham|art\.?\s*93/i.test(aeatRegime);
  return {
    facts: {
      aeatRegime,
      beckhamConfirmedByAeat,
      iaeEpigrafes: aeat?.iaeEpigrafes ?? [],
      altaDate: aeat?.altaDate ?? null,
    },
  };
}

// ---------------------------------------------------------------------------
// Node — load user confirmations (one-time regime answer from the agent)
// ---------------------------------------------------------------------------

async function load_user_confirmations(s: S): Promise<U> {
  const profile = await getProfile(s.input.tenantId).catch(() => null);
  const fiscal = profile?.fiscal as any;
  const regime = fiscal?.regime;
  const confirmedAt = fiscal?.regimeConfirmedAt;
  // Only treat fiscal.regime as a user confirmation when it's an answer the
  // user could plausibly have given. 'unknown' is the system's placeholder,
  // not a user confirmation.
  const valid = ['beckham', 'standard-irpf', 'autonomo-irpf-general', 'sociedad', 'irnr'];
  return {
    confirmations: {
      regime: typeof regime === 'string' && valid.includes(regime) ? regime as UserConfirmations['regime'] : null,
      regimeConfirmedAt: confirmedAt ? new Date(confirmedAt) : null,
    },
  };
}

// ---------------------------------------------------------------------------
// Node — infer candidate signals (HEURISTIC — never treated as fact)
// ---------------------------------------------------------------------------

async function infer_candidate_signals(s: S): Promise<U> {
  // Peek at advisor PROFILE_SHAPE for the eligibility heuristic only —
  // this becomes a CANDIDATE not a CONFIRMED filer-kind.
  let beckhamEligibleByAdvisor = false;
  try {
    const rows = await graphQuery<any>(
      s.input.tenantId,
      `MATCH (sig:BeckhamSignal { code: 'PROFILE_SHAPE' })
       RETURN sig.status AS status LIMIT 1`,
    );
    const status = String(rows?.[0]?.status ?? '');
    if (status === 'eligible-strong' || status === 'eligible-likely') beckhamEligibleByAdvisor = true;
  } catch { /* graph not initialized */ }

  const nif = String(s.input.cert?.nif ?? '').toUpperCase();
  const zNiePrefix = /^[XYZ]\d{7,8}[A-Z]$/.test(nif);

  const totalRev = s.holded.totalEurRevenue + s.holded.totalForeignFx;
  const foreignSourcePct = totalRev > 0 ? s.holded.totalForeignFx / totalRev : 0;

  return { candidates: { beckhamEligibleByAdvisor, zNiePrefix, foreignSourcePct } };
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
// Node — grounding gate: combine authority sources into final filer kinds.
//
// Authority hierarchy (highest first):
//   1. authoritative source  (AEAT datos censales, 149 acuse)
//   2. user confirmation     (confirm_tax_regime tool)
//   3. heuristic match       (Holded shape — produces candidates only)
//   4. nothing               (status='unknown')
//
// Beckham is the load-bearing case: under the OLD design, advisor's
// "eligible-likely" heuristic flipped beckham→detected=true which silently
// shifted the calendar (drop 130/100, add 149/151). Under the new design,
// beckham is ONLY confirmed via authoritative or user-confirmed paths;
// heuristic eligibility becomes a CANDIDATE that surfaces 149 as a
// suggestion but never drops 130/100.
// ---------------------------------------------------------------------------

function ground_filer_kinds(s: S): U {
  const h = s.holded;
  const totalRev = h.totalEurRevenue + h.totalForeignFx;
  const filerKinds: FilerKindInference[] = [];

  // ─── AUTONOMO ─────────────────────────────────────────────────────────────
  // Confirmed by either AEAT alta-date or substantial Holded invoicing.
  // Holded invoicing is treated as authoritative here because the user
  // controls it (it's their accounting truth, not inferred).
  if (s.facts.altaDate || s.facts.iaeEpigrafes.length > 0) {
    filerKinds.push({
      kind: 'autonomo',
      status: 'confirmed',
      grade: 'authoritative',
      rationale: `AEAT confirms autónomo alta${s.facts.altaDate ? ` (since ${s.facts.altaDate})` : ''}.`,
      evidence: [{ source: 'aeat', ref: 'censo:alta', detail: s.facts.altaDate ?? 'IAE epígrafe present', grade: 'authoritative' }],
      detected: true,
      confidence: 'high',
    });
  } else if (totalRev > 0 || h.txns.length > 0) {
    filerKinds.push({
      kind: 'autonomo',
      status: 'confirmed',
      grade: 'user-confirmed',   // The user's own Holded books are their confirmation
      rationale: `${h.txns.length} Holded transaction(s) observed (€${fmt(h.totalEurRevenue)} EUR + €${fmt(h.totalForeignFx)} non-EUR). Active sole-trader activity.`,
      evidence: [{ source: 'holded', ref: `txns:${h.txns.length}`, detail: `€${fmt(totalRev)} total invoiced revenue`, grade: 'user-confirmed' }],
      detected: true,
      confidence: 'high',
    });
  } else {
    filerKinds.push({
      kind: 'autonomo',
      status: 'unknown',
      grade: 'absence',
      rationale: 'No Holded invoicing and no AEAT alta detected.',
      evidence: [],
      detected: false,
      confidence: 'unknown',
    });
  }

  // ─── BECKHAM ──────────────────────────────────────────────────────────────
  // STRICT: confirmed only via authoritative or user-confirmed sources.
  // Heuristic eligibility becomes a candidate suggestion below (149 entry).
  if (s.facts.beckhamConfirmedByAeat) {
    filerKinds.push({
      kind: 'beckham',
      status: 'confirmed',
      grade: 'authoritative',
      rationale: 'AEAT datos censales returns the Beckham régimen.',
      evidence: [{ source: 'aeat', ref: 'censo:regime', detail: s.facts.aeatRegime ?? 'Beckham', grade: 'authoritative' }],
      detected: true,
      confidence: 'high',
    });
  } else if (s.confirmations.regime === 'beckham') {
    filerKinds.push({
      kind: 'beckham',
      status: 'confirmed',
      grade: 'user-confirmed',
      rationale: `User confirmed Beckham regime${s.confirmations.regimeConfirmedAt ? ` on ${s.confirmations.regimeConfirmedAt.toISOString().slice(0, 10)}` : ''}.`,
      evidence: [{ source: 'user', ref: 'profile.fiscal.regime', detail: 'beckham', grade: 'user-confirmed' }],
      detected: true,
      confidence: 'high',
    });
  } else if (s.candidates.beckhamEligibleByAdvisor || (s.candidates.zNiePrefix && s.candidates.foreignSourcePct >= 0.5)) {
    // Eligibility-only — surfaces 149 as a SUGGESTION, never drops 130/100.
    filerKinds.push({
      kind: 'beckham',
      status: 'candidate',
      grade: 'heuristic',
      rationale: `Eligibility shape detected (advisor=${s.candidates.beckhamEligibleByAdvisor}, z-NIE=${s.candidates.zNiePrefix}, foreign-source=${(s.candidates.foreignSourcePct * 100).toFixed(0)}%). NOT under Beckham unless Modelo 149 has been filed.`,
      evidence: [
        { source: 'tenant-graph', ref: 'BeckhamSignal/PROFILE_SHAPE', detail: 'eligibility heuristic', grade: 'heuristic' },
      ],
      detected: false,           // Candidate, NOT confirmed
      confidence: 'low',
    });
  } else {
    filerKinds.push({
      kind: 'beckham',
      status: 'unknown',
      grade: 'absence',
      rationale: 'No Beckham signal detected.',
      evidence: [],
      detected: false,
      confidence: 'unknown',
    });
  }

  // ─── EMPLOYEE ─────────────────────────────────────────────────────────────
  // Without payroll data we can't confirm. Default to candidate UNLESS the
  // user explicitly confirmed Beckham (which is also a sub-form of employee
  // for tax purposes — but separate filer-kind in our taxonomy).
  if (s.confirmations.regime === 'standard-irpf') {
    filerKinds.push({
      kind: 'employee',
      status: 'confirmed',
      grade: 'user-confirmed',
      rationale: 'User confirmed standard-IRPF regime.',
      evidence: [{ source: 'user', ref: 'profile.fiscal.regime', detail: 'standard-irpf', grade: 'user-confirmed' }],
      detected: true,
      confidence: 'medium',
    });
  } else {
    filerKinds.push({
      kind: 'employee',
      status: 'candidate',
      grade: 'heuristic',
      rationale: 'No payroll source connected — employment status unverified.',
      evidence: [],
      detected: false,
      confidence: 'low',
    });
  }

  // ─── SOCIEDAD ─────────────────────────────────────────────────────────────
  if (s.confirmations.regime === 'sociedad') {
    filerKinds.push({
      kind: 'sociedad',
      status: 'confirmed',
      grade: 'user-confirmed',
      rationale: 'User confirmed sociedad regime.',
      evidence: [{ source: 'user', ref: 'profile.fiscal.regime', detail: 'sociedad', grade: 'user-confirmed' }],
      detected: true,
      confidence: 'high',
    });
  } else {
    filerKinds.push({
      kind: 'sociedad',
      status: 'absent',
      grade: 'absence',
      rationale: 'No corporate-NIF (CIF) signal. Treated as natural person.',
      evidence: [],
      detected: false,
      confidence: 'low',
    });
  }

  // ─── HAS-RENTALS ─────────────────────────────────────────────────────────
  filerKinds.push({
    kind: 'has-rentals',
    status: h.hasRentalBills ? 'candidate' : 'unknown',
    grade: h.hasRentalBills ? 'heuristic' : 'absence',
    rationale: h.hasRentalBills
      ? 'Rental-related expenses observed in Holded (alquiler/arrendamiento).'
      : 'No rental-related bills observed.',
    evidence: h.hasRentalBills
      ? [{ source: 'holded', ref: 'desc:rental', detail: 'rental bills detected', grade: 'heuristic' }]
      : [],
    detected: h.hasRentalBills,
    confidence: h.hasRentalBills ? 'medium' : 'low',
  });

  // ─── PAYS-BUSINESS-RENT ──────────────────────────────────────────────────
  // Modelo 115 is not an obligation of being an autónomo; it is an obligation
  // of paying rent on business premises and withholding on it. Keyed to the
  // condition so a solo trader with no office is never handed the filing.
  filerKinds.push({
    kind: 'pays-business-rent',
    status: h.hasRentalBills ? 'candidate' : 'unknown',
    grade: h.hasRentalBills ? 'heuristic' : 'absence',
    rationale: h.hasRentalBills
      ? 'Rental BILLS observed in Holded (alquiler/arrendamiento) — rent being paid, which is what Modelo 115 turns on.'
      : 'No rental bills observed, so no Modelo 115 signal.',
    evidence: h.hasRentalBills
      ? [{ source: 'holded', ref: 'bill-desc:rental', detail: 'rent paid', grade: 'heuristic' }]
      : [],
    detected: !!h.hasRentalBills,
    confidence: h.hasRentalBills ? 'medium' : 'low',
  });

  // ─── WITHHOLDS-IRPF ──────────────────────────────────────────────────────
  // Modelo 111 turns on withholding IRPF from what you pay others. The signal
  // is wording on bills, so it stays a candidate: there is no structured
  // retención field on the transaction shape to make it authoritative.
  filerKinds.push({
    kind: 'withholds-irpf',
    status: h.hasWithholdingBills ? 'candidate' : 'unknown',
    grade: h.hasWithholdingBills ? 'heuristic' : 'absence',
    rationale: h.hasWithholdingBills
      ? 'Bills mentioning retención/IRPF observed — IRPF may be being withheld on payments, which is what Modelo 111 turns on.'
      : 'No bills mentioning retención observed, so no Modelo 111 signal.',
    evidence: h.hasWithholdingBills
      ? [{ source: 'holded', ref: 'bill-desc:retencion', detail: 'withholding wording on bills', grade: 'heuristic' }]
      : [],
    detected: !!h.hasWithholdingBills,
    confidence: h.hasWithholdingBills ? 'medium' : 'low',
  });

  // ─── HAS-FOREIGN-ASSETS ──────────────────────────────────────────────────
  // Can't be inferred from Holded alone — needs bank/brokerage connect.
  filerKinds.push({
    kind: 'has-foreign-assets',
    status: 'unknown',
    grade: 'absence',
    rationale: 'Foreign asset balances not visible from Holded alone — user must self-declare or connect bank.',
    evidence: [],
    detected: false,
    confidence: 'unknown',
  });

  // ─── HAS-EU-INTRACOM ─────────────────────────────────────────────────────
  // Holded customer countries — authoritative because it's the user's own books.
  filerKinds.push({
    kind: 'has-eu-intracom',
    status: h.hasIntracomInvoices ? 'confirmed' : 'unknown',
    grade: h.hasIntracomInvoices ? 'user-confirmed' : 'absence',
    rationale: h.hasIntracomInvoices
      ? 'Invoices to EU-country customers detected — Modelo 349 applies.'
      : 'No EU intracom invoices detected.',
    evidence: h.hasIntracomInvoices
      ? [{ source: 'holded', ref: 'eu-customers', detail: 'EU customer countries seen', grade: 'user-confirmed' }]
      : [],
    detected: h.hasIntracomInvoices,
    confidence: h.hasIntracomInvoices ? 'high' : 'low',
  });

  return { filerKinds };
}

// ---------------------------------------------------------------------------
// Node — filter the catalog using the authority hierarchy.
//
// Two outputs:
//   • confirmed kinds  — drive hard inclusion/exclusion of modelos
//   • candidate kinds  — surface ineligible modelos as soft suggestions
//
// Beckham-specific:
//   • ONLY a CONFIRMED beckham filer-kind drops 130/100 and triggers 149/151.
//   • A CANDIDATE beckham filer-kind surfaces 149/151 as candidate items
//     ("eligible — consider electing") but DOES NOT drop 130/100.
// ---------------------------------------------------------------------------

function filter_catalog(s: S): U {
  const confirmed = new Set(s.filerKinds.filter((k) => k.status === 'confirmed').map((k) => k.kind));
  const candidate = new Set(s.filerKinds.filter((k) => k.status === 'candidate').map((k) => k.kind));
  const beckhamConfirmed = confirmed.has('beckham');
  const beckhamCandidate = candidate.has('beckham');

  const hit: Array<{ entry: CatalogEntry; grade: 'confirmed' | 'candidate' }> = [];

  for (const entry of CALENDAR_CATALOG) {
    // ── Beckham exclusions — ONLY when confirmed ─────────────────────────
    if (entry.code === '130' && beckhamConfirmed) continue;        // Beckham filers don't pay 130
    if (entry.code === '100' && beckhamConfirmed) continue;        // Beckham filers use 151 instead of 100

    // ── 151/149 inclusion ────────────────────────────────────────────────
    if (entry.code === '151' || entry.code === '149') {
      if (beckhamConfirmed) {
        hit.push({ entry, grade: 'confirmed' });
      } else if (beckhamCandidate) {
        // Eligibility-only — surface as candidate suggestion
        hit.push({ entry, grade: 'candidate' });
      }
      continue;
    }

    // ── Default inclusion ────────────────────────────────────────────────
    // Confirmed inclusion when any appliesWhen kind is confirmed.
    if (entry.appliesWhen.some((k) => confirmed.has(k))) {
      hit.push({ entry, grade: 'confirmed' });
    } else if (entry.appliesWhen.some((k) => candidate.has(k))) {
      hit.push({ entry, grade: 'candidate' });
    }
  }

  return { catalogHit: hit };
}

// ---------------------------------------------------------------------------
// Node 4 — enrich each catalog entry with KB citations (RAG)
// ---------------------------------------------------------------------------

async function enrich_with_kb(s: S): Promise<U> {
  const today = new Date();
  const items: CalendarioItem[] = [];

  for (const hit of s.catalogHit) {
    const entry = hit.entry;
    // Fail-soft RAG enrichment — KB outage doesn't block the calendar.
    let kbCitations: CalendarioItem['kbCitations'] = [];
    try {
      const r = await searchKb(entry.kbAnchor, { limit: 3 });
      kbCitations = r.hits.slice(0, 3).map((h) => ({
        label:      h.labels?.[0] ?? '(no label)',
        properties: h.properties,
      }));
    } catch { /* keep going */ }

    const dueDates = computeDueDates(entry.recurrence, s.input.year);
    const futureDates = dueDates
      .map((iso) => ({ iso, date: new Date(iso) }))
      .filter((d) => d.date.getTime() >= today.getTime() - 24 * 3600 * 1000)
      .sort((a, b) => a.date.getTime() - b.date.getTime());
    const nextDue = futureDates[0]?.iso ?? null;
    const daysUntilNext = nextDue
      ? Math.floor((new Date(nextDue).getTime() - today.getTime()) / (1000 * 3600 * 24))
      : null;

    const recurrenceLabel =
      entry.recurrence.type === 'quarterly'    ? 'Trimestral' :
      entry.recurrence.type === 'monthly'      ? 'Mensual' :
      entry.recurrence.type === 'annual-range' ? 'Anual (ventana)' :
      'Anual';

    // For confirmed inclusion, list confirmed kinds. For candidate inclusion,
    // list candidate kinds — the user sees WHY a soft suggestion appears.
    const appliesBecause = entry.appliesWhen.filter((k) => {
      const fk = s.filerKinds.find((f) => f.kind === k);
      if (!fk) return false;
      return hit.grade === 'confirmed' ? fk.status === 'confirmed' : fk.status === 'candidate' || fk.status === 'confirmed';
    });

    items.push({
      code:            entry.code,
      title:           entry.title,
      description:     entry.description,
      requirements:    entry.requirements,
      recurrenceLabel,
      dueDates,
      nextDue,
      daysUntilNext,
      appliesBecause,
      inclusionGrade:  hit.grade,
      penaltyNote:     entry.penaltyNote,
      kbCitations,
    });
  }

  // Sort by nextDue ascending; items with no future due (all past) drop to bottom
  items.sort((a, b) => {
    if (a.daysUntilNext === null && b.daysUntilNext === null) return 0;
    if (a.daysUntilNext === null) return 1;
    if (b.daysUntilNext === null) return -1;
    return a.daysUntilNext - b.daysUntilNext;
  });

  return { items };
}

// ---------------------------------------------------------------------------
// Node 5 — persist :CalendarioItem nodes to the tenant graph
// ---------------------------------------------------------------------------

async function persist_to_graph(s: S): Promise<U> {
  const tenantId = s.input.tenantId;
  const year = s.input.year;
  const now = new Date().toISOString();

  await graphWrite(
    tenantId,
    `MERGE (run:CalendarioRun { tenantYear: $key })
       SET run.tenantId = $tenantId, run.year = $year, run.computedAt = $now`,
    { key: `${tenantId}:${year}`, tenantId, year, now },
  );

  // Replace prior run's items + filer-kind nodes for this year.
  await graphWrite(
    tenantId,
    `MATCH (run:CalendarioRun { tenantYear: $key })-[:HAS_ITEM]->(it:CalendarioItem)
     DETACH DELETE it`,
    { key: `${tenantId}:${year}` },
  );
  await graphWrite(
    tenantId,
    `MATCH (run:CalendarioRun { tenantYear: $key })-[:DETECTED_KIND]->(fk:FilerKind)
     DETACH DELETE fk`,
    { key: `${tenantId}:${year}` },
  );

  for (const fk of s.filerKinds) {
    await graphWrite(
      tenantId,
      `MATCH (run:CalendarioRun { tenantYear: $key })
       CREATE (fk:FilerKind {
         kind: $kind, status: $status, grade: $grade, detected: $detected,
         confidence: $conf, rationale: $rationale, computedAt: $now
       })
       CREATE (run)-[:DETECTED_KIND]->(fk)`,
      {
        key: `${tenantId}:${year}`,
        kind: fk.kind, status: fk.status, grade: fk.grade,
        detected: fk.detected, conf: fk.confidence, rationale: fk.rationale, now,
      },
    );
  }

  for (const item of s.items) {
    await graphWrite(
      tenantId,
      `MATCH (run:CalendarioRun { tenantYear: $key })
       CREATE (it:CalendarioItem {
         code: $code, title: $title, description: $description,
         requirements: $requirements, recurrenceLabel: $recurrenceLabel,
         dueDates: $dueDates, nextDue: $nextDue, daysUntilNext: $daysUntilNext,
         inclusionGrade: $inclusionGrade,
         penaltyNote: $penaltyNote, computedAt: $now
       })
       CREATE (run)-[:HAS_ITEM]->(it)`,
      {
        key:             `${tenantId}:${year}`,
        code:            item.code,
        title:           item.title,
        description:     item.description,
        requirements:    item.requirements,
        recurrenceLabel: item.recurrenceLabel,
        dueDates:        item.dueDates,
        nextDue:         item.nextDue ?? '',
        daysUntilNext:   item.daysUntilNext ?? -9999,
        inclusionGrade:  item.inclusionGrade,
        penaltyNote:     item.penaltyNote,
        now,
      },
    );
    // Provenance — each item links back to the filer-kinds that made it apply
    for (const fk of item.appliesBecause) {
      await graphWrite(
        tenantId,
        `MATCH (it:CalendarioItem { code: $code }), (fk:FilerKind { kind: $kind })
         MATCH (run:CalendarioRun { tenantYear: $key })
         WHERE (run)-[:HAS_ITEM]->(it) AND (run)-[:DETECTED_KIND]->(fk)
         CREATE (it)-[:APPLIES_BECAUSE]->(fk)`,
        { code: item.code, kind: fk, key: `${tenantId}:${year}` },
      );
    }
  }

  return {};
}

// ---------------------------------------------------------------------------
// Node 6 — render the dashboard
// ---------------------------------------------------------------------------

function render_dashboard(s: S): U {
  const items = s.items;

  // Calendar payload — one row per (item × due-date) pair, sorted ascending.
  const todayMs = Date.now();
  const calendarPayload: CalendarioResult['calendarPayload'] = [];
  for (const item of items) {
    for (const iso of item.dueDates) {
      const daysUntil = Math.floor((new Date(iso).getTime() - todayMs) / (1000 * 3600 * 24));
      calendarPayload.push({ date: iso, code: item.code, title: item.title, daysUntil });
    }
  }
  calendarPayload.sort((a, b) => a.date.localeCompare(b.date));

  const manifest: ChartSpec[] = buildManifest(s, items, calendarPayload);

  const confirmedKinds  = s.filerKinds.filter((k) => k.status === 'confirmed').map((k) => k.kind);
  const candidateKinds  = s.filerKinds.filter((k) => k.status === 'candidate').map((k) => k.kind);
  const confirmedItems  = items.filter((it) => it.inclusionGrade === 'confirmed');
  const candidateItems  = items.filter((it) => it.inclusionGrade === 'candidate');
  const nextItem = confirmedItems.find((it) => it.nextDue);
  const summary =
    `${confirmedItems.length} confirmed modelo(s) apply for ${s.input.year}` +
    ` (${confirmedKinds.join(', ') || 'no confirmed kinds — regime unconfirmed'})` +
    (candidateItems.length > 0 ? `; ${candidateItems.length} candidate suggestion(s) [${candidateKinds.join(', ')}]` : '') + '. ' +
    (nextItem
      ? `Next deadline: ${nextItem.code} on ${nextItem.nextDue} (${nextItem.daysUntilNext} day(s)).`
      : 'No upcoming confirmed deadlines.');

  const result: CalendarioResult = {
    year: s.input.year,
    filerKinds: s.filerKinds,
    items,
    calendarPayload,
    chartManifest: manifest,
    summary,
  };

  return { result };
}

function buildManifest(s: S, items: CalendarioItem[], payload: CalendarioResult['calendarPayload']): ChartSpec[] {
  const manifest: ChartSpec[] = [];
  const confirmedItems = items.filter((it) => it.inclusionGrade === 'confirmed');
  const candidateItems = items.filter((it) => it.inclusionGrade === 'candidate');
  const confirmedKinds = s.filerKinds.filter((k) => k.status === 'confirmed').map((k) => k.kind);

  // 1) KPI — number of CONFIRMED applicable modelos
  manifest.push({
    type: 'kpi',
    title: `AEAT calendar ${s.input.year}`,
    subtitle: confirmedKinds.length > 0
      ? `${confirmedKinds.join(', ')} profile`
      : 'Regime unconfirmed — see suggestions',
    value: confirmedItems.length,
    unit: ' confirmed modelos',
  });

  // 2) KPI — next CONFIRMED deadline
  const next = confirmedItems.find((it) => it.nextDue);
  if (next && next.daysUntilNext !== null) {
    manifest.push({
      type: 'kpi',
      title: `Next: ${next.code}`,
      subtitle: `${next.title} — due ${next.nextDue}`,
      value: next.daysUntilNext,
      unit: ' days',
    });
  }

  // 3) Table — confirmed modelos
  manifest.push({
    type: 'table',
    title: 'Modelos applicable to you (confirmed)',
    subtitle: `${confirmedItems.length} entries grounded in confirmed filer-kinds.`,
    columns: ['Code', 'Modelo', 'Cadence', 'Next due', 'Days', 'Applies because'],
    rows: confirmedItems.map((it) => [
      it.code,
      it.title.replace(/^Modelo \d+\s*[—-]?\s*/, ''),
      it.recurrenceLabel,
      it.nextDue ?? '—',
      it.daysUntilNext == null ? '—' : String(it.daysUntilNext),
      it.appliesBecause.join(', '),
    ]),
  });

  // 3b) Table — candidate suggestions (only if any exist)
  if (candidateItems.length > 0) {
    manifest.push({
      type: 'table',
      title: 'Candidate suggestions — consider these',
      subtitle: 'Eligibility shapes detected from data heuristics. Confirm your regime to lock these in or rule them out.',
      columns: ['Code', 'Modelo', 'Cadence', 'Why suggested'],
      rows: candidateItems.map((it) => [
        it.code,
        it.title.replace(/^Modelo \d+\s*[—-]?\s*/, ''),
        it.recurrenceLabel,
        it.appliesBecause.join(', ') || 'eligibility heuristic',
      ]),
    });
  }

  // 4) Bar — deadlines per month (so user sees their year shape)
  const monthBuckets = new Array(12).fill(0);
  for (const p of payload) {
    const m = parseInt(p.date.slice(5, 7), 10);
    if (m >= 1 && m <= 12) monthBuckets[m - 1] += 1;
  }
  manifest.push({
    type: 'bar',
    title: 'Filings per month',
    subtitle: 'How your AEAT year is shaped.',
    unit: ' filings',
    labels: ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'],
    series: [{ name: 'Filings', values: monthBuckets }],
  });

  // 5) Table — filer kinds with grounding grade (transparency)
  manifest.push({
    type: 'table',
    title: 'Filer-kind grounding',
    subtitle: 'Authority hierarchy: authoritative (AEAT) > user-confirmed > heuristic (candidate). Only confirmed kinds drive hard inclusion/exclusion.',
    columns: ['Kind', 'Status', 'Grade', 'Rationale'],
    rows: s.filerKinds.map((f) => [
      f.kind,
      f.status,
      f.grade,
      f.rationale,
    ]),
  });

  return manifest;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function fmt(n: number): string {
  return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// ---------------------------------------------------------------------------
// Graph wiring
// ---------------------------------------------------------------------------

async function persist_to_profile_node(s: S): Promise<U> {
  const r = s.result;
  if (!r) return {};
  // ONLY confirmed filer-kinds land in the consolidated profile. Candidates
  // are deliberately kept off the profile to avoid downstream consumers
  // mistaking heuristic eligibility for confirmed election (the bug Travis
  // caught 2026-05-18 — Beckham assumed from candidate signals).
  // The 70% Modelo 130 test needs a denominator, so the ratio is only written
  // when there is EUR invoice revenue to compute it over. Writing 0 for a
  // tenant with no invoices would read downstream as "none of your income
  // carries retención", which is a claim rather than an absence.
  const retained = (s.holded.totalEurRevenue ?? 0) > 0
    ? {
        retainedIncomePct:     (s.holded.retainedEurRevenue ?? 0) / s.holded.totalEurRevenue,
        retainedIncomeBaseEur: s.holded.totalEurRevenue,
      }
    : {};

  await updateProfileSection(s.input.tenantId, 'fiscal', {
    ...retained,
    filerKinds:           s.filerKinds.filter((f) => f.status === 'confirmed').map((f) => f.kind),
    candidateFilerKinds:  s.filerKinds.filter((f) => f.status === 'candidate').map((f) => f.kind),
    applicableModelos:    r.items
      .filter((it) => it.inclusionGrade === 'confirmed')
      .map((it) => ({
        code:            it.code,
        title:           it.title,
        nextDue:         it.nextDue,
        daysUntilNext:   it.daysUntilNext,
        recurrenceLabel: it.recurrenceLabel,
      })),
    candidateModelos: r.items
      .filter((it) => it.inclusionGrade === 'candidate')
      .map((it) => ({
        code:            it.code,
        title:           it.title,
        nextDue:         it.nextDue,
        daysUntilNext:   it.daysUntilNext,
        recurrenceLabel: it.recurrenceLabel,
      })),
  } as any);
  await updateProfileSection(s.input.tenantId, 'activity', {
    lastCalendarioRefreshAt: new Date(),
  });
  return {};
}

export function buildCalendarioGraph() {
  const g = new StateGraph(State)
    .addNode('load_signals',                load_signals)
    .addNode('load_authoritative_facts',    load_authoritative_facts)
    .addNode('load_user_confirmations',     load_user_confirmations)
    .addNode('infer_candidate_signals',     infer_candidate_signals)
    .addNode('ground_filer_kinds',          ground_filer_kinds)
    .addNode('filter_catalog',              filter_catalog)
    .addNode('enrich_with_kb',              enrich_with_kb)
    .addNode('persist_to_graph',            persist_to_graph)
    .addNode('render_dashboard',            render_dashboard)
    .addNode('persist_to_profile',          persist_to_profile_node);

  g.addEdge(START,                          'load_signals');
  g.addEdge('load_signals',                 'load_authoritative_facts');
  g.addEdge('load_authoritative_facts',     'load_user_confirmations');
  g.addEdge('load_user_confirmations',      'infer_candidate_signals');
  g.addEdge('infer_candidate_signals',      'ground_filer_kinds');
  g.addEdge('ground_filer_kinds',           'filter_catalog');
  g.addEdge('filter_catalog',               'enrich_with_kb');
  g.addEdge('enrich_with_kb',               'persist_to_graph');
  g.addEdge('persist_to_graph',             'render_dashboard');
  g.addEdge('render_dashboard',             'persist_to_profile');
  g.addEdge('persist_to_profile',           END);

  return g.compile();
}

export async function runCalendario(input: CalendarioInput): Promise<CalendarioResult> {
  const graph = buildCalendarioGraph();
  const final = await graph.invoke({ input });
  if (!final.result) throw new Error('Calendario returned no result');
  return final.result;
}

/**
 * Read-back — fetch persisted :CalendarioItem nodes for a tenant + year
 * directly from the per-tenant FalkorDB graph.
 */
export async function readPersistedCalendario(
  tenantId: string,
  year: number,
): Promise<CalendarioItem[]> {
  const rows = await graphQuery<any>(
    tenantId,
    `MATCH (run:CalendarioRun { tenantYear: $key })-[:HAS_ITEM]->(it:CalendarioItem)
     OPTIONAL MATCH (it)-[:APPLIES_BECAUSE]->(fk:FilerKind)
     RETURN it, collect(fk.kind) AS appliesBecause
     ORDER BY it.daysUntilNext`,
    { key: `${tenantId}:${year}` },
  );
  return rows.map((r) => {
    const it = (r.it?.properties ?? r.it) as any;
    return {
      code:            String(it.code ?? ''),
      title:           String(it.title ?? ''),
      description:     String(it.description ?? ''),
      requirements:    Array.isArray(it.requirements) ? it.requirements : [],
      recurrenceLabel: String(it.recurrenceLabel ?? ''),
      dueDates:        Array.isArray(it.dueDates) ? it.dueDates : [],
      nextDue:         it.nextDue ? String(it.nextDue) : null,
      daysUntilNext:   typeof it.daysUntilNext === 'number' && it.daysUntilNext !== -9999 ? it.daysUntilNext : null,
      appliesBecause:  (r.appliesBecause ?? []).filter((x: any) => typeof x === 'string'),
      inclusionGrade:  it.inclusionGrade === 'candidate' ? 'candidate' : 'confirmed',
      penaltyNote:     String(it.penaltyNote ?? ''),
      kbCitations:     [],
    };
  });
}

/**
 * RAG-style query against a specific calendar item — fetches the persisted
 * item, looks up the corpus, and returns a structured answer the agent can
 * cite. Used by the `ask_about_calendar_item` tool.
 */
export async function answerCalendarItemQuestion(
  tenantId: string,
  year: number,
  itemCode: string,
  question: string,
): Promise<{
  item:        CalendarioItem | null;
  kbHits:      Array<{ label: string; properties: Record<string, unknown> }>;
  answer:      string;
}> {
  const items = await readPersistedCalendario(tenantId, year);
  const item = items.find((it) => it.code === itemCode) ?? null;

  // RAG: combine the item title + the user's question for a richer KB query.
  const composedQuery = `${item?.title ?? itemCode} ${question}`.trim();
  let kbHits: Array<{ label: string; properties: Record<string, unknown> }> = [];
  try {
    const r = await searchKb(composedQuery, { limit: 4 });
    kbHits = r.hits.slice(0, 4).map((h) => ({
      label:      h.labels?.[0] ?? '(no label)',
      properties: h.properties,
    }));
  } catch { /* fail-soft */ }

  const answer = composeAnswer(item, question, kbHits);
  return { item, kbHits, answer };
}

function composeAnswer(item: CalendarioItem | null, question: string, kbHits: Array<{ label: string; properties: Record<string, unknown> }>): string {
  if (!item) return `No persisted calendar item with that code. Run the calendar refresh first.`;
  const parts: string[] = [];
  parts.push(`${item.title} — ${item.recurrenceLabel}.`);
  if (item.nextDue) parts.push(`Next due: ${item.nextDue} (${item.daysUntilNext} day(s)).`);
  if (kbHits.length > 0) {
    const lead = kbHits[0];
    const title = String(lead.properties?.title ?? lead.properties?.name ?? lead.properties?.ref ?? '(see properties)');
    parts.push(`Corpus citation: ${title.slice(0, 200)}.`);
  }
  parts.push(`Description: ${item.description}`);
  if (item.requirements.length > 0) parts.push(`You'll need: ${item.requirements.join('; ')}.`);
  if (item.penaltyNote) parts.push(`If missed: ${item.penaltyNote}`);
  return parts.join(' ');
}
