/**
 * Cert-login LangGraph.
 *
 * Eight nodes, single linear path with early-exit on hard failures:
 *
 *   parse_p12  →  verify_chain  →  extract_identity  →  check_validity
 *        ↓             ↓                  ↓                   ↓
 *      ERROR         ERROR              ERROR               ERROR
 *
 *   …  →  ocsp_check  →  sede_ping  →  persist  →  establish_session  →  END
 *             ↓             (soft)        ↓               ↓
 *           ERROR             …         ERROR           ERROR
 *
 * Each node pushes one `LoginEvent` onto state.events. The HTTP route
 * streams events to the browser as Server-Sent Events.
 *
 * The graph never persists checkpoints — it's a single short-lived run per
 * HTTP upload. State lives only in-memory during the request.
 */

import { StateGraph, Annotation, START, END } from '@langchain/langgraph';
import forge from 'node-forge';

import { parsePkcs12, extractIdentity, ParseError, type ParsedP12, type CertIdentity } from './parse.js';
import { caStore, trustedRoots } from './trust-store.js';
import { checkOcsp, type OcspResult } from './ocsp.js';
import { sedePing, type PingResult } from './sede-ping.js';
import { putSessionCert } from './session-cert-store.js';
import { upsertCert, findCertByNif, type StoredCert } from '../db/certs.js';
import { personsCol } from '../db/mongo.js';
import { getOrCreateTenant, getTenant, setOnboardingStatus } from '../tenant.js';
import { provisionAgents } from '../../agents/provisioner.js';

// ---------------------------------------------------------------------------
// Event log — streamed to the browser as it grows
// ---------------------------------------------------------------------------

export type LoginNodeName =
  | 'parse_p12'
  | 'verify_chain'
  | 'extract_identity'
  | 'check_validity'
  | 'ocsp_check'
  | 'sede_ping'
  | 'persist'
  | 'establish_session';

export type LoginEventStatus = 'started' | 'ok' | 'warning' | 'error';

