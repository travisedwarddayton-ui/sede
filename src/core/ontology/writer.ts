/**
 * Sede ontology — idempotent write helpers.
 *
 * One helper per entity type. Every helper:
 *   1. MERGE's on the entity's natural-key (`id`).
 *   2. SET's all writable properties.
 *   3. Stamps createdAt on first insert + updatedAt on every call.
 *   4. Optionally creates a `(:Entity)-[:SOURCED_FROM]->(:Source)` edge
 *      when a sourceId is passed.
 *
 * Persistence rule: never call MERGE without a stable `id`. Source-stable
 * keys go in `id` (e.g. holded transactionId, IBAN, NIF). If a source
 * doesn't provide a stable id, derive one deterministically (sha256 of
 * the natural composite).
 *
 * All Cypher runs against the per-tenant FalkorDB graph (db_<tenantId>).
 */

import { createHash } from 'node:crypto';
import { graphWrite, graphQuery } from '../db/graph.js';
import {
  LABELS,
  EDGES,
  type SourceKind,
  type RegimeKind,
  type IncomeCategory,
  type ExpenseCategory,
  type ObligationKind,
} from './types.js';

// ---------------------------------------------------------------------------
// Common helpers
// ---------------------------------------------------------------------------

export function deterministicId(...parts: Array<string | number | undefined | null>): string {
  const s = parts.filter((p) => p !== undefined && p !== null).join('|');
  return createHash('sha256').update(s).digest('hex').slice(0, 24);
}

const nowIso = () => new Date().toISOString();

/**
 * Generic MERGE wrapper. Idempotent: first call inserts, subsequent calls
 * update SET properties + updatedAt while preserving createdAt.
 */
async function mergeNode(
  tenantId: string,
  label: string,
  id: string,
  props: Record<string, unknown>,
  sourceId?: string,
): Promise<void> {
  const now = nowIso();
  // Strip undefined keys — FalkorDB rejects them.
  const cleanProps: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(props)) {
    if (v !== undefined && v !== null) cleanProps[k] = v;
  }
  await graphWrite(
    tenantId,
    `MERGE (n:${label} { id: $id })
       ON CREATE SET n += $props, n.createdAt = $now, n.updatedAt = $now
       ON MATCH  SET n += $props, n.updatedAt = $now`,
    { id, props: cleanProps, now },
  );
  if (sourceId) {
    await graphWrite(
      tenantId,
      `MATCH (n:${label} { id: $id }), (s:${LABELS.Source} { id: $sourceId })
       MERGE (n)-[:${EDGES.SOURCED_FROM}]->(s)`,
      { id, sourceId },
    );
  }
}

/** Create an edge between two existing nodes. MERGE'd so it's idempotent. */
async function mergeEdge(
  tenantId: string,
  fromLabel: string,
  fromId: string,
  edge: string,
  toLabel: string,
  toId: string,
  edgeProps?: Record<string, unknown>,
): Promise<void> {
  const props = edgeProps && Object.keys(edgeProps).length > 0
    ? edgeProps
    : null;
  if (props) {
    await graphWrite(
      tenantId,
      `MATCH (a:${fromLabel} { id: $fromId }), (b:${toLabel} { id: $toId })
       MERGE (a)-[e:${edge}]->(b)
       SET e += $props`,
      { fromId, toId, props },
    );
  } else {
    await graphWrite(
      tenantId,
      `MATCH (a:${fromLabel} { id: $fromId }), (b:${toLabel} { id: $toId })
       MERGE (a)-[:${edge}]->(b)`,
      { fromId, toId },
    );
  }
}

// ---------------------------------------------------------------------------
// Source — every connector should call this FIRST and pass the returned id
// down to its entity writes.
// ---------------------------------------------------------------------------

export interface SourceInput {
  tenantId:   string;
  kind:       SourceKind;
  payload:    unknown;                 // anything stable enough to hash
  certUsed?:  string;
  ok?:        boolean;
  error?:     string;
}

export async function recordSource(input: SourceInput): Promise<string> {
  const snapshotId = createHash('sha256')
    .update(JSON.stringify(input.payload))
    .digest('hex')
    .slice(0, 16);
  const id = `${input.tenantId}:src:${input.kind}:${snapshotId}`;
  await mergeNode(input.tenantId, LABELS.Source, id, {
    kind:       input.kind,
    snapshotId,
    fetchedAt:  nowIso(),
    certUsed:   input.certUsed,
    ok:         input.ok !== false,
    error:      input.error,
  });
  return id;
}

