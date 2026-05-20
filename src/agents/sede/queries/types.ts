/**
 * Sede unified-agent query types.
 *
 * One agent (`sede`), N engineered query-type LangGraphs behind it. Each
 * graph in src/agents/sede/queries/<slug>/ is a self-contained pipeline
 * that consumes the canonical layer (consolidated user_profile +
 * FalkorDB tenant graph + Spain Tax KB + Holded MCP) and emits a
 * QueryResult with a chart manifest the agent renders inline.
 *
 * The agent doesn't talk to a "system" — it routes user intent to a
 * query type. Cross-system fan-out happens inside each query graph.
 */

import type { TenantId } from '../../../core/types/branded.js';

// ---------------------------------------------------------------------------
// Shared chart spec — same shape across all query types so the renderer
// switch in public/app.js handles every card uniformly.
// ---------------------------------------------------------------------------

export type QueryChartSpec =
  | { type: 'kpi';        title: string; subtitle?: string; unit?: string; value: number; delta?: number; delta_label?: string }
  | { type: 'status_kpi'; title: string; subtitle?: string; status: string; severity: 'ok' | 'warn' | 'bad' | 'idle' }
  | { type: 'pie';        title: string; subtitle?: string; unit?: string; slices: Array<{ name: string; value: number }> }
  | { type: 'bar';        title: string; subtitle?: string; unit?: string; labels: string[]; series: Array<{ name: string; values: number[]; color?: string }> }
  | { type: 'line';       title: string; subtitle?: string; unit?: string; labels: string[]; series: Array<{ name: string; values: number[]; color?: string }> }
  | { type: 'stacked_bar';title: string; subtitle?: string; unit?: string; labels: string[]; series: Array<{ name: string; values: number[]; color?: string }> }
  | { type: 'table';      title: string; subtitle?: string; columns: string[]; rows: any[][] };

export interface QueryDiagnostics {
  /** Which underlying primitives ran successfully vs failed. */
  primitivesRun: Array<{ name: string; ok: boolean; durationMs: number; error?: string }>;
  /** Whether AEAT cert-auth landed (the SelectorAccesos auth-chain blocker). */
  aeatCertAccepted?: boolean;
  /** Whether the AEAT deep parsers produced rich data. */
  aeatRichDataParsed?: boolean;
  /** Anything else the agent should know to phrase the closing sentence. */
  notes?: string[];
}

export interface QueryResult {
  /** Query-type slug — matches the directory name. */
  query:    string;
  tenantId: TenantId;
  /** Plain-English summary the LLM can adapt (don't quote verbatim). */
  summary:  string;
  /** Cards the agent emits via the chart tool in order. */
  chartManifest: QueryChartSpec[];
  diagnostics: QueryDiagnostics;
}

// ---------------------------------------------------------------------------
// Per-query input types — extended by each query subdir as needed.
// ---------------------------------------------------------------------------

export interface BaseQueryInput {
  tenantId: TenantId;
}
