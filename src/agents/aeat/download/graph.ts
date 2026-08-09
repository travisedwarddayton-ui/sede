/**
 * AEAT cert-auth download — engineered LangGraph (Sede pattern).
 *
 * Nodes (same shape as Beckham eligibility + Calendario):
 *
 *   precheck_driver_enabled  →  load_endpoints  →  cert_login_probe  →
 *   fetch_all_endpoints      →  parse_responses  →  persist_to_graph  →
 *   persist_to_profile       →  render_dashboard
 *
 * What it does:
 *   1. Bails fast if SEDE_AEAT_DRIVER_ENABLED !== 'true' (fail-closed
 *      driver-port pattern — see [[pattern_driver_port_fail_closed]]).
 *   2. Probes sede.agenciatributaria.gob.es with the tenant's cert to
 *      confirm mTLS auth lands and AEAT recognises the cert.
 *   3. Walks the AEAT_ENDPOINTS catalog, fetches each, parses the result.
 *   4. Persists every attempt to db_<tenantId> as :AeatFetchAttempt nodes
 *      (with the parsed payload) so future agents can read AEAT signals
 *      directly from the graph.
 *   5. Updates sources.aeat on the consolidated profile doc — single read
 *      gives the dashboard everything AEAT told us about this user.
 *
 * Honest about scope: parsers are first-pass regex against pages I cannot
 * iterate live against without your cert. When a parser doesn't match,
 * `ok: false` is recorded with the raw 4 KB snippet so we can refine
 * without re-deploying. Once we see real responses, parsers tighten.
 */

import { StateGraph, Annotation, START, END } from '@langchain/langgraph';
import { graphQuery, graphWrite } from '../../../core/db/graph.js';
import { aeatRequest, type AeatRawResponse } from '../../../core/aeat/mtls-client.js';
import { headlessFetch } from '../../../core/aeat/headless-fetch.js';
import { AEAT_ENDPOINTS, type EndpointId, type ParsedEndpointResult } from '../../../core/aeat/endpoints.js';
import { updateProfileSource } from '../../../core/profile/profile.js';
import {
  recordSource,
  upsertAddress,
  upsertIaeActivity,
  upsertNotification,
  upsertObligation,
  upsertEligibilitySignal,
  upsertPerson,
  upsertNationality,
} from '../../../core/ontology/writer.js';
import { extractWithSchema } from '../../../core/extraction/llm-extractor.js';
import { AEAT_EXTRACTION_MAP } from '../../../core/aeat/extraction-schemas.js';
import type { TenantId } from '../../../core/types/branded.js';

// ---------------------------------------------------------------------------
// Inputs / outputs
// ---------------------------------------------------------------------------

export interface AeatDownloadInput {
  tenantId: TenantId;
  /** Override env flag for tests. Default: read SEDE_AEAT_DRIVER_ENABLED. */
  forceEnabled?: boolean;
}

export interface AeatFetchAttempt {
  endpointId:   EndpointId;
  title:        string;
  url:          string;
  status:       number;
  ok:           boolean;
  certAccepted: boolean;
  summary:      string;
  data:         Record<string, unknown>;
  rawSnippet?:  string;
  durationMs:   number;
  fetchedAt:    string;     // ISO
  error?:       string;
}

export type ChartSpec =
  | { type: 'kpi';   title: string; subtitle?: string; unit?: string; value: number }
  | { type: 'table'; title: string; subtitle?: string; columns: string[]; rows: any[][] }
  | { type: 'bar';   title: string; subtitle?: string; unit?: string; labels: string[]; series: Array<{ name: string; values: number[] }> };

