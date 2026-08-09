/**
 * Generic, config-driven gov-portal login LangGraph.
 *
 * One StateGraph reads a PortalConfig and runs the matching auth flow:
 *
 *   load_cert
 *     ↓
 *   navigate_entry            ← entryUrl with cert injected on configured origins
 *     ↓
 *   if config.authStrategy === 'clave-saml' OR detected Cl@ve redirect:
 *     handle_clave_saml       ← click cert tile, follow SAML POST chain
 *     ↓
 *   probe_landing_markers     ← positive/negative substring tests on captured HTML+text
 *     ↓
 *   pull_data_endpoints       ← navigate to each configured data URL (fail-soft)
 *     ↓
 *   persist_source + entities
 *     ↓
 *   render_result
 *
 * Adding a new portal = adding a config block to portals.ts. No new graph file.
 */

import { StateGraph, Annotation, START, END } from '@langchain/langgraph';

import { certBrowserFetch } from './cert-browser.js';
import { recordLoginSource, buildLoginSummary } from './primitives.js';
import { personsCol } from '../db/mongo.js';
import {
  upsertNotification,
  upsertVehicle,
  upsertDrivingLicense,
  upsertMulta,
  upsertCotizationRegime,
  upsertResidencePermit,
  upsertEmpadronamiento,
} from '../ontology/writer.js';
import type { PortalConfig } from './portals.js';
import type { LoginInput, LoginResult, CapturedPage } from './types.js';

interface GraphInput extends LoginInput {
  config: PortalConfig;
}

const State = Annotation.Root({
  input:      Annotation<GraphInput>({ default: () => ({} as any), reducer: (_, v) => v }),
  certSerial: Annotation<string | undefined>({ default: () => undefined, reducer: (_, v) => v }),
  entryPages: Annotation<CapturedPage[]>({ default: () => [], reducer: (_, v) => v }),
  dataPages:  Annotation<CapturedPage[]>({ default: () => [], reducer: (_, v) => v }),
  authenticated: Annotation<boolean>({ default: () => false, reducer: (_, v) => v }),
  /** The tenant's own NIF/NIE — the only marker a public page cannot contain. */
  ownNif: Annotation<string>({ default: () => '', reducer: (_, v) => v }),
  result:     Annotation<LoginResult | null>({ default: () => null, reducer: (_, v) => v }),
});
type S = typeof State.State;
type U = Partial<S>;

// ---------------------------------------------------------------------------
// Node 1 — load cert serial (for provenance)
// ---------------------------------------------------------------------------

async function load_cert(s: S): Promise<U> {
  const col = await personsCol();
  const p: any = await col.findOne(
    { tenantId: s.input.tenantId },
    { projection: { _id: 0, certIdentity: 1, personId: 1 } },
  );
  // personId is the NIF/NIE the certificate identified them by.
  return { certSerial: p?.certIdentity?.certSerial, ownNif: String(p?.personId ?? '').toUpperCase() };
}

// ---------------------------------------------------------------------------
// Node 2 — navigate to entry URL with cert injected. For Cl@ve-SAML portals
//          we ALSO bake in a post-load action that clicks the "Certificado"
//          tile on the Cl@ve gateway when we land there.
// ---------------------------------------------------------------------------

async function navigate_entry(s: S): Promise<U> {
  const cfg = s.input.config;
  // Fetch entry + data endpoints in ONE browser context so session cookies
  // persist across pages. A fresh `certBrowserFetch` call spins a new context
  // with no cookies, which is why /notificaciones-pendientes bounced back to
  // /es/public after auth succeeded.
  const dataUrls = (cfg.dataEndpoints ?? []).map((e) => e.url);
  const allUrls  = [cfg.entryUrl, ...dataUrls];
  const allPages = await certBrowserFetch({
    tenantId: s.input.tenantId,
    certOrigins: cfg.certOrigins,
    urls: allUrls,
    networkIdleMs: 10_000,
    // authFlow only matches the entry URL — subsequent URLs reuse the session.
    authFlow: cfg.authFlow,
    authFlowMaxSteps: 8,
    postLoadAction: !cfg.authFlow && (cfg.authStrategy === 'clave-saml' || cfg.authStrategy === 'hybrid')
      ? { [cfg.entryUrl]: async (page: any) => clickClaveCertTile(page, cfg) }
      : undefined,
    certAcceptedDetector: (finalUrl, html) => detectAuthenticatedProven(finalUrl, html, cfg, s.ownNif),
  }).catch((err: any) => {
    /**
     * This used to be `.catch(() => [])`, which threw away the only evidence
     * there was.
     *
     * Everything that can go wrong BEFORE a page is opened lands here: no warm
     * certificate in the session store, a P12 the context refuses, Chromium
     * failing to launch. All of it became an empty page list, and an empty page
     * list fell through buildLoginSummary to "the portal did not accept the
     * certificate" — a sentence about a portal that was never contacted. The
     * user was told their certificate had been refused when the run never
     * started, and nothing was logged either.
     *
     * Now the reason is kept and surfaced as a synthetic page, so the summary
     * can say what actually happened and the log names it.
     */
    const reason = String(err?.message ?? err).split('\n')[0].slice(0, 300);
    console.log(`[login/${cfg.system}] cert fetch threw before any page was opened :: ${reason}`);
    return [{
      url: cfg.entryUrl, finalUrl: cfg.entryUrl, status: 0, ok: false, title: '',
      certAccepted: false, htmlExcerpt: '', links: [], text: '', durationMs: 0,
      error: `never started: ${reason}`,
    }] as CapturedPage[];
  });

  const entryPages = allPages.slice(0, 1);
  const dataPages  = allPages.slice(1);
  const authenticated = entryPages.some((p) => p.certAccepted);
  return { entryPages, dataPages, authenticated };
}

