/**
 * Sede query: lookup_tax_rule — grounded Spain tax-rule lookup.
 *
 * Thin wrapper around runTaxAssistant — the existing engineered RAG
 * LangGraph that fuses tenant context + Spain Tax KB and forces vLLM
 * to cite [N] for every rule statement.
 *
 *   run_tax_assistant ← grounded RAG produces answer + citations
 *   wrap_for_unified  ← normalise into QueryResult chartManifest
 *
 * Rendered as one prose card + a citations table, never a giant KPI.
 */

import { StateGraph, Annotation, START, END } from '@langchain/langgraph';

import { runTaxAssistant } from '../../../aeat/tax-assistant/graph.js';
import type { TenantId } from '../../../../core/types/branded.js';
import type { QueryChartSpec, QueryResult, QueryDiagnostics } from '../types.js';

export interface LookupTaxRuleInput {
  tenantId: TenantId;
  question: string;
  language?: 'es' | 'en' | 'auto';
}

const State = Annotation.Root({
  input:  Annotation<LookupTaxRuleInput>({ default: () => ({} as any), reducer: (_, v) => v }),
  result: Annotation<QueryResult | null>({ default: () => null, reducer: (_, v) => v }),
});
type S = typeof State.State;
type U = Partial<S>;

async function run_tax_assistant(s: S): Promise<U> {
  const t0 = Date.now();
  const r = await runTaxAssistant({
    tenantId: s.input.tenantId,
    question: s.input.question,
    language: s.input.language ?? 'auto',
  });

  const cards: QueryChartSpec[] = [];

  cards.push({
    type: 'status_kpi',
    title: 'Question',
    subtitle: r.grounded ? `Grounded answer · ${r.language.toUpperCase()}` : 'Refused — no grounding',
    status: s.input.question.slice(0, 100),
    severity: r.grounded ? 'ok' : 'warn',
  });

  cards.push({
    type: 'table',
    title: 'Answer',
    subtitle: r.grounded ? 'Cite-tagged synthesis. Citations table follows.' : 'Sede refused to compose an answer without grounding.',
    columns: ['Answer'],
    rows: [[r.answer]],
  });

  if (r.userContext?.length > 0) {
    cards.push({
      type: 'table',
      title: 'Your context used in the answer',
      subtitle: 'Pulled from this tenant\'s isolated graph.',
      columns: ['Source', 'Fact', 'Detail'],
      rows: r.userContext.slice(0, 10).map((c) => [c.source, c.fact, c.detail ?? '']),
    });
  }

  if (r.citations?.length > 0) {
    cards.push({
      type: 'table',
      title: 'Citations',
      subtitle: `${r.citations.length} corpus hit(s) cited [N] inline above.`,
      columns: ['[N]', 'Scope', 'Label', 'Title'],
      rows: r.citations.slice(0, 12).map((c, i) => [
        `[${i + 1}]`,
        c.scope,
        c.label,
        c.title.slice(0, 80),
      ]),
    });
  }

  const diagnostics: QueryDiagnostics = {
    primitivesRun: [{ name: 'tax_assistant_rag', ok: true, durationMs: Date.now() - t0 }],
    notes: [
      r.grounded ? 'grounded_synthesis' : 'refused_no_grounding',
      `lang:${r.language}`,
      `citations:${r.citations?.length ?? 0}`,
      `context_facts:${r.userContext?.length ?? 0}`,
    ],
  };

  const summary = r.grounded
    ? `Answered with ${r.citations.length} citation(s) from the Spain Tax KB${r.userContext.length > 0 ? ` + ${r.userContext.length} tenant context fact(s)` : ''}.`
    : 'Refused: no grounding available. The Spain Tax KB returned no matching corpus nodes and the tenant graph has no relevant facts.';

  const result: QueryResult = {
    query: 'lookup_tax_rule',
    tenantId: s.input.tenantId,
    summary,
    chartManifest: cards,
    diagnostics,
  };
  return { result };
}

export function buildLookupRuleGraph() {
  const g = new StateGraph(State).addNode('run_tax_assistant', run_tax_assistant);
  g.addEdge(START,               'run_tax_assistant');
  g.addEdge('run_tax_assistant', END);
  return g.compile();
}

export async function lookupTaxRule(input: LookupTaxRuleInput): Promise<QueryResult> {
  const graph = buildLookupRuleGraph();
  const final = await graph.invoke({ input });
  if (!final.result) throw new Error('lookup_tax_rule produced no result');
  return final.result;
}