export interface AeatDownloadResult {
  enabled:           boolean;
  reason?:           string;   // when enabled=false, why we skipped
  certAccepted:      boolean;
  attempts:          AeatFetchAttempt[];
  filingsCount:      number;
  notificationsCount: number;
  hasCenso:          boolean;
  hasDatosFiscales:  boolean;
  chartManifest:     ChartSpec[];
  summary:           string;
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const State = Annotation.Root({
  input:        Annotation<AeatDownloadInput>({ default: () => ({} as any), reducer: (_, v) => v }),
  enabled:      Annotation<boolean>({ default: () => false, reducer: (_, v) => v }),
  skipReason:   Annotation<string | null>({ default: () => null, reducer: (_, v) => v }),
  certAccepted: Annotation<boolean>({ default: () => false, reducer: (_, v) => v }),
  // Reducer is REPLACE (not concat) — nodes either initialise the list
  // (cert_login_probe, fetch_all_endpoints) or re-emit the full enriched
  // list (llm_extract_all). Concatenation would duplicate rows.
  attempts:     Annotation<AeatFetchAttempt[]>({ default: () => [], reducer: (_, next) => next }),
  result:       Annotation<AeatDownloadResult | null>({ default: () => null, reducer: (_, v) => v }),
});

type S = typeof State.State;
type U = Partial<S>;

// ---------------------------------------------------------------------------
// Node 1 — driver-port: fail-closed unless env flag set
// ---------------------------------------------------------------------------

function precheck_driver_enabled(s: S): U {
  const flag = process.env.SEDE_AEAT_DRIVER_ENABLED === 'true' || s.input.forceEnabled === true;
  if (!flag) {
    return {
      enabled: false,
      skipReason: 'SEDE_AEAT_DRIVER_ENABLED not set — driver is fail-closed by default. Set the env var on the sede container to enable cert-auth AEAT downloads.',
    };
  }
  return { enabled: true };
}

// ---------------------------------------------------------------------------
// Node 2 — cert-login probe (identity_probe endpoint)
// ---------------------------------------------------------------------------

async function cert_login_probe(s: S): Promise<U> {
  if (!s.enabled) return {};
  const ep = AEAT_ENDPOINTS.find((e) => e.id === 'identity_probe')!;
  const attempt = await runMtlsEndpoint(s.input.tenantId, ep);
  return {
    certAccepted: attempt.certAccepted,
    attempts:     [attempt],
  };
}

// ---------------------------------------------------------------------------
// Node 3 — fetch every other endpoint (skips identity_probe — done above)
// ---------------------------------------------------------------------------

async function fetch_all_endpoints(s: S): Promise<U> {
  if (!s.enabled) return {};
  // If the cert probe didn't land, no point spending latency on data endpoints.
  if (!s.certAccepted) return {};
  const rest = AEAT_ENDPOINTS.filter((e) => e.id !== 'identity_probe');
  const out: AeatFetchAttempt[] = [];

  // Split by mode so we can amortise a single browser launch across all
  // headless endpoints — one cert-injected Playwright context handles all
  // SPA pages, rather than re-launching Chromium per URL.
  const mtlsEps     = rest.filter((e) => e.mode === 'mtls');
  const headlessEps = rest.filter((e) => e.mode === 'headless');

  // ── mTLS group ──
  for (const ep of mtlsEps) {
    out.push(await runMtlsEndpoint(s.input.tenantId, ep));
  }

  // ── Headless group ── one Playwright session for all pages
  if (headlessEps.length > 0) {
    const urls    = headlessEps.map((ep) => `https://${ep.host}${ep.path}`);
    const waitMap = Object.fromEntries(
      headlessEps
        .filter((ep) => ep.waitForSelector)
        .map((ep) => [`https://${ep.host}${ep.path}`, ep.waitForSelector!]),
    );
    let pages: Awaited<ReturnType<typeof headlessFetch>>;
    try {
      pages = await headlessFetch({
        tenantId: s.input.tenantId,
        urls,
        waitForSelector: waitMap,
      });
    } catch (err: any) {
      // Headless layer itself failed (browserless down, no warm session cert…).
      // Record a row per endpoint so the dashboard shows what was attempted.
      const fetchedAt = new Date().toISOString();
      const msg = String(err?.message ?? err).slice(0, 300);
      for (const ep of headlessEps) {
        out.push({
          endpointId:   ep.id,
          title:        ep.title,
          url:          `https://${ep.host}${ep.path}`,
          status:       0,
          ok:           false,
          certAccepted: false,
          summary:      `Headless fetch failed: ${msg}`,
          data:         {},
          durationMs:   0,
          fetchedAt,
          error:        msg,
        });
      }
      // Preserve identity_probe from the prior node — reducer is replace.
      return { attempts: [...s.attempts, ...out] };
    }

    // Optional fixture capture — writes full per-endpoint rendered text +
    // html to /app/data/aeat-fixtures/<tenantId>/<endpointId>.json so the
    // schema-driven extractor can be iterated against ground-truth content
    // without re-hammering AEAT's rate limit.
    const captureFixtures = process.env.SEDE_AEAT_CAPTURE_FIXTURES === 'true';
    if (captureFixtures) {
      const fxDir = `/app/data/aeat-fixtures/${s.input.tenantId}`;
      await (await import('node:fs')).promises.mkdir(fxDir, { recursive: true }).catch(() => {});
      for (let i = 0; i < headlessEps.length; i += 1) {
        const ep = headlessEps[i];
        const page = pages[i];
        const fx = {
          endpointId: ep.id,
          title: ep.title,
          url: `https://${ep.host}${ep.path}`,
          finalUrl: page.finalUrl,
          fetchedAt: new Date().toISOString(),
          httpStatus: page.status,
          certAccepted: page.certAccepted,
          renderedTitle: page.title,
          renderedText: page.text,          // up to 8 KB visible text
          renderedHtml: page.html,          // full HTML (post-JS)
          renderedLinks: page.links,
          error: page.error,
        };
        try {
          await (await import('node:fs')).promises.writeFile(
            `${fxDir}/${ep.id}.json`,
            JSON.stringify(fx, null, 2),
            'utf8',
          );
        } catch { /* fixture write best-effort */ }
      }
    }

    for (let i = 0; i < headlessEps.length; i += 1) {
      const ep   = headlessEps[i];
      const page = pages[i];
      // Synthesise an AeatRawResponse-shaped object for the parser.
      const synthetic: AeatRawResponse = {
        status:       page.status,
        headers:      {},
        finalUrl:     page.finalUrl,
        body:         Buffer.from(page.html, 'utf8'),
        text:         page.html,
        certAccepted: page.certAccepted,
      };
      let parsed: ParsedEndpointResult;
      try {
        parsed = ep.parse(synthetic);
      } catch (err: any) {
        parsed = {
          ok: false, data: {}, summary: `Parser threw: ${String(err?.message ?? err).slice(0, 150)}`, rawSnippet: page.html.slice(0, 4096),
        };
      }
      out.push({
        endpointId:   ep.id,
        title:        ep.title,
        url:          `https://${ep.host}${ep.path}`,
        status:       page.status,
        ok:           parsed.ok,
        certAccepted: page.certAccepted,
        summary:      parsed.summary,
        data:         {
          ...parsed.data,
          renderedTitle: page.title,
          renderedTextSample: page.text.slice(0, 600),
          // Full visible text (up to 8 KB) for the schema-driven LLM
          // extractor. Stripped before persistence to graph (the JSON-
          // serialised payload would blow past the 8 KB cap there).
          renderedTextFull: page.text.slice(0, 8_000),
          renderedLinkCount:  page.links.length,
          // Bag up first 30 links so the dashboard can see real menu paths.
          renderedLinks: page.links.slice(0, 30),
        },
        rawSnippet:   parsed.rawSnippet,
        durationMs:   page.durationMs,
        fetchedAt:    new Date().toISOString(),
        error:        page.error,
      });
    }
  }

  // Preserve identity_probe from cert_login_probe — reducer is replace.
  return { attempts: [...s.attempts, ...out] };
}

async function runMtlsEndpoint(tenantId: string, ep: typeof AEAT_ENDPOINTS[number]): Promise<AeatFetchAttempt> {
  const startedAt = Date.now();
  const fetchedAt = new Date().toISOString();
  try {
    const res = await aeatRequest(tenantId, {
      host:   ep.host,
      path:   ep.path,
      method: ep.method ?? 'GET',
      timeoutMs: 20_000,
    });
    const parsed: ParsedEndpointResult = ep.parse(res);
    return {
      endpointId:   ep.id,
      title:        ep.title,
      url:          `https://${ep.host}${ep.path}`,
      status:       res.status,
      ok:           parsed.ok,
      certAccepted: res.certAccepted,
      summary:      parsed.summary,
      data:         parsed.data,
      rawSnippet:   parsed.rawSnippet,
      durationMs:   Date.now() - startedAt,
      fetchedAt,
    };
  } catch (err: any) {
    return {
      endpointId:   ep.id,
      title:        ep.title,
      url:          `https://${ep.host}${ep.path}`,
      status:       0,
      ok:           false,
      certAccepted: false,
      summary:      `Fetch failed: ${String(err?.message ?? err)}`.slice(0, 200),
      data:         {},
      durationMs:   Date.now() - startedAt,
      fetchedAt,
      error:        String(err?.message ?? err).slice(0, 400),
    };
  }
}

// ---------------------------------------------------------------------------
// Node 4 — persist every attempt to the tenant FalkorDB graph
// ---------------------------------------------------------------------------

async function persist_to_graph(s: S): Promise<U> {
  if (!s.enabled) return {};
  const tenantId = s.input.tenantId;
  const now = new Date().toISOString();

  await graphWrite(
    tenantId,
    `MERGE (run:AeatDownloadRun { tenantId: $t })
       SET run.computedAt = $now, run.certAccepted = $certAccepted, run.attemptCount = $count`,
    { t: tenantId, now, certAccepted: s.certAccepted, count: s.attempts.length },
  );

  // Replace prior run's attempts so the dashboard always reflects latest.
  await graphWrite(
    tenantId,
    `MATCH (run:AeatDownloadRun { tenantId: $t })-[:HAS_ATTEMPT]->(a:AeatFetchAttempt)
     DETACH DELETE a`,
    { t: tenantId },
  );

  for (const a of s.attempts) {
    // Strip renderedTextFull (up to 8 KB) before serialising — it bloats
    // dataJson past the 8 KB cap and is only needed in-memory for the
    // LLM extractor. The truncated renderedTextSample stays for the UI.
    const dataForPersist = { ...(a.data ?? {}) };
    delete (dataForPersist as any).renderedTextFull;
    await graphWrite(
      tenantId,
      `MATCH (run:AeatDownloadRun { tenantId: $t })
       CREATE (a:AeatFetchAttempt {
         endpointId:    $endpointId,
         title:         $title,
         url:           $url,
         status:        $status,
         ok:            $ok,
         certAccepted:  $certAccepted,
         summary:       $summary,
         dataJson:      $dataJson,
         llmVerified:   $llmVerified,
         rawSnippet:    $rawSnippet,
         durationMs:    $durationMs,
         fetchedAt:     $fetchedAt,
         error:         $error
       })
       CREATE (run)-[:HAS_ATTEMPT]->(a)`,
      {
        t:            tenantId,
        endpointId:   a.endpointId,
        title:        a.title,
        url:          a.url,
        status:       a.status,
        ok:           a.ok,
        certAccepted: a.certAccepted,
        summary:      a.summary.slice(0, 500),
        dataJson:     JSON.stringify(dataForPersist).slice(0, 8000),
        llmVerified:  Boolean((a.data as any)?.llmVerified ?? false),
        rawSnippet:   a.rawSnippet ? a.rawSnippet.slice(0, 4000) : '',
        durationMs:   a.durationMs,
        fetchedAt:    a.fetchedAt,
        error:        a.error ?? '',
      },
    );
  }

  // Hydrate domain-specific labelled nodes from the parsed payloads so
  // downstream agents (Beckham, Calendario, Tax Assistant) can read AEAT
  // signal directly without re-parsing the raw HTML.
  for (const a of s.attempts) {
    if (!a.ok) continue;
    if (a.endpointId === 'censo' && a.data) {
      await graphWrite(
        tenantId,
        `MERGE (p:AeatProfile { tenantId: $t })
           SET p.fiscalAddress = $addr, p.iaeEpigrafes = $epi, p.altaDate = $alta, p.lastFetchAt = $now`,
        {
          t: tenantId,
          addr: String(a.data.fiscalAddress ?? ''),
          epi:  Array.isArray(a.data.iaeEpigrafes) ? a.data.iaeEpigrafes : [],
          alta: String(a.data.altaDate ?? ''),
          now,
        },
      );
    }
    if (a.endpointId === 'filings_history' && Array.isArray(a.data.filings)) {
      for (const f of a.data.filings as Array<{ year: string; modelo: string }>) {
        await graphWrite(
          tenantId,
          `MERGE (f:AeatFiling { tenantId: $t, year: $year, modelo: $modelo })
             SET f.observedAt = $now`,
          { t: tenantId, year: f.year, modelo: f.modelo, now },
        );
      }
    }
    if (a.endpointId === 'notifications' && Array.isArray(a.data.rows)) {
      for (const row of a.data.rows as Array<{ date: string }>) {
        await graphWrite(
          tenantId,
          `MERGE (n:AeatNotification { tenantId: $t, date: $date })
             SET n.observedAt = $now`,
          { t: tenantId, date: row.date, now },
        );
      }
    }
    if (a.endpointId === 'datos_fiscales' && a.data) {
      await graphWrite(
        tenantId,
        `MERGE (d:AeatDatosFiscales { tenantId: $t, year: $year })
           SET d.income = $income, d.retentions = $retentions, d.fetchedAt = $now`,
        {
          t: tenantId,
          year:       String(a.data.year ?? ''),
          income:     String(a.data.income ?? ''),
          retentions: String(a.data.retentions ?? ''),
          now,
        },
      );
    }
    if (a.endpointId === 'deudas' && a.data) {
      await graphWrite(
        tenantId,
        `MERGE (d:AeatDeudas { tenantId: $t })
           SET d.clean = $clean, d.totalDebtEur = $total, d.hasAplazamiento = $apl, d.fetchedAt = $now`,
        {
          t: tenantId,
          clean: Boolean(a.data.clean),
          total: String(a.data.totalDebtEur ?? ''),
          apl:   Boolean(a.data.hasAplazamiento),
          now,
        },
      );
    }
    if (a.endpointId === 'expedientes' && Array.isArray(a.data.rows)) {
      for (let i = 0; i < (a.data.rows as any[]).length; i += 1) {
        const row = (a.data.rows as Array<{ status: string }>)[i];
        await graphWrite(
          tenantId,
          `MERGE (e:AeatExpediente { tenantId: $t, idx: $idx })
             SET e.status = $status, e.observedAt = $now`,
          { t: tenantId, idx: i, status: row.status, now },
        );
      }
    }
    if (a.endpointId === 'vies' && a.data) {
      await graphWrite(
        tenantId,
        `MERGE (v:AeatVies { tenantId: $t })
           SET v.active = $active, v.fetchedAt = $now`,
        { t: tenantId, active: Boolean(a.data.viesActive), now },
      );
    }
    if (a.endpointId === 'documentos_pendientes' && a.data) {
      await graphWrite(
        tenantId,
        `MERGE (d:AeatDocsPendientes { tenantId: $t })
           SET d.count = $count, d.fetchedAt = $now`,
        { t: tenantId, count: Number(a.data.count ?? 0), now },
      );
    }
  }

  return {};
}




/**
 * The censo payload, with the VERIFIED extraction winning over the regex.
 *
 * `data` carries both: the legacy regex fields (fiscalAddress, which on this
 * page is the literal "&nbsp;&nbsp;") and, when the extractor ran and every
 * value was grounded verbatim in the source, `llmExtracted` (domicilioFiscal,
 * nacionalidad, regimenIrpf, regimenIva).
 *
 * persist_to_profile and the dashboard were both reading the raw object, so
 * grounded data sat one property away and never reached the user. Spreading
 * the verified payload last makes it win, and leaves the regex fields as a
 * fallback for pages where extraction did not run.
 */
function censoView(data: any): any {
  if (!data) return {};
  return data.llmVerified === true && data.llmExtracted
    ? { ...data, ...data.llmExtracted }
    : data;
}

/**
 * A value only counts as text if it survives entity-stripping. The censo regex
 * parser returns "&nbsp;&nbsp;" for the fiscal address, which is truthy, string
 * typed, and completely useless — so `typeof x === 'string'` was letting it
 * through into the profile and the dashboard.
 */
export function pickText(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const t = v.replace(/&nbsp;|&#160;|\u00a0/gi, ' ').replace(/\s+/g, ' ').trim();
  return t.length ? t : undefined;
}

/**
 * Compose the regime from what the censo extractor ACTUALLY returns.
 *
 * CensoSchema emits `regimenIrpf` and `regimenIva`. Both consumers here read
 * `censo.regime`, which the schema has never had — so it was always undefined,
 * and profile.fiscal.regime stayed "unknown" no matter how well AEAT was read.
 * That is the whole reason the agent could not tell you your regime.
 *
 * Beckham is asserted only from a filed Modelo 151, never inferred: the
 * election is a filing, not a heuristic.
 */
export function composeRegime(censo: any, filings: any): string | undefined {
  if (filings?.has151) return 'Beckham (Modelo 151)';
  const irpf = typeof censo?.regimenIrpf === 'string' ? censo.regimenIrpf.trim() : '';
  const iva  = typeof censo?.regimenIva  === 'string' ? censo.regimenIva.trim()  : '';
  const parts = [irpf && `IRPF: ${irpf}`, iva && `IVA: ${iva}`].filter(Boolean);
  return parts.length ? parts.join(' · ') : undefined;
}

// ---------------------------------------------------------------------------
// Node 4a — schema-driven LLM extraction (local Qwen at 192.168.1.50:8200).
// For each attempt with an extraction schema mapping, send the rendered
// text + Zod schema to the LLM, validate, verify grounding. Verified
// outputs attach to the attempt's data as `llmExtracted` for the ontology
// bridge to consume. Unverified → ok=false stays, no entity emission.
// ---------------------------------------------------------------------------

async function llm_extract_all(s: S): Promise<U> {
  if (!s.enabled || !s.certAccepted) return {};
  const updated: AeatFetchAttempt[] = [];
  for (const a of s.attempts) {
    const mapping = AEAT_EXTRACTION_MAP[a.endpointId];
    if (!mapping) { updated.push(a); continue; }
    // The renderedTextSample is truncated to 600 chars by the fetcher;
    // we want the FULL up-to-8KB visible text. The fetcher already keeps
    // page.text up to 8 KB — propagate it via data.renderedTextFull when
    // available; otherwise fall back to the sample.
    const fullText = (a.data as any)?.renderedTextFull
      ?? (a.data as any)?.renderedTextSample
      ?? '';
    if (!fullText || typeof fullText !== 'string' || fullText.length < 50) {
      updated.push(a);
      continue;
    }
    const result = await extractWithSchema({
      rawText:     fullText,
      schema:      mapping.schema,
      conceptName: mapping.conceptName,
      fieldHints:  mapping.fieldHints,
      maxTokens:   1_500,
      temperature: 0.1,
    });
    updated.push({
      ...a,
      // Attach extraction outcome to the attempt; ok stays as the regex
      // parser said — we report LLM verification separately so we don't
      // silently elevate parser failures.
      data: {
        ...a.data,
        llmExtracted:      result.data,
        llmVerified:       result.verified,
        llmRejections:     result.rejectionReasons,
        llmModel:          result.model,
        llmGroundingHits:  result.grounding.filter((g) => g.foundInSource).length,
        llmGroundingMiss:  result.grounding.filter((g) => !g.foundInSource).length,
      },
      summary: result.verified
        ? `${a.summary} | LLM-verified extraction (${result.grounding.length} fields grounded).`
        : result.data === null && result.rejectionReasons.length === 0
          ? a.summary
          : `${a.summary} | LLM extraction REJECTED: ${result.rejectionReasons[0] ?? 'no detail'}.`,
    });
  }
  return { attempts: updated };
}

// ---------------------------------------------------------------------------
// Node 4b — ontology bridge: write canonical entities from parsed payloads
// so consumers (Sede chat, PDF builder, downstream agents) can read AEAT
// signal via the canonical ontology, not the AeatFetchAttempt JSON blob.
// ---------------------------------------------------------------------------

async function normalize_to_ontology(s: S): Promise<U> {
  if (!s.enabled || !s.certAccepted) return {};
  const tenantId = s.input.tenantId;
  const find = (id: EndpointId) => s.attempts.find((a) => a.endpointId === id);

  // ── 1. provenance Source row for the whole bundle ──────────────────────
  const bundleSrc = await recordSource({
    tenantId,
    kind: 'aeat-download',
    payload: { runAt: new Date().toISOString(), attempts: s.attempts.length },
    ok: true,
  });

  // Helper — only consume LLM-extracted data when grounding-verified.
  // When an endpoint has an LLM mapping, regex output is IGNORED for the
  // ontology — regex is just a back-compat field on the persisted attempt.
  // Rule: LLM-verified → emit. LLM-unverified or absent → write nothing.
  const llm = (id: EndpointId): any => {
    const a = find(id);
    if (!a) return null;
    if ((a.data as any)?.llmVerified === true && (a.data as any)?.llmExtracted) {
      return (a.data as any).llmExtracted;
    }
    return null;
  };

  // ── 2a. Identity from censo (overrides cert-derived defaults) ──────────
  const censoLlm = llm('censo');
  if (censoLlm) {
    // Nationality — AEAT is the canonical source. Overwrites the
    // __unknown_foreign placeholder we wrote at provisioning.
    if (typeof censoLlm.nacionalidad === 'string' && /^[A-Z]{2}$/.test(censoLlm.nacionalidad.trim())) {
      await upsertNationality(tenantId, censoLlm.nacionalidad.trim(), true, bundleSrc).catch(() => {});
    }
    // Refresh Person with the canonical full name from AEAT.
    if (typeof censoLlm.fullName === 'string' && censoLlm.fullName.length > 3) {
      await upsertPerson(tenantId, {
        nif:      typeof censoLlm.nif === 'string' ? censoLlm.nif : undefined,
        fullName: censoLlm.fullName,
      }, bundleSrc).catch(() => {});
    }
  }

  // ── 2b. IAE activities (from censo, LLM only) ──────────────────────────
  if (censoLlm?.iaeEpigrafes && Array.isArray(censoLlm.iaeEpigrafes)) {
    for (const epi of censoLlm.iaeEpigrafes) {
      const code = String(epi?.codigo ?? '').trim();
      if (!code) continue;
      const alta = String(epi?.fechaAlta ?? censoLlm.altaCensalDate ?? new Date().toISOString().slice(0, 10));
      await upsertIaeActivity(tenantId, code, alta, epi?.descripcion ?? undefined, epi?.fechaBaja ?? undefined, bundleSrc).catch(() => {});
    }
  }

  // ── 3. Fiscal address (LLM only — regex output was HTML-entity garbage) ─
  if (censoLlm?.domicilioFiscal
    && typeof censoLlm.domicilioFiscal === 'string'
    && censoLlm.domicilioFiscal.length > 5
    && !/^[&\s;]+$/.test(censoLlm.domicilioFiscal)) {
    await upsertAddress(
      tenantId,
      censoLlm.domicilioFiscal,
      censoLlm.municipio ?? '',
      'ES',
      'business',
      censoLlm.codigoPostal ?? undefined,
      censoLlm.provincia ?? undefined,
      bundleSrc,
    ).catch(() => {});
  }

  // ── 4. AEAT-internal notifications (LLM first, regex fallback) ─────────
  const notifLlm = llm('notifications');
  const notifRegex = find('notifications')?.data ?? {};
  if (notifLlm?.notifications && Array.isArray(notifLlm.notifications)) {
    let i = 0;
    for (const n of notifLlm.notifications) {
      const date = String(n?.fecha ?? '').slice(0, 10);
      if (!date) continue;
      const extId = String(n?.referencia ?? `${date}-${i++}`);
      const subject = String(n?.asunto ?? '(AEAT inbox entry)').slice(0, 200);
      await upsertNotification(tenantId, 'aeat', extId, date, subject, 'unread', undefined, undefined, bundleSrc).catch(() => {});
    }
  } else if (Array.isArray(notifRegex.rows)) {
    let i = 0;
    for (const row of notifRegex.rows as Array<{ date: string }>) {
      const date = String(row.date ?? '').slice(0, 10);
      if (!date) continue;
      const extId = `${date}-${i++}`;
      await upsertNotification(tenantId, 'aeat', extId, date, '(AEAT inbox entry)', 'unread', undefined, undefined, bundleSrc).catch(() => {});
    }
  }

  // ── 5. Filings (LLM only — regex parser doesn't yield csv/presentedAt) ─
  const filingsLlm = llm('filings_history');
  if (filingsLlm?.filings && Array.isArray(filingsLlm.filings)) {
    // upsertFiling requires modeloCode, period, presentedAt, csvAcuse.
    // We rely on the LLM having extracted them grounded.
    const { upsertFiling } = await import('../../../core/ontology/writer.js');
    for (const f of filingsLlm.filings) {
      const modeloCode = String(f?.modelo ?? '').trim();
      const period     = String(f?.periodo ?? f?.ejercicio ?? '').trim();
      const presented  = String(f?.fechaPresentacion ?? '').trim();
      const csv        = String(f?.csv ?? '').trim();
      if (!modeloCode || !period || !presented || !csv) continue;
      await upsertFiling({
        tenantId,
        modeloCode,
        period,
        presentedAt: presented,
        csvAcuse: csv,
        amountEur: typeof f?.importeEur === 'number' ? f.importeEur : undefined,
      }, bundleSrc).catch(() => {});
    }
  }

  // ── 6. Eligibility signals — LLM-verified booleans preferred ───────────
  // Grounding rule: a parser miss must NEVER become a positive/negative
  // eligibility signal. A miss means we don't know — write nothing.
  const deudasLlm = llm('deudas');
  const deudasRegex = find('deudas')?.ok ? find('deudas')!.data : null;
  const debtVerdict = (() => {
    if (deudasLlm && typeof deudasLlm.estarAlCorriente === 'boolean') {
      return { clean: deudasLlm.estarAlCorriente, total: deudasLlm.totalDeudaEur, count: deudasLlm.numeroDeudas, source: 'llm' };
    }
    if (deudasRegex) {
      if ((deudasRegex as any).clean === true) return { clean: true, total: null, count: 0, source: 'regex' };
      if (typeof (deudasRegex as any).debtLineCount === 'number' && (deudasRegex as any).debtLineCount > 0) {
        return { clean: false, total: (deudasRegex as any).totalDebtEur, count: (deudasRegex as any).debtLineCount, source: 'regex' };
      }
    }
    return null;
  })();
  if (debtVerdict?.clean === true) {
    await upsertEligibilitySignal(
      tenantId, 'aeat-debt' as any, 'aeat_estar_al_corriente',
      'verified', 'strong',
      `AEAT deudas endpoint reports estar al corriente (${debtVerdict.source}).`,
      bundleSrc,
    ).catch(() => {});
  } else if (debtVerdict?.clean === false && (debtVerdict.count ?? 0) > 0) {
    await upsertEligibilitySignal(
      tenantId, 'aeat-debt' as any, 'aeat_estar_al_corriente',
      'has_debt', 'strong',
      `AEAT shows €${debtVerdict.total ?? '?'} debt across ${debtVerdict.count} líneas (${debtVerdict.source}).`,
      bundleSrc,
    ).catch(() => {});
  }

  const corrLlm = llm('certificados_corriente');
  if (corrLlm?.alCorriente === true) {
    await upsertEligibilitySignal(
      tenantId, 'aeat-corriente' as any, 'aeat_certificado_positivo',
      'verified', 'strong',
      'AEAT puede emitir certificado positivo de estar al corriente.',
      bundleSrc,
    ).catch(() => {});
  } else if (corrLlm?.alCorriente === false) {
    await upsertEligibilitySignal(
      tenantId, 'aeat-corriente' as any, 'aeat_certificado_positivo',
      'rejected', 'strong',
      `AEAT NO emite certificado positivo${corrLlm?.motivoNegativa ? ` — motivo: ${corrLlm.motivoNegativa}` : ''}.`,
      bundleSrc,
    ).catch(() => {});
  }

  const viesLlm = llm('vies');
  const viesRegex = find('vies')?.ok ? find('vies')!.data : null;
  const viesVerdict = viesLlm?.registered ?? (viesRegex as any)?.viesActive;
  if (typeof viesVerdict === 'boolean') {
    await upsertEligibilitySignal(
      tenantId, 'vies' as any, 'vies_operator',
      viesVerdict ? 'registered' : 'not-registered',
      'strong',
      viesVerdict
        ? `Registrado como operador intracomunitario (VIES${viesLlm?.vatNumber ? `, IVA ${viesLlm.vatNumber}` : ''}) — debe presentar Modelo 349 trimestral.`
        : 'No registrado para operaciones intracomunitarias (VIES) — Modelo 349 no aplica.',
      bundleSrc,
    ).catch(() => {});
  }

  return {};
}

// ---------------------------------------------------------------------------
// Node 5 — update sources.aeat on the consolidated profile doc
// ---------------------------------------------------------------------------

async function persist_to_profile(s: S): Promise<U> {
  if (!s.enabled) return {};
  const find = (id: EndpointId) => s.attempts.find((a) => a.endpointId === id);
  const filings   = (find('filings_history')?.data?.filingsCount as number) ?? 0;
  const notifs    = (find('notifications')?.data?.count as number) ?? 0;
  const dfYear    = (find('datos_fiscales')?.data?.year as string) ?? '';
  const censo     = censoView(find('censo')?.data);
  const deudas    = find('deudas')?.data ?? {};
  const expds     = find('expedientes')?.data ?? {};
  const vies      = find('vies')?.data ?? {};
  const docs      = find('documentos_pendientes')?.data ?? {};
  const avales    = find('avales')?.data ?? {};

  /**
   * Did this endpoint actually answer on this run?
   *
   * This is the difference between the two ways a field can be missing, and
   * the profile writer needs to be told which one it is: an endpoint that
   * answered and did not carry the field must CLEAR it (null), while an
   * endpoint that never ran must leave the prior value alone (undefined).
   * Passing undefined for both is what pinned "&nbsp;&nbsp;" into the profile
   * permanently — pickText correctly rejected the junk, the writer read that
   * rejection as "not attempted", and the stale value from the run before the
   * fix outlived every subsequent refresh.
   */
  const ran = (id: EndpointId) => find(id)?.ok === true;
  /** Value if the endpoint answered, null to clear if it answered blank, undefined if it never ran. */
  const from = <T>(id: EndpointId, v: T | undefined): T | null | undefined =>
    ran(id) ? (v ?? null) : undefined;

  await updateProfileSource(s.input.tenantId, 'aeat', {
    connected:          s.certAccepted,
    lastFetchAt:        new Date(),
    filingsCount:       filings,
    notificationsCount: notifs,
    datosFiscalesYears: dfYear ? [parseInt(dfYear, 10)].filter((y) => Number.isFinite(y) && y > 0) : [],
    // The LLM extractor returns `domicilioFiscal`; the legacy regex parser
    // returns `fiscalAddress` and, on this page, returns the literal
    // "&nbsp;&nbsp;" because it matches the wrong cell. Prefer the verified
    // extraction and fall back only to a regex value that is actually text.
    fiscalAddress:      from('censo', pickText((censo as any).domicilioFiscal) ?? pickText(censo.fiscalAddress)),
    nationality:        from('censo', pickText((censo as any).nacionalidad)),
    iaeEpigrafes:       from('censo', Array.isArray(censo.iaeEpigrafes) ? censo.iaeEpigrafes : undefined),
    altaDate:           from('censo', typeof censo.altaDate === 'string' ? censo.altaDate : undefined),
    regime:             from('censo', composeRegime(censo, filings)),
    deudasClean:        from('deudas', typeof deudas.clean === 'boolean' ? deudas.clean : undefined),
    totalDebtEur:       from('deudas', typeof deudas.totalDebtEur === 'string' ? deudas.totalDebtEur : undefined),
    hasAplazamiento:    from('deudas', typeof deudas.hasAplazamiento === 'boolean' ? deudas.hasAplazamiento : undefined),
    expedientesTotal:   from('expedientes', typeof expds.total === 'number' ? expds.total : undefined),
    expedientesOpen:    from('expedientes', typeof expds.open === 'number' ? expds.open : undefined),
    viesActive:         from('vies', typeof vies.viesActive === 'boolean' ? vies.viesActive : undefined),
    docsPendientesCount: from('documentos_pendientes', typeof docs.count === 'number' ? docs.count : undefined),
    avalesCount:        from('avales', typeof avales.count === 'number' ? avales.count : undefined),
  });
  return {};
}

// ---------------------------------------------------------------------------
// Node 6 — render the result
// ---------------------------------------------------------------------------

function render_result(s: S): U {
  if (!s.enabled) {
    return {
      result: {
        enabled: false,
        reason:  s.skipReason ?? 'disabled',
        certAccepted: false,
        attempts: [],
        filingsCount: 0,
        notificationsCount: 0,
        hasCenso: false,
        hasDatosFiscales: false,
        chartManifest: [],
        summary: s.skipReason ?? 'AEAT driver disabled.',
      },
    };
  }
  const find = (id: EndpointId) => s.attempts.find((a) => a.endpointId === id);
  const filings  = (find('filings_history')?.data?.filingsCount as number) ?? 0;
  const notifs   = (find('notifications')?.data?.count as number) ?? 0;
  const hasCenso = !!find('censo')?.ok;
  const hasDF    = !!find('datos_fiscales')?.ok;
  const successCount = s.attempts.filter((a) => a.ok).length;

  const chartManifest = buildChartManifest(s);

  const summary = !s.certAccepted
    ? 'AEAT did not accept the cert — every data endpoint was skipped.'
    : `${successCount}/${s.attempts.length} AEAT endpoints parsed cleanly. ${filings} filings, ${notifs} notifications observed.`;
  return {
    result: {
      enabled:            true,
      certAccepted:       s.certAccepted,
      attempts:           s.attempts,
      filingsCount:       filings,
      notificationsCount: notifs,
      hasCenso,
      hasDatosFiscales:   hasDF,
      chartManifest,
      summary,
    },
  };
}

// ---------------------------------------------------------------------------
// 12-card chart manifest for the AEAT agent dashboard
// ---------------------------------------------------------------------------

function buildChartManifest(s: S): ChartSpec[] {
  const find = (id: EndpointId) => s.attempts.find((a) => a.endpointId === id);
  const censo  = censoView(find('censo')?.data);
  const deudas = find('deudas')?.data ?? {};
  const expds  = find('expedientes')?.data ?? {};
  const notifs = find('notifications')?.data ?? {};
  const filings = find('filings_history')?.data ?? {};
  const df      = find('datos_fiscales')?.data ?? {};
  const vies    = find('vies')?.data ?? {};
  const avales  = find('avales')?.data ?? {};
  const docs    = find('documentos_pendientes')?.data ?? {};

  const m: ChartSpec[] = [];

  // 1) Tax-residency / régimen status (proxy for the Beckham election)
  const regime = composeRegime(censo, filings as any) ?? 'Not stated by AEAT';
  m.push({
    type: 'kpi',
    title: 'Tax regime',
    subtitle: 'The regime AEAT applies to you — drives every other agent\'s grounding.',
    value: 1,
    unit: ` ${regime}`,
  });

  // 2) Fiscal address
  m.push({
    type: 'kpi',
    title: 'Fiscal address',
    subtitle: censo.fiscalAddress
      ? String(censo.fiscalAddress).slice(0, 200)
      : 'Not parsed yet — page rendered behind SelectorAccesos; raw HTML captured for parser refinement.',
    value: 0,
    unit: '',
  });

  // 3) IAE epígrafes — registered economic activities
  const epigrafes = Array.isArray(censo.iaeEpigrafes) ? censo.iaeEpigrafes as string[] : [];
  m.push({
    type: 'table',
    title: 'Registered economic activities (IAE)',
    subtitle: epigrafes.length > 0 ? `${epigrafes.length} activity code(s) on file` : 'No IAE codes detected yet — parser refinement needed',
    columns: ['IAE code'],
    rows: epigrafes.length > 0 ? epigrafes.map((e) => [e]) : [['—']],
  });

  // 4) Debt status — "estar al corriente"
  const cleanDebt = deudas.clean === true;
  m.push({
    type: 'kpi',
    title: 'Debt status',
    subtitle: cleanDebt
      ? 'No outstanding debts with AEAT — fully up to date.'
      : deudas.totalDebtEur
        ? `Outstanding debt: €${deudas.totalDebtEur}${deudas.hasAplazamiento ? ' (active payment plan)' : ''}`
        : 'Debt status not yet parsed — page rendered, regex refinement needed.',
    value: cleanDebt ? 1 : 0,
    unit: cleanDebt ? ' ✓ clean' : '',
  });

  // 5) Open procedures (expedientes)
  const exOpen = typeof expds.open === 'number' ? expds.open : 0;
  const exTotal = typeof expds.total === 'number' ? expds.total : 0;
  m.push({
    type: 'kpi',
    title: 'Open procedures',
    subtitle: exTotal > 0 ? `${exOpen} open of ${exTotal} total procedures` : 'No procedures detected — could be parser refinement OR genuinely none on file',
    value: exOpen,
    unit: ' open',
  });

  // 6) Unread AEAT notifications (internal mailbox, separate from DEHú)
  const notifCount = typeof notifs.count === 'number' ? notifs.count : 0;
  m.push({
    type: 'kpi',
    title: 'AEAT notifications',
    subtitle: notifCount > 0 ? `${notifCount} message(s) in your AEAT internal mailbox` : 'No messages detected — parser refinement OR genuinely empty inbox',
    value: notifCount,
    unit: ' messages',
  });

  // 7) Filings table — every modelo presented
  const filingRows = Array.isArray(filings.filings) ? (filings.filings as Array<{ year: string; modelo: string }>) : [];
  const byYearModelo = new Map<string, number>();
  for (const f of filingRows) {
    const k = `${f.year}::${f.modelo}`;
    byYearModelo.set(k, (byYearModelo.get(k) ?? 0) + 1);
  }
  m.push({
    type: 'table',
    title: 'Filings on record',
    subtitle: `${filingRows.length} declaration(s) detected in recent years`,
    columns: ['Year', 'Form', 'Count'],
    rows: filingRows.length > 0
      ? Array.from(byYearModelo.entries()).slice(0, 30).map(([k, n]) => {
          const [year, modelo] = k.split('::');
          return [year, `Modelo ${modelo}`, String(n)];
        })
      : [['—', '—', 'no data']],
  });

  // 8) Filings per year (only renders if filings present)
  const yearBuckets = new Map<string, number>();
  for (const f of filingRows) yearBuckets.set(f.year, (yearBuckets.get(f.year) ?? 0) + 1);
  const sortedYears = Array.from(yearBuckets.keys()).sort();
  if (sortedYears.length > 0) {
    m.push({
      type: 'bar',
      title: 'Filings per year',
      subtitle: 'Annual filing cadence',
      unit: ' filings',
      labels: sortedYears,
      series: [{ name: 'Filings', values: sortedYears.map((y) => yearBuckets.get(y) ?? 0) }],
    });
  }

  // 9) Renta campaign data (only meaningful Apr–Jul each year)
  m.push({
    type: 'kpi',
    title: 'Renta — third-party income data',
    subtitle: df.year
      ? `Tax year ${df.year}${df.income ? ` — reported income €${df.income}` : ' — data not yet published (Renta campaign opens April each year)'}`
      : 'Renta campaign — third-party-reported income is only published between April and July annually',
    value: df.income ? Number(String(df.income).replace(/[.,]/g, '')) || 0 : 0,
    unit: df.income ? '€' : '',
  });

  // 10) VIES (intra-EU operator status — drives Modelo 349 applicability)
  m.push({
    type: 'kpi',
    title: 'VIES intra-EU operator',
    subtitle: vies.viesActive
      ? 'Active — registered for intra-EU operations (Modelo 349 applies if you trade with other EU members).'
      : 'Not registered — Modelo 349 doesn\'t apply unless you register first.',
    value: vies.viesActive ? 1 : 0,
    unit: vies.viesActive ? ' ✓ active' : ' inactive',
  });

  // 11) Documents awaiting signature
  const docsCount = typeof docs.count === 'number' ? docs.count : 0;
  m.push({
    type: 'kpi',
    title: 'Documents awaiting signature',
    subtitle: docsCount > 0 ? `${docsCount} document(s) require your signature` : 'No documents awaiting signature',
    value: docsCount,
    unit: '',
  });

  // 12) Guarantees / bonds deposited with AEAT
  const avCount = typeof avales.count === 'number' ? avales.count : 0;
  m.push({
    type: 'kpi',
    title: 'Guarantees & bonds',
    subtitle: avCount > 0 ? `${avCount} guarantee(s) on record with AEAT` : 'No guarantees / bonds on record',
    value: avCount,
    unit: avCount > 0 ? ' bonds' : '',
  });

  return m;
}

// ---------------------------------------------------------------------------
// Graph wiring
// ---------------------------------------------------------------------------

export function buildAeatDownloadGraph() {
  const g = new StateGraph(State)
    .addNode('precheck_driver_enabled', precheck_driver_enabled)
    .addNode('cert_login_probe',        cert_login_probe)
    .addNode('fetch_all_endpoints',     fetch_all_endpoints)
    .addNode('llm_extract_all',         llm_extract_all)
    .addNode('persist_to_graph',        persist_to_graph)
    .addNode('normalize_to_ontology',   normalize_to_ontology)
    .addNode('persist_to_profile',      persist_to_profile)
    .addNode('render_result',           render_result);

  g.addEdge(START,                       'precheck_driver_enabled');
  g.addEdge('precheck_driver_enabled',   'cert_login_probe');
  g.addEdge('cert_login_probe',          'fetch_all_endpoints');
  // LLM extraction happens BEFORE persist so the enriched data (with
  // llmExtracted + llmVerified) is what hits FalkorDB + ontology bridge.
  g.addEdge('fetch_all_endpoints',       'llm_extract_all');
  g.addEdge('llm_extract_all',           'persist_to_graph');
  g.addEdge('persist_to_graph',          'normalize_to_ontology');
  g.addEdge('normalize_to_ontology',     'persist_to_profile');
  g.addEdge('persist_to_profile',        'render_result');
  g.addEdge('render_result',             END);

  return g.compile();
}

export async function runAeatDownload(input: AeatDownloadInput): Promise<AeatDownloadResult> {
  const graph = buildAeatDownloadGraph();
  const final = await graph.invoke({ input });
  if (!final.result) throw new Error('AEAT download returned no result');
  return final.result;
}

/**
 * Read-back — pull the latest AeatFetchAttempt nodes from the tenant graph.
 * Used by the dashboard to show what AEAT returned without re-fetching.
 */
export async function readPersistedAeatAttempts(tenantId: string): Promise<AeatFetchAttempt[]> {
  const rows = await graphQuery<any>(
    tenantId,
    `MATCH (run:AeatDownloadRun { tenantId: $t })-[:HAS_ATTEMPT]->(a:AeatFetchAttempt)
     RETURN a
     ORDER BY a.endpointId`,
    { t: tenantId },
  );
  return rows.map((r) => {
    const a = (r.a?.properties ?? r.a) as any;
    let data: Record<string, unknown> = {};
    try { data = JSON.parse(String(a.dataJson ?? '{}')); } catch { /* keep empty */ }
    return {
      endpointId:   a.endpointId as EndpointId,
      title:        String(a.title ?? ''),
      url:          String(a.url ?? ''),
      status:       Number(a.status ?? 0),
      ok:           Boolean(a.ok),
      certAccepted: Boolean(a.certAccepted),
      summary:      String(a.summary ?? ''),
      data,
      rawSnippet:   a.rawSnippet ? String(a.rawSnippet) : undefined,
      durationMs:   Number(a.durationMs ?? 0),
      fetchedAt:    String(a.fetchedAt ?? ''),
      error:        a.error ? String(a.error) : undefined,
    };
  });
}