// ---------------------------------------------------------------------------
// Cl@ve SAML — when the entry URL redirects to clave.gob.es, click the
// "DNIe / Certificado electrónico" tile so the SAML round-trip can complete.
// Each portal sets its own claveCertTileSelector — we try the configured one
// first then fall back to common patterns.
// ---------------------------------------------------------------------------

async function clickClaveCertTile(page: any, cfg: PortalConfig): Promise<void> {
  const url = page.url();
  if (!/clave\.gob\.es/i.test(url)) return;  // not on Cl@ve, nothing to click

  const tried: string[] = [];
  const candidates = [
    cfg.claveCertTileSelector,
    'a[href*="afirma"]',
    'a[href*="ClaveAfirma"]',
    'button:has-text("Certificado")',
    'a:has-text("Certificado")',
    'a:has-text("DNIe")',
    '[id*="cert"]',
  ].filter((s): s is string => !!s);

  for (const sel of candidates) {
    try {
      const el = await page.$(sel);
      if (el) {
        tried.push(sel);
        await el.click({ timeout: 4_000 });
        await page.waitForLoadState('networkidle', { timeout: 8_000 }).catch(() => {});
        return;
      }
    } catch { /* try next */ }
  }
  // If no tile clicked, the page may already be auto-routing via SAMLRequest
  // POST — just settle and let navigate_entry capture the final state.
}

// ---------------------------------------------------------------------------
// Authentication detection — POSITIVE markers required, NEGATIVE markers
// must be absent. Replaces the prior "200 + no Cl@ve" heuristic that
// produced false positives on public homepages.
// ---------------------------------------------------------------------------

/**
 * IDENTITY PROOF, applied to every portal.
 *
 * The marker sets below are words: "Cerrar sesión", "Notificaciones
 * Pendientes", "Mis expedientes". All of them appear on PUBLIC pages that
 * describe the service, so markers alone declared sessions that did not
 * exist — observed on DEHú, where two identical runs disagreed and the
 * optimistic one was written to the profile and rendered to the user as an
 * empty inbox.
 *
 * A page that is genuinely yours contains YOUR identifier. A public one
 * cannot. So when the tenant's NIF is known it is required; when it is not
 * known we fall back to markers alone and the caller is expected to treat the
 * result as weaker. This lives here rather than in one portal's fetcher
 * because Mercurio, Importass and Carpeta authenticate the same way and can
 * fail the same way.
 */
function detectAuthenticated(finalUrl: string, html: string, cfg: PortalConfig, ownNif = ''): boolean {
  // Negative markers — if any matches, NOT authenticated.
  if (cfg.landingMarkers.textRxNone) {
    for (const rx of cfg.landingMarkers.textRxNone) {
      if (rx.test(html)) return false;
    }
  }
  // Positive — at least one textRxAny must hit.
  const positives = cfg.landingMarkers.textRxAny;
  for (const rx of positives) {
    if (rx.test(html)) return true;
  }
  // No positive marker found → not authenticated.
  return false;
}

/** Markers matched AND the page proves whose it is. */
function detectAuthenticatedProven(finalUrl: string, html: string, cfg: PortalConfig, ownNif: string): boolean {
  if (!detectAuthenticated(finalUrl, html, cfg)) return false;
  if (!ownNif) return true;                       // unknown identity → markers only
  return html.toUpperCase().includes(ownNif);
}

// ---------------------------------------------------------------------------
// Node 3 — pull data endpoints once auth is established
// ---------------------------------------------------------------------------

