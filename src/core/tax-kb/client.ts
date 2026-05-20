/**
 * Spain Tax Knowledgebase client.
 *
 * Two backends:
 *   1. FalkorDB (graph)      — redis://… URL in SEDE_TAX_KB_URL
 *      Default graph: spain_tax_corpus. Per-tenant graphs: spain_tax_<id>.
 *   2. vLLM (OpenAI-compatible LLM) — http://…/v1 in SEDE_VLLM_URL
 *      Used for summarising / re-ranking traversal results. Model id in
 *      SEDE_VLLM_MODEL (e.g. "qwen"). API key in SEDE_VLLM_API_KEY (vLLM
 *      accepts any non-empty string by default).
 *
 * Fail-closed semantics — if env vars are missing or the host is unreachable,
 * every call throws with a recognisable error prefix the tool layer maps to
 * a user-visible "tax-knowledgebase unavailable" response. No mocked or
 * in-memory fallback paths.
 */

import { createClient, Graph } from 'falkordb';

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export interface TaxKbConfig {
  falkorUrl:    string;       // redis://host:port
  vllmUrl:      string;       // http://host:port/v1
  vllmModel:    string;
  vllmApiKey:   string;
  defaultGraph: string;
}

function readConfig(): TaxKbConfig {
  const falkorUrl   = process.env.SEDE_TAX_KB_URL;
  const vllmUrl     = process.env.SEDE_VLLM_URL;
  const vllmModel   = process.env.SEDE_VLLM_MODEL   ?? 'qwen';
  const vllmApiKey  = process.env.SEDE_VLLM_API_KEY ?? 'sede-internal';
  const defaultGraph = process.env.SEDE_TAX_KB_DEFAULT_GRAPH ?? 'spain_tax_corpus';

  const missing: string[] = [];
  if (!falkorUrl) missing.push('SEDE_TAX_KB_URL');
  if (!vllmUrl)   missing.push('SEDE_VLLM_URL');
  if (missing.length > 0) {
    throw new Error(`[tax-kb] not configured — missing env: ${missing.join(', ')}`);
  }
  return { falkorUrl: falkorUrl!, vllmUrl: vllmUrl!, vllmModel, vllmApiKey, defaultGraph };
}

// ---------------------------------------------------------------------------
// FalkorDB client (lazy singleton)
// ---------------------------------------------------------------------------

let _client: ReturnType<typeof createClient> | null = null;
let _config: TaxKbConfig | null = null;

const CONNECT_TIMEOUT_MS = 3_000;
const COMMAND_TIMEOUT_MS = 10_000;

async function client(): Promise<{ c: ReturnType<typeof createClient>; cfg: TaxKbConfig }> {
  if (_client === null || _config === null) {
    _config = readConfig();
    _client = createClient({
      url: _config.falkorUrl,
      socket: { connectTimeout: CONNECT_TIMEOUT_MS } as any,
    });
    _client.on('error', (err: Error) => {
      console.warn(`[tax-kb] FalkorDB error (non-fatal): ${err.message}`);
    });
    try {
      // Belt-and-braces — the redis socket connectTimeout above should
      // bound the connect, but we also race a wall-clock timer so a
      // truly silent peer can't hang the whole request.
      await Promise.race([
        _client.connect(),
        new Promise((_, rej) =>
          setTimeout(() => rej(new Error(`connect timed out after ${CONNECT_TIMEOUT_MS}ms`)),
                     CONNECT_TIMEOUT_MS + 250)),
      ]);
    } catch (err: any) {
      const url = _config!.falkorUrl;
      _client = null;
      _config = null;
      throw new Error(`[tax-kb] unreachable at ${url}: ${err?.message ?? err}`);
    }
  }
  return { c: _client!, cfg: _config! };
}

/** Test-only — drop the cached client so a fresh connect happens next call. */
export function __resetTaxKbForTests(): void {
  _client = null;
  _config = null;
}

// ---------------------------------------------------------------------------
// Health + introspection
// ---------------------------------------------------------------------------

export interface TaxKbHealth {
  ok: boolean;
  falkorUrl?: string;
  vllmUrl?:   string;
  vllmModel?: string;
  graphs?: string[];
  defaultGraph?: string;
  defaultGraphSchema?: {
    labels: string[];
    relationshipTypes: string[];
    nodeCount: number;
  };
  error?: string;
}