export interface LoginEvent {
  ts:      string;            // ISO8601
  node:    LoginNodeName;
  status:  LoginEventStatus;
  message: string;
  /** Free-form details — payload depends on node. Excludes secrets. */
  detail?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const State = Annotation.Root({
  // Inputs
  p12Buffer:  Annotation<Buffer>({ default: () => Buffer.alloc(0),  reducer: (_, v) => v }),
  passphrase: Annotation<string>({ default: () => '',               reducer: (_, v) => v }),

  // Intermediate (in-memory only, never persisted)
  parsed:   Annotation<ParsedP12   | null>({ default: () => null, reducer: (_, v) => v }),
  identity: Annotation<CertIdentity | null>({ default: () => null, reducer: (_, v) => v }),
  ocsp:     Annotation<OcspResult  | null>({ default: () => null, reducer: (_, v) => v }),
  ping:     Annotation<PingResult  | null>({ default: () => null, reducer: (_, v) => v }),

  trustedRootFp: Annotation<string | null>({ default: () => null, reducer: (_, v) => v }),

  // Outputs
  tenantId:   Annotation<string | null>({ default: () => null, reducer: (_, v) => v }),
  personId:   Annotation<string | null>({ default: () => null, reducer: (_, v) => v }),
  sessionUser: Annotation<{ tenantId: string; personId: string; name: string; email: string; nif: string; certSerial: string } | null>({
    default: () => null, reducer: (_, v) => v,
  }),

  // Control / log
  events: Annotation<LoginEvent[]>({
    default: () => [],
    reducer: (curr, next) => [...curr, ...next],
  }),
  failedAt: Annotation<LoginNodeName | null>({ default: () => null, reducer: (_, v) => v }),
});

type LoginState = typeof State.State;
type Update = Partial<LoginState>;

// ---------------------------------------------------------------------------
// Node helpers
// ---------------------------------------------------------------------------

function event(node: LoginNodeName, status: LoginEventStatus, message: string, detail?: Record<string, unknown>): LoginEvent {
  return { ts: new Date().toISOString(), node, status, message, detail };
}

function fail(node: LoginNodeName, message: string, detail?: Record<string, unknown>): Update {
  return {
    failedAt: node,
    events: [event(node, 'error', message, detail)],
  };
}

// ---------------------------------------------------------------------------
// Nodes
// ---------------------------------------------------------------------------

async function parse_p12(s: LoginState): Promise<Update> {
  if (!s.p12Buffer || s.p12Buffer.length === 0) {
    return fail('parse_p12', 'No P12 file uploaded');
  }
  try {
    const parsed = parsePkcs12(s.p12Buffer, s.passphrase);
    return {
      parsed,
      events: [event('parse_p12', 'ok', `Parsed P12 (chain length ${parsed.chain.length})`)],
    };
  } catch (err) {
    if (err instanceof ParseError) {
      const human: Record<string, string> = {
        WRONG_PASSPHRASE: 'Wrong passphrase — the P12 could not be unlocked',
        CORRUPT_P12:      'P12 file is corrupted or not a valid PKCS#12 container',
        NO_KEY:           'P12 contains no private key',
        NO_CERT:          'P12 contains no certificate',
        MULTIPLE_KEYS:    'P12 contains multiple private keys — not supported',
      };
      return fail('parse_p12', human[err.code] ?? err.message, { code: err.code });
    }
    return fail('parse_p12', `Unexpected error: ${String((err as Error)?.message ?? err)}`);
  }
}

async function verify_chain(s: LoginState): Promise<Update> {
  const parsed = s.parsed;
  if (!parsed) return fail('verify_chain', 'Internal: no parsed P12 in state');
  const store = caStore();
  try {
    // forge's verifyCertificateChain wants the chain in leaf→root order.
    // If the P12 only includes the leaf, forge will fail because it cannot
    // find the issuer. That's the correct behaviour — surface it cleanly.
    forge.pki.verifyCertificateChain(store, parsed.chain);
  } catch (err: any) {
    return fail('verify_chain', `Chain does not validate against any trusted Spanish CA root: ${String(err?.message ?? err)}`, {
      chainLength: parsed.chain.length,
      issuers: parsed.chain.map((c) => String(c.issuer.getField('CN')?.value ?? '?')),
      trustedRoots: trustedRoots().map((r) => r.commonName),
    });
  }
  // Identify which root we anchored to.
  const rootCert = parsed.chain[parsed.chain.length - 1];
  const root = trustedRoots().find((r) =>
    r.cert.subject.hash === rootCert.subject.hash ||
    r.cert.subject.hash === rootCert.issuer.hash,
  );
  return {
    trustedRootFp: root?.fingerprint ?? null,
    events: [event('verify_chain', 'ok', `Chain verifies against ${root?.commonName ?? 'an unknown root'}`, {
      anchoredTo: root?.commonName ?? null,
    })],
  };
}

async function extract_identity_node(s: LoginState): Promise<Update> {
  const parsed = s.parsed;
  if (!parsed) return fail('extract_identity', 'Internal: no parsed P12 in state');
  try {
    const id = extractIdentity(parsed.cert);
    return {
      identity: id,
      events: [event('extract_identity', 'ok', `Identified ${id.fullName} (${id.nif})`, {
        nif:        id.nif,
        fullName:   id.fullName,
        issuerCN:   id.issuerCN,
        certSerial: id.certSerial,
      })],
    };
  } catch (err) {
    const msg = err instanceof ParseError ? err.message : String((err as Error)?.message ?? err);
    return fail('extract_identity', `Could not extract NIF from certificate: ${msg}`);
  }
}

async function check_validity(s: LoginState): Promise<Update> {
  const id = s.identity;
  if (!id) return fail('check_validity', 'Internal: no identity in state');
  const now = new Date();
  if (now < id.notBefore) {
    return fail('check_validity', `Certificate is not yet valid (notBefore: ${id.notBefore.toISOString()})`);
  }
  if (now > id.notAfter) {
    return fail('check_validity', `Certificate expired on ${id.notAfter.toISOString()}`);
  }
  const daysLeft = Math.floor((id.notAfter.getTime() - now.getTime()) / 86_400_000);
  return {
    events: [event('check_validity', 'ok', `Certificate valid (${daysLeft} days remaining)`, { daysLeft })],
  };
}

async function ocsp_check(s: LoginState): Promise<Update> {
  const parsed = s.parsed;
  if (!parsed) return fail('ocsp_check', 'Internal: no parsed P12 in state');
  if (parsed.chain.length < 2) {
    return fail('ocsp_check', 'Cannot run OCSP — P12 did not include the issuing sub-CA. Re-export the P12 with the full chain.');
  }
  const issuer = parsed.chain[1];
  const result = await checkOcsp(parsed.cert, issuer);
  if (result.status === 'revoked') {
    return fail('ocsp_check', `Certificate is REVOKED (since ${result.revokedAt?.toISOString() ?? 'unknown'})`, {
      revokedAt: result.revokedAt?.toISOString(),
      responderUrl: result.responderUrl,
    });
  }
  if (result.status === 'good') {
    return {
      ocsp: result,
      events: [event('ocsp_check', 'ok', 'Certificate is not revoked', { responderUrl: result.responderUrl })],
    };
  }
  if (result.status === 'unknown' || result.status === 'no-responder') {
    return {
      ocsp: result,
      events: [event('ocsp_check', 'warning', `OCSP status: ${result.status}`, {
        responderUrl: result.responderUrl,
        reason: result.errorReason,
      })],
    };
  }
  // status === 'error' — surface as warning, continue (DEHU portal will reject on next call if there's a real problem).
  return {
    ocsp: result,
    events: [event('ocsp_check', 'warning', `OCSP responder error (${result.errorReason ?? 'unknown'}); continuing`, {
      responderUrl: result.responderUrl,
    })],
  };
}

async function sede_ping_node(s: LoginState): Promise<Update> {
  const parsed = s.parsed;
  if (!parsed) return fail('sede_ping', 'Internal: no parsed P12 in state');
  const result = await sedePing(parsed.certPem, parsed.privateKeyPem);
  if (result.ok) {
    return {
      ping: result,
      events: [event('sede_ping', 'ok', `Cert authenticates against sede (HTTP ${result.status})`, { status: result.status })],
    };
  }
  // soft-fail
  return {
    ping: result,
    events: [event('sede_ping', 'warning', `Live sede probe failed (${result.message}); continuing`, { reason: result.message })],
  };
}

async function persist(s: LoginState): Promise<Update> {
  const parsed = s.parsed;
  const id     = s.identity;
  if (!parsed || !id) return fail('persist', 'Internal: missing parsed cert or identity');

  // Tenant resolution: existing cert for this NIF → reuse tenant; else mint
  // new through the central getOrCreateTenant path (consistent defaults,
  // logging, FalkorDB DB setup if any).
  const existing = await findCertByNif(id.nif);
  const placeholderEmail = `${id.nif.toLowerCase()}@sede.local`;
  const tenant = existing
    ? { tenantId: existing.tenantId, personId: id.nif }
    : await getOrCreateTenant({
        personId:     id.nif,
        name:         id.fullName,
        primaryEmail: placeholderEmail,
        provider:     'cert',
      });
  const tenantId = tenant.tenantId;

  // Re-export the whole PKCS#12 (not just the key) under a fixed server-known
  // passphrase, so downstream consumers — the AEAT mTLS client and the
  // cert-injected browser — never need the user's own passphrase. We do NOT
  // store the user's passphrase anywhere.
  //
  // The re-exported blob is held in memory for the session ONLY. It is not
  // sealed into Mongo any more: see session-cert-store.ts for the reasoning
  // and, importantly, for what that costs (no unattended background refresh).
  const SERVER_P12_PASSPHRASE = 'sede-internal';
  const reExported = forge.pkcs12.toPkcs12Asn1(
    // node-forge's d.ts narrows this to PrivateKey<RSA>, but the runtime
    // accepts the generic forge.pki.PrivateKey union we hold in state.
    parsed.privateKey as forge.pki.rsa.PrivateKey,
    parsed.chain,
    SERVER_P12_PASSPHRASE,
    { algorithm: '3des' },
  );
  const reExportedDer = forge.asn1.toDer(reExported).getBytes();
  putSessionCert(tenantId, {
    nif:      id.nif,
    der:      Buffer.from(reExportedDer, 'binary'),
    notAfter: id.notAfter,
    loadedAt: new Date(),
  });

  const now = new Date();
  const stored: StoredCert = {
    nif:           id.nif,
    tenantId,
    fullName:      id.fullName,
    certSerial:    id.certSerial,
    issuerCN:      id.issuerCN,
    notBefore:     id.notBefore,
    notAfter:      id.notAfter,
    trustedRootFp: s.trustedRootFp ?? 'unknown',
    ocspStatus:    s.ocsp?.status === 'good' ? 'good' : s.ocsp?.status === 'no-responder' ? 'no-responder' : 'unknown',
    sedePingOk:    s.ping?.ok ?? false,
    uploadedAt:    existing?.uploadedAt ?? now,
    lastVerifiedAt: now,
  };
  await upsertCert(stored);

  // On cert renewal (existing user), refresh the Person's display name to
  // match the new cert in case the user's official name was updated.
  // In both cases (new + renewal), stamp certIdentity so the eligibility
  // dashboard can read issuer / validity without a fresh upload.
  const persons = await personsCol();
  await persons.updateOne(
    { tenantId },
    {
      $set: {
        ...(existing ? { name: id.fullName, primaryEmail: placeholderEmail } : {}),
        certIdentity: {
          fullName:   id.fullName,
          issuerCN:   id.issuerCN,
          notBefore:  id.notBefore,
          notAfter:   id.notAfter,
          certSerial: id.certSerial,
        },
        updatedAt: now,
      },
    },
  );

  // Cert-auth tenants skip the corporate "org name + industry" wizard —
  // the cert IS the verified identity; for autónomos / personal users that
  // form was always corporate-speak that doesn't fit. Flip to active so
  // the dashboard loads directly. Provision the Sede agent inventory
  // (Command + DEHU/AEAT/Seg Social/DGT/Ajuntament stubs) so the sidebar
  // reflects "every system is an agent" from the moment the user signs in.
  try {
    await setOnboardingStatus(tenantId, 'active');
    const tenantDoc = await getTenant(tenantId);
    if (tenantDoc) await provisionAgents(tenantDoc);
  } catch (err: any) {
    // Non-fatal: dashboard will still load; agents will be empty until next login.
    console.warn(`[cert-login/persist] provisioning skipped: ${String(err?.message ?? err)}`);
  }

  // Seed the consolidated profile doc — identity dimension. The other
  // dimensions (fiscal / sources) get populated by the per-system download
  // + inference LangGraphs that fire next.
  try {
    const { updateProfileSection } = await import('../profile/profile.js');
    await updateProfileSection(tenantId, 'identity', {
      nif:           id.nif,
      fullName:      id.fullName,
      primaryEmail:  placeholderEmail,
      certIdentity: {
        issuerCN:    id.issuerCN,
        notBefore:   id.notBefore,
        notAfter:    id.notAfter,
        certSerial:  id.certSerial,
      },
    });
  } catch (err: any) {
    console.warn(`[cert-login/persist] profile.identity skipped: ${String(err?.message ?? err)}`);
  }

  // Fire the per-login profile refresh in the background. Visas / fiscal
  // addresses / regimes change — every login re-runs every inference
  // LangGraph against the current data, plus (when drivers exist) the
  // cert-auth download graphs. Fire-and-forget so login latency stays low;
  // the dashboard subscribes to the same profile doc via /api/profile.
  try {
    const { runFullProfileRefresh } = await import('../profile/refresh.js');
    runFullProfileRefresh(tenantId).catch((err: any) => {
      console.warn(`[cert-login/persist] background profile refresh failed: ${String(err?.message ?? err)}`);
    });
  } catch (err: any) {
    console.warn(`[cert-login/persist] profile refresh trigger skipped: ${String(err?.message ?? err)}`);
  }

  return {
    tenantId,
    personId: id.nif,
    events: [event('persist', 'ok', existing ? 'Cert renewed in storage' : 'Cert stored (new account)', {
      tenantId,
      isNewAccount: !existing,
    })],
  };
}

async function establish_session(s: LoginState): Promise<Update> {
  const id = s.identity;
  if (!id || !s.tenantId || !s.personId) return fail('establish_session', 'Internal: missing identity/tenant');
  return {
    sessionUser: {
      tenantId:   s.tenantId,
      personId:   s.personId,
      name:       id.fullName,
      email:      `${id.nif.toLowerCase()}@sede.local`,
      nif:        id.nif,
      certSerial: id.certSerial,
    },
    events: [event('establish_session', 'ok', 'Session ready')],
  };
}

// ---------------------------------------------------------------------------
// Graph wiring
// ---------------------------------------------------------------------------

function nextOrEnd(state: LoginState, next: LoginNodeName): LoginNodeName | typeof END {
  return state.failedAt ? END : next;
}

export function buildCertLoginGraph() {
  const g = new StateGraph(State)
    .addNode('parse_p12',         parse_p12)
    .addNode('verify_chain',      verify_chain)
    .addNode('extract_identity',  extract_identity_node)
    .addNode('check_validity',    check_validity)
    .addNode('ocsp_check',        ocsp_check)
    .addNode('sede_ping',         sede_ping_node)
    .addNode('persist',           persist)
    .addNode('establish_session', establish_session);

  g.addEdge(START, 'parse_p12');
  g.addConditionalEdges('parse_p12',         (s) => nextOrEnd(s, 'verify_chain'));
  g.addConditionalEdges('verify_chain',      (s) => nextOrEnd(s, 'extract_identity'));
  g.addConditionalEdges('extract_identity',  (s) => nextOrEnd(s, 'check_validity'));
  g.addConditionalEdges('check_validity',    (s) => nextOrEnd(s, 'ocsp_check'));
  g.addConditionalEdges('ocsp_check',        (s) => nextOrEnd(s, 'sede_ping'));
  g.addConditionalEdges('sede_ping',         (s) => nextOrEnd(s, 'persist'));
  g.addConditionalEdges('persist',           (s) => nextOrEnd(s, 'establish_session'));
  g.addEdge('establish_session', END);

  return g.compile();
}

// ---------------------------------------------------------------------------
// Public runner
// ---------------------------------------------------------------------------

export interface RunInput {
  p12Buffer:  Buffer;
  passphrase: string;
}

export interface RunResult {
  ok:           boolean;
  failedAt:     LoginNodeName | null;
  events:       LoginEvent[];
  sessionUser:  LoginState['sessionUser'];
}

/**
 * Stream-friendly runner — yields events as nodes complete, then a final
 * result event.
 */
export async function* runCertLoginStream(input: RunInput): AsyncGenerator<
  { type: 'event'; event: LoginEvent } | { type: 'result'; result: RunResult }
> {
  const graph = buildCertLoginGraph();
  let lastEventCount = 0;
  let finalState: LoginState | null = null;
  for await (const step of await graph.stream(
    { p12Buffer: input.p12Buffer, passphrase: input.passphrase },
    { streamMode: 'values' },
  )) {
    finalState = step as LoginState;
    const newEvents = finalState.events.slice(lastEventCount);
    for (const ev of newEvents) yield { type: 'event', event: ev };
    lastEventCount = finalState.events.length;
  }
  const result: RunResult = {
    ok:          finalState?.failedAt == null && finalState?.sessionUser != null,
    failedAt:    finalState?.failedAt ?? null,
    events:      finalState?.events ?? [],
    sessionUser: finalState?.sessionUser ?? null,
  };
  yield { type: 'result', result };
}