async function pull_data_endpoints(s: S): Promise<U> {
  // No-op — data endpoints are now fetched in the same session as the entry
  // URL inside navigate_entry so session cookies persist. This node remains
  // in the graph for back-compat; if a portal ever needs a separate session
  // (e.g. cert vs Cl@ve dual auth), wire it here.
  return {};
}

// ---------------------------------------------------------------------------
// Node 4 — persist :Source + build result
// ---------------------------------------------------------------------------

async function persist_and_render(s: S): Promise<U> {
  const cfg = s.input.config;
  const allPages = [...s.entryPages, ...s.dataPages];
  const sourceId = await recordLoginSource(s.input.tenantId, cfg.system, allPages, s.authenticated, s.certSerial);

  // Per-portal entity extraction + persistence.
  let extracted: Record<string, unknown> = {};
  if (s.authenticated && cfg.extractEntities) {
    try {
      const entities = cfg.extractEntities(allPages);
      extracted = entities as Record<string, unknown>;
      const tid = s.input.tenantId;
      if (entities.notifications) {
        for (const n of entities.notifications) {
          await upsertNotification(tid, cfg.system as any, n.id, n.date, n.subject, 'unread', n.deadline, undefined, sourceId);
        }
      }
      if (entities.vehicles) {
        for (const v of entities.vehicles) {
          await upsertVehicle(tid, v.matricula, v.make, v.model, undefined, v.itvExpires, sourceId);
        }
      }
      if (entities.drivingLicense) {
        await upsertDrivingLicense(tid, entities.drivingLicense.type, entities.drivingLicense.expires, entities.drivingLicense.points, sourceId);
      }
      if (entities.multas) {
        for (const m of entities.multas) {
          await upsertMulta(tid, m.source, m.expediente, m.amountEur, m.date, 'pending', undefined, m.description, sourceId);
        }
      }
      if (entities.cotization) {
        await upsertCotizationRegime(tid, entities.cotization.kind, new Date().toISOString().slice(0, 10), undefined, entities.cotization.baseEur, entities.cotization.monthlyEur, sourceId);
      }
      if (entities.permit) {
        const from = new Date().toISOString().slice(0, 10);
        await upsertResidencePermit(tid, entities.permit.kind, entities.permit.number ?? 'unknown', from, entities.permit.expires, sourceId);
      }
      if (entities.empadronamiento) {
        await upsertEmpadronamiento(tid, entities.empadronamiento.city, new Date().toISOString().slice(0, 10), undefined, 'current', sourceId);
      }
    } catch (err) {
      console.warn(`[generic-login] extractor failed for ${cfg.system}:`, (err as any)?.message ?? err);
    }
  }

  const { summary, notes } = buildLoginSummary(cfg.system, allPages);
  const entityCounts = Object.entries(extracted)
    .map(([k, v]) => `${k}:${Array.isArray(v) ? v.length : v ? 1 : 0}`)
    .filter((s) => !s.endsWith(':0'))
    .join(',');
  const result: LoginResult = {
    system: cfg.system,
    tenantId: s.input.tenantId,
    authenticated: s.authenticated,
    requiresClave: !s.authenticated && allPages.length > 0,
    pages: allPages,
    extracted,
    sourceId,
    summary,
    notes: [
      ...notes,
      `${cfg.system}_strategy:${cfg.authStrategy}`,
      `${cfg.system}_pages_captured:${allPages.length}`,
      ...(entityCounts ? [`${cfg.system}_entities:${entityCounts}`] : []),
    ],
  };
  return { result };
}

// ---------------------------------------------------------------------------
// Graph wiring
// ---------------------------------------------------------------------------

export function buildGenericLoginGraph() {
  const g = new StateGraph(State)
    .addNode('load_cert',           load_cert)
    .addNode('navigate_entry',      navigate_entry)
    .addNode('pull_data_endpoints', pull_data_endpoints)
    .addNode('persist_and_render',  persist_and_render);
  g.addEdge(START,                    'load_cert');
  g.addEdge('load_cert',              'navigate_entry');
  g.addEdge('navigate_entry',         'pull_data_endpoints');
  g.addEdge('pull_data_endpoints',    'persist_and_render');
  g.addEdge('persist_and_render',     END);
  return g.compile();
}

export async function runGenericLogin(input: GraphInput): Promise<LoginResult> {
  const graph = buildGenericLoginGraph();
  const final = await graph.invoke({ input });
  if (!final.result) throw new Error(`Login produced no result for ${input.config.system}`);
  return final.result;
}

/** Test-only surface. These two decide whether a session is real, which is the
 *  one thing in this file that must not regress silently. */
export const __testables = { detectAuthenticated, detectAuthenticatedProven };