// ---------------------------------------------------------------------------
// Person — singleton root
// ---------------------------------------------------------------------------

export async function upsertPerson(
  tenantId: string,
  props: { nif?: string; fullName?: string; primaryEmail?: string },
  sourceId?: string,
): Promise<string> {
  const id = tenantId;
  await mergeNode(tenantId, LABELS.Person, id, { tenantId, ...props }, sourceId);
  return id;
}

// ---------------------------------------------------------------------------
// Identity — Nationality, CivilStatus, Dependent, Residency, Permit, Empadron, HealthCard
// ---------------------------------------------------------------------------

export async function upsertNationality(
  tenantId: string,
  country: string,
  primary: boolean,
  sourceId?: string,
): Promise<string> {
  const id = `${tenantId}:nationality:${country}`;
  await mergeNode(tenantId, LABELS.Nationality, id, { country, primary }, sourceId);
  await mergeEdge(tenantId, LABELS.Person, tenantId, EDGES.HAS_NATIONALITY, LABELS.Nationality, id);
  return id;
}

export async function upsertTaxResidency(
  tenantId: string,
  country: string,
  fromDate: string,
  toDate?: string,
  sourceId?: string,
): Promise<string> {
  const id = `${tenantId}:residency:${country}:${fromDate}`;
  await mergeNode(tenantId, LABELS.TaxResidency, id, { country, fromDate, toDate }, sourceId);
  await mergeEdge(tenantId, LABELS.Person, tenantId, EDGES.HAS_RESIDENCY, LABELS.TaxResidency, id);
  return id;
}

export async function upsertResidencePermit(
  tenantId: string,
  kind: string,
  number: string,
  fromDate: string,
  toDate?: string,
  sourceId?: string,
): Promise<string> {
  const id = `${tenantId}:permit:${number}`;
  await mergeNode(tenantId, LABELS.ResidencePermit, id, { kind, number, fromDate, toDate }, sourceId);
  await mergeEdge(tenantId, LABELS.Person, tenantId, EDGES.HAS_PERMIT, LABELS.ResidencePermit, id);
  return id;
}

export async function upsertEmpadronamiento(
  tenantId: string,
  city: string,
  since: string,
  addressId?: string,
  status: 'current' | 'historical' = 'current',
  sourceId?: string,
): Promise<string> {
  const id = `${tenantId}:empadron:${city}:${since}`;
  await mergeNode(tenantId, LABELS.Empadronamiento, id, { city, since, addressId, status }, sourceId);
  await mergeEdge(tenantId, LABELS.Person, tenantId, EDGES.EMPADRONADO_AT, LABELS.Empadronamiento, id);
  return id;
}

// ---------------------------------------------------------------------------
// Auth — Cert
// ---------------------------------------------------------------------------

export async function upsertCert(
  tenantId: string,
  serial: string,
  issuerCN: string,
  notBefore: string,
  notAfter: string,
  sourceId?: string,
): Promise<string> {
  const id = serial;
  await mergeNode(tenantId, LABELS.Cert, id, { serial, issuerCN, notBefore, notAfter }, sourceId);
  await mergeEdge(tenantId, LABELS.Person, tenantId, EDGES.HOLDS_CERT, LABELS.Cert, id);
  return id;
}

// ---------------------------------------------------------------------------
// Time — FiscalYear, FiscalQuarter
// ---------------------------------------------------------------------------

export async function upsertFiscalYear(tenantId: string, year: number, sourceId?: string): Promise<string> {
  const id = `${tenantId}:fy:${year}`;
  await mergeNode(tenantId, LABELS.FiscalYear, id, { year }, sourceId);
  await mergeEdge(tenantId, LABELS.Person, tenantId, EDGES.ACTIVE_IN, LABELS.FiscalYear, id);
  return id;
}

export async function upsertFiscalQuarter(
  tenantId: string,
  year: number,
  quarter: 1 | 2 | 3 | 4,
  sourceId?: string,
): Promise<string> {
  const fyId = await upsertFiscalYear(tenantId, year, sourceId);
  const id = `${tenantId}:fq:${year}Q${quarter}`;
  await mergeNode(tenantId, LABELS.FiscalQuarter, id, { year, quarter }, sourceId);
  await mergeEdge(tenantId, LABELS.FiscalYear, fyId, EDGES.HAS_QUARTER, LABELS.FiscalQuarter, id);
  return id;
}

