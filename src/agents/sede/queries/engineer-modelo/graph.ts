/**
 * Sede query: engineer_modelo — tax-structure what-if engine.
 *
 * Dispatcher around the per-modelo what-if engines. Today only Modelo 303
 * has a fully engineered LangGraph; 130 / 100 / 151 / 720 / 390 / 349
 * return a "not yet built" stub with a roadmap note.
 *
 *   route_modelo            ← dispatch on modeloCode
 *   run_303_whatif | stub   ← invoke the right engine
 *   wrap_result             ← normalise into QueryResult shape
 *
 * The user calls this via natural language — "explore my IVA scenarios
 * for Q2" — and the unified Sede agent passes modeloCode + period into
 * this graph. Adding new modelos is purely a new case in route_modelo +
 * a new engine under src/agents/aeat/modelos/<code>/.
 */

import { StateGraph, Annotation, START, END } from '@langchain/langgraph';

import { runModelo303WhatIf } from '../../../aeat/modelos/303/graph.js';
import type { TenantId } from '../../../../core/types/branded.js';
import type { QueryChartSpec, QueryResult, QueryDiagnostics } from '../types.js';

export interface EngineerModeloInput {
  tenantId: TenantId;
  modeloCode: string;
  year?:    number;
  quarter?: 1 | 2 | 3 | 4;
}

const STATUS: Record<string, { built: boolean; description: string }> = {
  '303': { built: true,  description: 'IVA trimestral — full what-if engine with scenario fan-out + comparison.' },
  '130': { built: false, description: 'IRPF fraccionado trimestral — autónomo only. Engine on the roadmap.' },
  '100': { built: false, description: 'Renta IRPF anual — Renta WEB is a wizard, not a fichero upload. Engine on the roadmap.' },
  '151': { built: false, description: 'IRPF Beckham anual — engine on the roadmap.' },
  '720': { built: false, description: 'Bienes y derechos en el extranjero — informativa. Engine on the roadmap.' },
  '349': { built: false, description: 'Operaciones intracomunitarias — informativa. Engine on the roadmap.' },
  '390': { built: false, description: 'Resumen anual IVA — roll-up of 4 quarterly 303s. Engine on the roadmap.' },
};

const State = Annotation.Root({
  input:  Annotation<EngineerModeloInput>({ default: () => ({} as any), reducer: (_, v) => v }),
  result: Annotation<QueryResult | null>({ default: () => null, reducer: (_, v) => v }),
});
type S = typeof State.State;
type U = Partial<S>;

async function dispatch(s: S): Promise<U> {
  const code = String(s.input.modeloCode ?? '').trim();
  const meta = STATUS[code];

  if (!meta) {
    return { result: makeUnknownResult(s.input.tenantId, code) };
  }
  if (!meta.built) {
    return { result: makeStubResult(s.input.tenantId, code, meta.description) };
  }

  // Built engines
  if (code === '303') {
    const now = new Date();
    const year    = s.input.year    ?? now.getUTCFullYear();
    const quarter = s.input.quarter ?? ((Math.floor(now.getUTCMonth() / 3) + 1) as 1 | 2 | 3 | 4);
    const engineResult = await runModelo303WhatIf({ tenantId: s.input.tenantId, period: { year, quarter } });

    // The Modelo303 engine already produces a rich chartManifest. We forward
    // it under the unified QueryResult envelope.
    const diagnostics: QueryDiagnostics = {
      primitivesRun: [{ name: 'modelo_303_whatif', ok: true, durationMs: 0 }],
      notes: [
        `period:${year}Q${quarter}`,
        `scenarios:${engineResult.diagnostics.scenariosComputed}`,
        `feasible:${engineResult.diagnostics.feasibleCount}`,
      ],
    };
    return {
      result: {
        query: 'engineer_modelo',
        tenantId: s.input.tenantId,
        summary: engineResult.summary,
        chartManifest: engineResult.chartManifest as unknown as QueryChartSpec[],
        diagnostics,
      },
    };
  }

  // Shouldn't reach
  return { result: makeUnknownResult(s.input.tenantId, code) };
}

function makeStubResult(tenantId: TenantId, code: string, description: string): QueryResult {
  return {
    query: 'engineer_modelo',
    tenantId,
    summary: `Modelo ${code} engine is not yet built. ${description}`,
    chartManifest: [
      {
        type: 'status_kpi',
        title: `Modelo ${code}`,
        subtitle: 'Engine on the roadmap',
        status: 'Not yet built',
        severity: 'idle',
      },
      {
        type: 'table',
        title: 'Roadmap status',
        columns: ['Modelo', 'Status', 'Notes'],
        rows: Object.entries(STATUS).map(([c, m]) => [
          `Modelo ${c}`,
          m.built ? '✓ built' : 'roadmap',
          m.description,
        ]),
      },
    ],
    diagnostics: { primitivesRun: [], notes: [`stub_modelo:${code}`] },
  };
}

function makeUnknownResult(tenantId: TenantId, code: string): QueryResult {
  return {
    query: 'engineer_modelo',
    tenantId,
    summary: `Modelo ${code || '(blank)'} is not in the engine catalog. Supported codes: ${Object.keys(STATUS).join(', ')}.`,
    chartManifest: [{
      type: 'status_kpi',
      title: 'Unsupported modelo',
      subtitle: 'No engine registered for this code',
      status: code || '(blank)',
      severity: 'bad',
    }],
    diagnostics: { primitivesRun: [], notes: [`unknown_modelo:${code}`] },
  };
}

export function buildEngineerModeloGraph() {
  const g = new StateGraph(State).addNode('dispatch', dispatch);
  g.addEdge(START,      'dispatch');
  g.addEdge('dispatch', END);
  return g.compile();
}

export async function engineerModelo(input: EngineerModeloInput): Promise<QueryResult> {
  const graph = buildEngineerModeloGraph();
  const final = await graph.invoke({ input });
  if (!final.result) throw new Error('engineer_modelo produced no result');
  return final.result;
}