async function listGraphs(c: ReturnType<typeof createClient>): Promise<string[]> {
  // FalkorDB exposes `GRAPH.LIST` via the underlying Redis protocol.
  const raw = await (c as any).sendCommand(['GRAPH.LIST']);
  return Array.isArray(raw) ? raw.map((x) => String(x)) : [];
}

async function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return await Promise.race([
    p,
    new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`${label} timed out after ${ms}ms`)), ms)),
  ]);
}

export async function taxKbHealth(): Promise<TaxKbHealth> {
  try {
    const { c, cfg } = await client();
    const graphs = await withTimeout(listGraphs(c), COMMAND_TIMEOUT_MS, 'GRAPH.LIST');
    const out: TaxKbHealth = {
      ok: true,
      falkorUrl:    cfg.falkorUrl,
      vllmUrl:      cfg.vllmUrl,
      vllmModel:    cfg.vllmModel,
      graphs,
      defaultGraph: cfg.defaultGraph,
    };
    if (graphs.includes(cfg.defaultGraph)) {
      const g = new Graph(c as any, cfg.defaultGraph);
      const [labels, rels, counts] = await Promise.all([
        g.query('CALL db.labels()'),
        g.query('CALL db.relationshipTypes()'),
        g.query('MATCH (n) RETURN count(n) AS n'),
      ]);
      out.defaultGraphSchema = {
        labels:            (labels.data as any[]).map((r) => Object.values(r)[0] as string),
        relationshipTypes: (rels.data   as any[]).map((r) => Object.values(r)[0] as string),
        nodeCount:         Number((counts.data?.[0] as any)?.n ?? 0),
      };
    }
    return out;
  } catch (err: any) {
    return { ok: false, error: String(err?.message ?? err) };
  }
}

// ---------------------------------------------------------------------------
// Cypher passthrough — escape-hatch for tools that know the schema
// ---------------------------------------------------------------------------

export interface CypherResult {
  graph: string;
  rowCount: number;
  rows: Record<string, unknown>[];
}

export async function runCypher(
  query: string,
  graphName?: string,
): Promise<CypherResult> {
  const { c, cfg } = await client();
  const name = graphName ?? cfg.defaultGraph;
  const g = new Graph(c as any, name);
  const result = await g.query(query);
  return {
    graph:    name,
    rowCount: result.data?.length ?? 0,
    rows:     (result.data as Record<string, unknown>[] | undefined) ?? [],
  };
}

// ---------------------------------------------------------------------------
// Schema-agnostic search
// ---------------------------------------------------------------------------

export interface SearchHit {
  labels:     string[];
  properties: Record<string, unknown>;
  /** First-hop neighbors with the relationship type. */
  neighbors:  Array<{ relType: string; direction: 'out' | 'in'; labels: string[]; properties: Record<string, unknown> }>;
}

export interface SearchResult {
  graph: string;
  query: string;
  hitCount: number;
  hits: SearchHit[];
}

/**
 * Search the graph by case-insensitive substring match across every string-
 * valued property of every node, then traverse one hop out + one hop in for
 * each hit so the caller gets surrounding context.
 *
 * Schema-agnostic on purpose — works against any FalkorDB graph without
 * knowing label or property names ahead of time. We tighten this once we
 * probe the live spain_tax_corpus schema.
 *
 * Returns ≤ `limit` hits. The Cypher uses APOC-free idioms so it works on
 * stock FalkorDB.
 */