// ---------------------------------------------------------------------------
// Regime — TaxRegime, CotizationRegime, IaeActivity
// ---------------------------------------------------------------------------

export async function upsertTaxRegime(
  tenantId: string,
  kind: RegimeKind,
  fromDate: string,
  confirmation: 'aeat' | 'user' | 'inferred-pending-confirmation',
  toDate?: string,
  sourceId?: string,
): Promise<string> {
  const id = `${tenantId}:regime:${kind}:${fromDate}`;
  const active = !toDate;
  await mergeNode(tenantId, LABELS.TaxRegime, id, { kind, fromDate, toDate, active, confirmation }, sourceId);
  await mergeEdge(tenantId, LABELS.Person, tenantId, EDGES.HAS_REGIME, LABELS.TaxRegime, id);
  return id;
}

export async function upsertIaeActivity(
  tenantId: string,
  epigrafe: string,
  alta: string,
  description?: string,
  baja?: string,
  sourceId?: string,
): Promise<string> {
  const id = `${tenantId}:iae:${epigrafe}:${alta}`;
  await mergeNode(tenantId, LABELS.IaeActivity, id, { epigrafe, alta, description, baja }, sourceId);
  await mergeEdge(tenantId, LABELS.Person, tenantId, EDGES.HAS_IAE_ACTIVITY, LABELS.IaeActivity, id);
  return id;
}

export async function upsertCotizationRegime(
  tenantId: string,
  kind: string,
  fromDate: string,
  toDate?: string,
  baseEur?: number,
  monthlyEur?: number,
  sourceId?: string,
): Promise<string> {
  const id = `${tenantId}:cotiz:${kind}:${fromDate}`;
  await mergeNode(tenantId, LABELS.CotizationRegime, id, { kind, fromDate, toDate, baseEur, monthlyEur }, sourceId);
  await mergeEdge(tenantId, LABELS.Person, tenantId, EDGES.HAS_COTIZATION, LABELS.CotizationRegime, id);
  return id;
}

// ---------------------------------------------------------------------------
// Locations — Address, Property, Vehicle, License
// ---------------------------------------------------------------------------

export async function upsertAddress(
  tenantId: string,
  street: string,
  city: string,
  country: string,
  kind: 'residential' | 'business' | 'property' | 'mailing',
  postal?: string,
  province?: string,
  sourceId?: string,
): Promise<string> {
  const id = deterministicId(tenantId, 'addr', street, city, postal ?? '', country);
  await mergeNode(tenantId, LABELS.Address, id, { kind, street, city, postal, province, country }, sourceId);
  return id;
}

export async function upsertProperty(
  tenantId: string,
  catastralRef: string,
  city: string,
  kind: string,
  valueEur?: number,
  acquiredDate?: string,
  sourceId?: string,
): Promise<string> {
  const id = catastralRef;
  await mergeNode(tenantId, LABELS.Property, id, { catastralRef, city, kind, valueEur, acquiredDate }, sourceId);
  await mergeEdge(tenantId, LABELS.Person, tenantId, EDGES.OWNS_PROPERTY, LABELS.Property, id);
  return id;
}

// ---------------------------------------------------------------------------
// Vehicles & licenses (DGT)
// ---------------------------------------------------------------------------

export async function upsertVehicle(
  tenantId: string,
  matricula: string,
  make?: string,
  model?: string,
  year?: number,
  itvExpires?: string,
  sourceId?: string,
): Promise<string> {
  const id = matricula;
  await mergeNode(tenantId, LABELS.Vehicle, id, { matricula, make, model, year, itvExpires }, sourceId);
  await mergeEdge(tenantId, LABELS.Person, tenantId, EDGES.OWNS_VEHICLE, LABELS.Vehicle, id);
  return id;
}

export async function upsertDrivingLicense(
  tenantId: string,
  type: string,
  expires: string,
  points: number,
  sourceId?: string,
): Promise<string> {
  const id = `${tenantId}:license`;
  await mergeNode(tenantId, LABELS.DrivingLicense, id, { type, expires, points }, sourceId);
  await mergeEdge(tenantId, LABELS.Person, tenantId, EDGES.HOLDS_LICENSE, LABELS.DrivingLicense, id);
  return id;
}

export async function upsertMulta(
  tenantId: string,
  source: 'dgt' | 'ajuntament' | 'policia' | 'otro',
  expediente: string,
  amountEur: number,
  date: string,
  status: 'pending' | 'paid' | 'recurrida',
  dueDate?: string,
  description?: string,
  sourceId?: string,
): Promise<string> {
  const id = `${tenantId}:multa:${source}:${expediente}`;
  await mergeNode(tenantId, LABELS.Multa, id, { source, amountEur, date, status, dueDate, description }, sourceId);
  await mergeEdge(tenantId, LABELS.Person, tenantId, EDGES.OWES_MULTA, LABELS.Multa, id);
  return id;
}

// ---------------------------------------------------------------------------
// Counterparty
// ---------------------------------------------------------------------------

export async function upsertCounterparty(
  tenantId: string,
  kind: string,
  name: string,
  nif?: string,
  country?: string,
  vatId?: string,
  sourceId?: string,
): Promise<string> {
  const idKey = nif ?? deterministicId('cp', name, kind);
  const id = `${tenantId}:cp:${idKey}`;
  await mergeNode(tenantId, LABELS.Counterparty, id, { kind, name, nif, country, vatId }, sourceId);
  await mergeEdge(tenantId, LABELS.Person, tenantId, EDGES.TRANSACTS_WITH, LABELS.Counterparty, id);
  return id;
}

// ---------------------------------------------------------------------------
// Economic flows — IncomeLine, ExpenseLine
// ---------------------------------------------------------------------------

export interface IncomeLineInput {
  tenantId:    string;
  sourceLineId: string;            // stable id from the upstream system
  date:        string;
  amount:      number;
  currency:    string;
  baseEur:     number;
  category:    IncomeCategory;
  ivaRate?:    0 | 4 | 10 | 21;
  ivaEur?:     number;
  retentionEur?: number;
  description?: string;
  counterpartyId?: string;
}

export async function upsertIncomeLine(input: IncomeLineInput, sourceId?: string): Promise<string> {
  const id = input.sourceLineId;
  await mergeNode(input.tenantId, LABELS.IncomeLine, id, {
    date: input.date,
    amount: input.amount,
    currency: input.currency,
    baseEur: input.baseEur,
    category: input.category,
    ivaRate: input.ivaRate,
    ivaEur: input.ivaEur,
    retentionEur: input.retentionEur,
    description: input.description,
  }, sourceId);
  // Edges
  await mergeEdge(input.tenantId, LABELS.Person, input.tenantId, EDGES.EARNED, LABELS.IncomeLine, id);
  const year = parseInt(input.date.slice(0, 4), 10);
  const monthNum = parseInt(input.date.slice(5, 7), 10);
  if (Number.isFinite(year) && Number.isFinite(monthNum)) {
    const quarter = Math.min(4, Math.max(1, Math.ceil(monthNum / 3))) as 1|2|3|4;
    const fqId = await upsertFiscalQuarter(input.tenantId, year, quarter);
    await mergeEdge(input.tenantId, LABELS.IncomeLine, id, EDGES.IN_PERIOD, LABELS.FiscalQuarter, fqId);
  }
  if (input.counterpartyId) {
    await mergeEdge(input.tenantId, LABELS.IncomeLine, id, EDGES.RECEIVED_FROM, LABELS.Counterparty, input.counterpartyId);
  }
  return id;
}

export interface ExpenseLineInput {
  tenantId:    string;
  sourceLineId: string;
  date:        string;
  amount:      number;
  currency:    string;
  baseEur:     number;
  category:    ExpenseCategory;
  ivaRate?:    0 | 4 | 10 | 21;
  ivaEur?:     number;
  irpfDeductible: boolean;
  ivaDeductible:  boolean;
  description?: string;
  counterpartyId?: string;
}