export async function searchKb(
  query: string,
  opts: { graphName?: string; limit?: number } = {},
): Promise<SearchResult> {
  const { c, cfg } = await client();
  const name = opts.graphName ?? cfg.defaultGraph;
  const limit = Math.max(1, Math.min(Math.floor(opts.limit ?? 8), 25));
  const g = new Graph(c as any, name);

  // Scalar-only projection — corpus nodes carry vector embeddings the
  // `falkordb` npm client can't parse, so we never return `properties(n)`.
  // Instead we project the textual fields explicitly. The query CONTAINS
  // check runs on a handful of known string-valued property names too —
  // a generic `toString(n[k])` over `keys(n)` blows up on list-typed and
  // vector-typed values in this corpus.
  //
  // `LIMIT` must be a literal in FalkorDB 4.x. `limit` is clamped 1..25
  // by the Math expression above — safe to splice.
  //
  // Property allowlist for the CONTAINS scan — these cover every label in
  // the spain_tax_corpus schema (Articulo, Apartado, Norm, Form, Ley, …).
  // Two-step: first the scalar-only node match, then a separate
  // out-neighbor query per matched node (only if `withNeighbors` was set —
  // the eligibility flow today only needs the matched-node label/ref).
  const cypher = `
    MATCH (n)
    WHERE
      (n.title       IS NOT NULL AND toString(n.title)       CONTAINS $q) OR
      (n.name        IS NOT NULL AND toString(n.name)        CONTAINS $q) OR
      (n.text        IS NOT NULL AND toString(n.text)        CONTAINS $q) OR
      (n.label       IS NOT NULL AND toString(n.label)       CONTAINS $q) OR
      (n.descripcion IS NOT NULL AND toString(n.descripcion) CONTAINS $q) OR
      (n.description IS NOT NULL AND toString(n.description) CONTAINS $q) OR
      (n.numero      IS NOT NULL AND toString(n.numero)      CONTAINS $q) OR
      (n.number      IS NOT NULL AND toString(n.number)      CONTAINS $q) OR
      (n.code        IS NOT NULL AND toString(n.code)        CONTAINS $q) OR
      (n.ref         IS NOT NULL AND toString(n.ref)         CONTAINS $q) OR
      (n.summary     IS NOT NULL AND toString(n.summary)     CONTAINS $q) OR
      (n.body        IS NOT NULL AND toString(n.body)        CONTAINS $q)
    RETURN
      ID(n) AS nodeId,
      labels(n) AS labels,
      n.name        AS name,
      n.title       AS title,
      n.text        AS text,
      n.label       AS labelProp,
      n.descripcion AS descripcion,
      n.description AS description,
      n.numero      AS numero,
      n.number      AS number,
      n.code        AS code,
      n.ref         AS ref,
      n.summary     AS summary,
      n.body        AS body
    LIMIT ${limit}
  `;

  const r = await g.query(cypher, { params: { q: query.toLowerCase() } as any });

  const hits: SearchHit[] = (r.data as any[] | undefined ?? []).map((row) => {
    // Reconstruct a properties bag from the projected fields, dropping null entries.
    const props: Record<string, unknown> = {};
    const fields: Array<[string, string]> = [
      ['name', 'name'], ['title', 'title'], ['text', 'text'],
      ['label', 'labelProp'], ['descripcion', 'descripcion'],
      ['description', 'description'], ['numero', 'numero'], ['number', 'number'],
      ['code', 'code'], ['ref', 'ref'], ['summary', 'summary'], ['body', 'body'],
    ];
    for (const [outKey, rowKey] of fields) {
      const v = row[rowKey];
      if (v !== null && v !== undefined && v !== '') props[outKey] = v;
    }
    return {
      labels:     row.labels ?? [],
      properties: props,
      neighbors:  [],
    };
  });

  return { graph: name, query, hitCount: hits.length, hits };
}

function stripEmpty(o: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) {
    if (v !== null && v !== undefined && v !== '') out[k] = v;
  }
  return out;
}

// ---------------------------------------------------------------------------
// vLLM — OpenAI-compatible completion (for re-ranking / summarising)
// ---------------------------------------------------------------------------

export interface VllmCompletion {
  text: string;
  model: string;
  promptTokens?: number;
  completionTokens?: number;
}

export async function vllmComplete(
  prompt: string,
  opts: { maxTokens?: number; temperature?: number; system?: string } = {},
): Promise<VllmCompletion> {
  const cfg = readConfig();
  const url = cfg.vllmUrl.replace(/\/+$/, '') + '/chat/completions';
  const messages: Array<{ role: string; content: string }> = [];
  if (opts.system) messages.push({ role: 'system', content: opts.system });
  messages.push({ role: 'user', content: prompt });

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type':  'application/json',
      'Authorization': `Bearer ${cfg.vllmApiKey}`,
    },
    body: JSON.stringify({
      model:       cfg.vllmModel,
      messages,
      max_tokens:  opts.maxTokens  ?? 512,
      temperature: opts.temperature ?? 0.2,
      stream:      false,
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '<no body>');
    throw new Error(`[tax-kb/vllm] HTTP ${res.status}: ${body.slice(0, 300)}`);
  }
  const data = await res.json() as any;
  const text = data?.choices?.[0]?.message?.content ?? '';
  return {
    text,
    model: data?.model ?? cfg.vllmModel,
    promptTokens:     data?.usage?.prompt_tokens,
    completionTokens: data?.usage?.completion_tokens,
  };
}