export async function upsertExpenseLine(input: ExpenseLineInput, sourceId?: string): Promise<string> {
  const id = input.sourceLineId;
  await mergeNode(input.tenantId, LABELS.ExpenseLine, id, {
    date: input.date,
    amount: input.amount,
    currency: input.currency,
    baseEur: input.baseEur,
    category: input.category,
    ivaRate: input.ivaRate,
    ivaEur: input.ivaEur,
    irpfDeductible: input.irpfDeductible,
    ivaDeductible: input.ivaDeductible,
    description: input.description,
  }, sourceId);
  await mergeEdge(input.tenantId, LABELS.Person, input.tenantId, EDGES.SPENT, LABELS.ExpenseLine, id);
  const year = parseInt(input.date.slice(0, 4), 10);
  const monthNum = parseInt(input.date.slice(5, 7), 10);
  if (Number.isFinite(year) && Number.isFinite(monthNum)) {
    const quarter = Math.min(4, Math.max(1, Math.ceil(monthNum / 3))) as 1|2|3|4;
    const fqId = await upsertFiscalQuarter(input.tenantId, year, quarter);
    await mergeEdge(input.tenantId, LABELS.ExpenseLine, id, EDGES.IN_PERIOD, LABELS.FiscalQuarter, fqId);
  }
  if (input.counterpartyId) {
    await mergeEdge(input.tenantId, LABELS.ExpenseLine, id, EDGES.PAID_TO, LABELS.Counterparty, input.counterpartyId);
  }
  return id;
}

// ---------------------------------------------------------------------------
// Obligations — unified across all systems
// ---------------------------------------------------------------------------

export interface ObligationInput {
  tenantId:       string;
  kind:           ObligationKind;
  code:           string;
  period?:        string;
  dueDate:        string;
  severity:       'soft' | 'warn' | 'bad';
  status:         'pending' | 'fulfilled' | 'overdue' | 'cancelled';
  inclusionGrade: 'confirmed' | 'candidate';
  appliesBecauseRegimeId?: string;
  appliesBecauseKinds?: string[];   // 'autonomo', 'beckham', 'has-eu-intracom', …
}

export async function upsertObligation(input: ObligationInput, sourceId?: string): Promise<string> {
  const id = `${input.tenantId}:obl:${input.kind}:${input.code}:${input.period ?? 'oneshot'}`;
  await mergeNode(input.tenantId, LABELS.Obligation, id, {
    kind: input.kind,
    code: input.code,
    period: input.period,
    dueDate: input.dueDate,
    severity: input.severity,
    status: input.status,
    inclusionGrade: input.inclusionGrade,
    appliesBecauseKinds: input.appliesBecauseKinds,
  }, sourceId);
  await mergeEdge(input.tenantId, LABELS.Person, input.tenantId, EDGES.HAS_OBLIGATION, LABELS.Obligation, id);
  // Tie to the relevant FiscalQuarter when period is YYYYQN
  if (input.period && /^\d{4}Q[1-4]$/.test(input.period)) {
    const year = parseInt(input.period.slice(0, 4), 10);
    const quarter = parseInt(input.period.slice(5), 10) as 1|2|3|4;
    const fqId = await upsertFiscalQuarter(input.tenantId, year, quarter);
    await mergeEdge(input.tenantId, LABELS.FiscalQuarter, fqId, EDGES.HAS_OBLIGATION, LABELS.Obligation, id);
  } else if (input.period && /^\d{4}$/.test(input.period)) {
    const year = parseInt(input.period, 10);
    const fyId = await upsertFiscalYear(input.tenantId, year);
    await mergeEdge(input.tenantId, LABELS.FiscalYear, fyId, EDGES.HAS_OBLIGATION, LABELS.Obligation, id);
  }
  if (input.appliesBecauseRegimeId) {
    await mergeEdge(input.tenantId, LABELS.Obligation, id, EDGES.APPLIES_BECAUSE_OF, LABELS.TaxRegime, input.appliesBecauseRegimeId);
  }
  return id;
}

// ---------------------------------------------------------------------------
// Filings & records
// ---------------------------------------------------------------------------

export interface FilingInput {
  tenantId:   string;
  modeloCode: string;
  period:     string;
  presentedAt: string;
  csvAcuse:   string;
  amountEur?: number;
  paidAt?:    string;
  fulfillsObligationId?: string;
}

export async function upsertFiling(input: FilingInput, sourceId?: string): Promise<string> {
  const id = `${input.tenantId}:filing:${input.modeloCode}:${input.period}`;
  await mergeNode(input.tenantId, LABELS.Filing, id, {
    modeloCode: input.modeloCode,
    period: input.period,
    presentedAt: input.presentedAt,
    csvAcuse: input.csvAcuse,
    amountEur: input.amountEur,
    paidAt: input.paidAt,
  }, sourceId);
  if (input.fulfillsObligationId) {
    await mergeEdge(input.tenantId, LABELS.Filing, id, EDGES.FULFILLS, LABELS.Obligation, input.fulfillsObligationId);
  }
  return id;
}

// ---------------------------------------------------------------------------
// Notifications — unified inbox
// ---------------------------------------------------------------------------

export async function upsertNotification(
  tenantId: string,
  source: string,
  externalId: string,
  date: string,
  subject: string,
  status: 'unread' | 'read' | 'expired',
  deadline?: string,
  bodySnippet?: string,
  sourceId?: string,
): Promise<string> {
  const id = `${tenantId}:notif:${source}:${externalId}`;
  await mergeNode(tenantId, LABELS.Notification, id, {
    source, date, subject, status, deadline, bodySnippet,
  }, sourceId);
  await mergeEdge(tenantId, LABELS.Person, tenantId, EDGES.RECEIVED_NOTIFICATION, LABELS.Notification, id);
  return id;
}

// ---------------------------------------------------------------------------
// Inference & decisions
// ---------------------------------------------------------------------------

export async function upsertEligibilitySignal(
  tenantId: string,
  regime: RegimeKind,
  signalCode: string,
  status: string,
  confidence: string,
  finding: string,
  sourceId?: string,
): Promise<string> {
  const id = `${tenantId}:elig:${regime}:${signalCode}`;
  await mergeNode(tenantId, LABELS.EligibilitySignal, id, { regime, signalCode, status, confidence, finding }, sourceId);
  // Hang off Person; specific regime concern is via CONCERNS_REGIME if a regime node exists.
  await mergeEdge(tenantId, LABELS.Person, tenantId, EDGES.SOURCED_FROM /* placeholder */, LABELS.EligibilitySignal, id);
  return id;
}

export async function upsertScenario(
  tenantId: string,
  modeloCode: string,
  period: string,
  slug: string,
  name: string,
  netTaxEur: number,
  feasible: boolean,
  obligationId?: string,
  sourceId?: string,
): Promise<string> {
  const id = `${tenantId}:scn:${modeloCode}:${period}:${slug}`;
  await mergeNode(tenantId, LABELS.Scenario, id, { modeloCode, period, name, netTaxEur, feasible }, sourceId);
  if (obligationId) {
    await mergeEdge(tenantId, LABELS.Scenario, id, EDGES.VARIES_OBLIGATION, LABELS.Obligation, obligationId);
  }
  return id;
}

// ---------------------------------------------------------------------------
// Spain Tax KB shadow refs — links a per-tenant fact to its canonical rule
// in the shared spain_tax_corpus graph. Pass the kbId returned by searchKb().
// ---------------------------------------------------------------------------

export interface KbRuleRefInput {
  tenantId: string;
  corpus:   string;
  kbId:     string;
  label:    string;
  title:    string;
  snippet?: string;
}

export async function upsertKbRuleRef(input: KbRuleRefInput, sourceId?: string): Promise<string> {
  const id = `${input.tenantId}:kbref:${input.corpus}:${input.kbId}`;
  await mergeNode(input.tenantId, LABELS.KbRuleRef, id, {
    corpus: input.corpus,
    kbId: input.kbId,
    label: input.label,
    title: input.title,
    snippet: input.snippet,
  }, sourceId);
  return id;
}

/** Link any entity to a KB rule via DEFINED_BY edge. */
export async function linkDefinedBy(
  tenantId: string,
  entityLabel: string,
  entityId: string,
  kbRefId: string,
): Promise<void> {
  await mergeEdge(tenantId, entityLabel, entityId, EDGES.DEFINED_BY, LABELS.KbRuleRef, kbRefId);
}

/** Link any inference / signal to a KB rule via GROUNDED_IN edge. */
export async function linkGroundedIn(
  tenantId: string,
  entityLabel: string,
  entityId: string,
  kbRefId: string,
): Promise<void> {
  await mergeEdge(tenantId, entityLabel, entityId, EDGES.GROUNDED_IN, LABELS.KbRuleRef, kbRefId);
}

// ---------------------------------------------------------------------------
// Read helper — count current entities (for diagnostics in build graph)
// ---------------------------------------------------------------------------

export async function entityCountsByLabel(tenantId: string): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const label of Object.values(LABELS)) {
    try {
      const rows = await graphQuery<any>(
        tenantId,
        `MATCH (n:${label}) RETURN count(n) AS c`,
      );
      counts[label] = Number(rows?.[0]?.c ?? rows?.[0]?.[0] ?? 0);
    } catch { counts[label] = 0; }
  }
  return counts;
}
