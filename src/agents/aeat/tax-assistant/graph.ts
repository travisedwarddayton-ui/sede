/**
 * Personalised Tax Advisor — engineered LangGraph (Sede pattern).
 *
 * Six nodes:
 *
 *   load_user_context  →  search_corpus  →  rerank_hits  →
 *   compose_grounded_prompt  →  vllm_synthesize  →  persist_and_return
 *
 * Every Sede agent calls this through `ask_personalized_tax_question` for
 * any rule / definition / threshold / deadline question. Two grounding
 * sources combine on every call:
 *
 *   1. The tenant's persisted graph (db_<tenantId>) — :BeckhamSignal,
 *      :CalendarioItem + :FilerKind nodes already written by the other
 *      LangGraphs. Provides the user's situation.
 *
 *   2. The Spain Tax KB corpus (spain_tax_corpus + per-tenant
 *      spain_tax_<tenantId>) — read via searchKb. Provides the rules.
 *
 * The vLLM synthesis step is constrained: the prompt instructs the model
 * to answer ONLY from the cited corpus nodes + the user-context facts,
 * and to refuse if neither covers the question. No general-knowledge
 * fallback — un-grounded vLLM is the layer that thinks Modelo 151 is
 * Mexican beer.
 *
 * Every Q&A is persisted to db_<tenantId> as :TaxQuery -[:CITES]-> a
 * lightweight :CitedNode + -[:GROUNDED_IN_CONTEXT]-> the user-context
 * facts used. Over time this gives Sede a per-user Q&A history graph
 * usable as additional RAG context on future questions.
 */

import { StateGraph, Annotation, START, END } from '@langchain/langgraph';
import { graphQuery, graphWrite } from '../../../core/db/graph.js';
import { searchKb, vllmComplete } from '../../../core/tax-kb/client.js';
import { bumpActivity } from '../../../core/profile/profile.js';
import type { TenantId } from '../../../core/types/branded.js';

// ---------------------------------------------------------------------------
// Inputs / outputs
// ---------------------------------------------------------------------------

export interface TaxAssistantInput {
  tenantId:  TenantId;
  question:  string;
  /** Override the synthesis language. Default 'auto' picks Spanish if the
   *  question contains Spanish stop-words, English otherwise. */
  language?: 'es' | 'en' | 'auto';
}

export interface UserContextFact {
  source:  string;   // e.g. 'BeckhamSignal/PROFILE_SHAPE', 'FilerKind/autonomo'
  fact:    string;
  detail?: string;
}

export interface CorpusCitation {
  scope:      'tenant' | 'corpus';
  label:      string;
  title:      string;
  snippet:    string;
  properties: Record<string, unknown>;
}

export interface TaxAssistantResult {
  question:    string;
  answer:      string;
  language:    'es' | 'en';
  userContext: UserContextFact[];
  citations:   CorpusCitation[];
  /** True if the answer was synthesised from real citations + context.
   *  False if neither layer returned anything and we returned a refusal. */
  grounded:    boolean;
  vllmModel?:  string;
  promptTokens?:     number;
  completionTokens?: number;
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const State = Annotation.Root({
  input:        Annotation<TaxAssistantInput>({ default: () => ({} as any), reducer: (_, v) => v }),
  language:     Annotation<'es' | 'en'>({ default: () => 'en', reducer: (_, v) => v }),

  userContext:  Annotation<UserContextFact[]>({ default: () => [], reducer: (_, v) => v }),
  corpusHits:   Annotation<CorpusCitation[]>({ default: () => [], reducer: (_, v) => v }),
  tenantHits:   Annotation<CorpusCitation[]>({ default: () => [], reducer: (_, v) => v }),
  reranked:     Annotation<CorpusCitation[]>({ default: () => [], reducer: (_, v) => v }),
  groundedPrompt: Annotation<string>({ default: () => '', reducer: (_, v) => v }),
  vllmResponse: Annotation<{ text: string; model: string; promptTokens?: number; completionTokens?: number } | null>({
    default: () => null, reducer: (_, v) => v,
  }),

  result:       Annotation<TaxAssistantResult | null>({ default: () => null, reducer: (_, v) => v }),
});

type S = typeof State.State;
type U = Partial<S>;

// ---------------------------------------------------------------------------
// Node 1 — load the user's situation from their tenant graph
// ---------------------------------------------------------------------------

async function load_user_context(s: S): Promise<U> {
  const tenantId = s.input.tenantId;
  const facts: UserContextFact[] = [];

  // Detect language from the raw question — used downstream for prompt + answer
  const lang: 'es' | 'en' =
    s.input.language === 'es' ? 'es' :
    s.input.language === 'en' ? 'en' :
    detectLanguage(s.input.question);

  // FilerKind nodes from the most recent Calendario run
  try {
    const rows = await graphQuery<any>(
      tenantId,
      `MATCH (fk:FilerKind { detected: true })
       RETURN fk.kind AS kind, fk.confidence AS confidence, fk.rationale AS rationale
       LIMIT 20`,
    );
    for (const r of rows) {
      facts.push({
        source: `FilerKind/${r.kind}`,
        fact:   `Detected filer kind: ${r.kind} (confidence ${r.confidence})`,
        detail: String(r.rationale ?? ''),
      });
    }
  } catch { /* no Calendario run yet — skip */ }

  // BeckhamSignal nodes — the proactive advisory verdict per gate
  try {
    const rows = await graphQuery<any>(
      tenantId,
      `MATCH (sig:BeckhamSignal)
       WHERE sig.status <> 'unknown'
       RETURN sig.code AS code, sig.label AS label, sig.status AS status,
              sig.confidence AS confidence, sig.finding AS finding
       LIMIT 10`,
    );
    for (const r of rows) {
      facts.push({
        source: `BeckhamSignal/${r.code}`,
        fact:   `Beckham ${r.label}: ${r.status} (${r.confidence})`,
        detail: String(r.finding ?? ''),
      });
    }
  } catch { /* no Beckham run yet — skip */ }

  // CalendarioItem nodes — applicable modelos with next due dates
  try {
    const rows = await graphQuery<any>(
      tenantId,
      `MATCH (it:CalendarioItem)
       WHERE it.nextDue IS NOT NULL AND it.nextDue <> ''
       RETURN it.code AS code, it.title AS title,
              it.nextDue AS nextDue, it.daysUntilNext AS daysUntilNext
       ORDER BY it.daysUntilNext
       LIMIT 10`,
    );
    for (const r of rows) {
      facts.push({
        source: `CalendarioItem/${r.code}`,
        fact:   `Modelo ${r.code} applies — next due ${r.nextDue} (${r.daysUntilNext} days)`,
        detail: String(r.title ?? ''),
      });
    }
  } catch { /* no Calendario items — skip */ }

  return { language: lang, userContext: facts };
}

function detectLanguage(q: string): 'es' | 'en' {
  const s = q.toLowerCase();
  // Spanish stop-word / pattern detection — cheap heuristic, biased toward 'es'
  // so a Spanish question reliably gets a Spanish answer.
  const esTokens = [
    'qué', 'cómo', 'cuándo', 'dónde', 'quién', 'por qué', 'porqué', 'cuánto',
    'el ', 'la ', 'los ', 'las ', 'un ', 'una ', 'unos ', 'unas ',
    'que ', 'de ', 'del ', 'en ', 'para ', 'con ', 'por ', 'sobre ',
    'modelo ', 'régimen', 'declaración', 'tributario', 'iva', 'irpf',
    'autónomo', 'aeat', 'plazo', 'fecha',
  ];
  let hits = 0;
  for (const t of esTokens) if (s.includes(t)) hits += 1;
  return hits >= 2 ? 'es' : 'en';
}

// ---------------------------------------------------------------------------
// Node 2 — search the corpus (shared) AND the tenant's own KB graph
// ---------------------------------------------------------------------------

async function search_corpus(s: S): Promise<U> {
  const corpusGraph = process.env.SEDE_TAX_KB_DEFAULT_GRAPH ?? 'spain_tax_corpus';
  const tenantGraph = `spain_tax_${String(s.input.tenantId).replace(/[^a-zA-Z0-9]/g, '_')}`;

  // Run multiple query variants — the corpus indexes terms in Spanish, and
  // the user may have asked in English. We also try a "term extraction"
  // shortcut: pull every word longer than 4 chars + every modelo code.
  const variants = expandQueryVariants(s.input.question);

  const corpusHits: CorpusCitation[] = [];
  const tenantHits: CorpusCitation[] = [];
  const seenCorpus = new Set<string>();
  const seenTenant = new Set<string>();

  for (const v of variants) {
    try {
      const [cr, tr] = await Promise.all([
        searchKb(v, { limit: 4, graphName: corpusGraph }).catch(() => null),
        searchKb(v, { limit: 4, graphName: tenantGraph }).catch(() => null),
      ]);
      for (const h of cr?.hits ?? []) {
        const key = `${h.labels.join(',')}::${JSON.stringify(h.properties).slice(0, 200)}`;
        if (seenCorpus.has(key)) continue;
        seenCorpus.add(key);
        corpusHits.push(toCitation(h, 'corpus'));
      }
      for (const h of tr?.hits ?? []) {
        const key = `${h.labels.join(',')}::${JSON.stringify(h.properties).slice(0, 200)}`;
        if (seenTenant.has(key)) continue;
        seenTenant.add(key);
        tenantHits.push(toCitation(h, 'tenant'));
      }
    } catch { /* fail-soft per variant */ }
    if (corpusHits.length >= 12 && tenantHits.length >= 4) break;
  }

  return { corpusHits, tenantHits };
}

function expandQueryVariants(q: string): string[] {
  const out: string[] = [];
  const trimmed = q.trim();
  if (trimmed) out.push(trimmed);

  // Modelo codes
  const modeloMatches = trimmed.match(/\bmodelo\s*0?(\d{2,3})\b/gi);
  if (modeloMatches) for (const m of modeloMatches) out.push(m.replace(/\s+/g, ' '));

  // Article references
  const artMatches = trimmed.match(/\bart(?:\.|í?culo)?\s*\d+[a-z]?\b/gi);
  if (artMatches) for (const m of artMatches) out.push(m);

  // English → Spanish term mappings — common cases the corpus only indexes in Spanish
  const enToEs: Array<[RegExp, string]> = [
    [/\bbeckham\b/i,                       'trabajadores desplazados'],
    [/\b(special|impatriate|impat).*regime\b/i, 'régimen especial'],
    [/\bforeign\s+asset/i,                 'bienes en el extranjero'],
    [/\bwealth\s+tax\b/i,                  'impuesto sobre el patrimonio'],
    [/\b(income\s+tax|personal\s+income)\b/i, 'IRPF'],
    [/\bvat\b/i,                           'IVA'],
    [/\bself[\s-]?employed\b/i,            'autónomo'],
    [/\bquarterly\b/i,                     'trimestral'],
    [/\bannual\b/i,                        'anual'],
    [/\bdeadline\b/i,                      'plazo'],
    [/\bpenalty\b/i,                       'sanción'],
  ];
  for (const [rx, replacement] of enToEs) {
    if (rx.test(trimmed)) out.push(replacement);
  }

  // Long-word fallback — pull each content word > 5 chars (skip stopwords)
  const stop = new Set(['about','where','which','should','would','could','please','question','spanish','spain']);
  const longWords = trimmed
    .toLowerCase()
    .split(/[^a-záéíóúñü0-9]+/)
    .filter((w) => w.length >= 6 && !stop.has(w));
  for (const w of longWords.slice(0, 3)) out.push(w);

  // Dedupe, preserve order
  return Array.from(new Set(out));
}

function toCitation(h: any, scope: 'tenant' | 'corpus'): CorpusCitation {
  const p = h?.properties ?? {};
  const title = String(p.title ?? p.name ?? p.ref ?? p.numero ?? p.code ?? '(no title)');
  const snippetSource = String(p.text ?? p.description ?? p.descripcion ?? p.body ?? p.summary ?? title);
  return {
    scope,
    label:      h?.labels?.[0] ?? '(no label)',
    title:      title.slice(0, 200),
    snippet:    snippetSource.slice(0, 400),
    properties: p,
  };
}

// ---------------------------------------------------------------------------
// Node 3 — rerank: tenant-graph hits first, then corpus by relevance
// ---------------------------------------------------------------------------

function rerank_hits(s: S): U {
  // Score corpus hits by how many question keywords appear in the snippet.
  const qLower = s.input.question.toLowerCase();
  const keywords = Array.from(new Set(
    qLower.split(/[^a-záéíóúñü0-9]+/).filter((w) => w.length >= 4),
  ));

  const scoreHit = (c: CorpusCitation): number => {
    const text = `${c.title} ${c.snippet}`.toLowerCase();
    let s = 0;
    for (const k of keywords) if (text.includes(k)) s += 1;
    return s;
  };

  const sortedCorpus = [...s.corpusHits].sort((a, b) => scoreHit(b) - scoreHit(a));
  // Tenant-graph hits always rank above corpus hits — they are the user's
  // own enrichments and therefore more authoritative for their situation.
  const reranked = [
    ...s.tenantHits,
    ...sortedCorpus,
  ].slice(0, 8);

  return { reranked };
}

// ---------------------------------------------------------------------------
// Node 4 — compose a grounded prompt for vLLM
// ---------------------------------------------------------------------------

function compose_grounded_prompt(s: S): U {
  const sys = s.language === 'es'
    ? PROMPT_SYSTEM_ES
    : PROMPT_SYSTEM_EN;

  const userBlock = s.userContext.length === 0
    ? (s.language === 'es' ? 'Situación personal del usuario: no hay datos disponibles aún.' : 'User situation: no data on file yet.')
    : (s.language === 'es' ? 'Situación personal del usuario (extraída del grafo del tenant):' : 'User situation (extracted from the tenant graph):');

  const userFacts = s.userContext
    .map((f, i) => `  ${i + 1}. [${f.source}] ${f.fact}${f.detail ? ` — ${f.detail.slice(0, 200)}` : ''}`)
    .join('\n');

  const citationsBlock = s.reranked.length === 0
    ? (s.language === 'es' ? 'No se encontraron citas en el corpus oficial. Responde "No tengo regla aplicable en el corpus" si no puedes responder solo con la situación del usuario.' : 'No corpus citations found. Refuse to answer if neither the user situation nor general logic suffices.')
    : (s.language === 'es' ? 'Citas del corpus oficial (Spain Tax KB):' : 'Official corpus citations (Spain Tax KB):');

  const citationsText = s.reranked
    .map((c, i) => `  [${i + 1}] (${c.scope}) ${c.label} — ${c.title}\n      ${c.snippet}`)
    .join('\n');

  const askLabel = s.language === 'es' ? 'Pregunta del usuario' : 'User question';

  const prompt = [
    sys,
    '',
    userBlock,
    userFacts,
    '',
    citationsBlock,
    citationsText,
    '',
    `${askLabel}: ${s.input.question}`,
  ].join('\n').trim();

  return { groundedPrompt: prompt };
}

const PROMPT_SYSTEM_EN = `You are Sede's personalised Spanish-tax advisor. You answer ONLY using:
  (a) the user's situation (the numbered "User situation" facts below), AND
  (b) the numbered "Official corpus citations" below (Spain Tax KB).

Citation rules — these are not optional:
  - For each rule statement you make, cite [N] where N is the EXACT corpus citation number from the list below.
  - For each user-situation statement, cite the [source] tag verbatim (e.g. [BeckhamSignal/PROFILE_SHAPE]).
  - NEVER invent [N] numbers. If a rule isn't in the cited list, don't state it.
  - If the corpus list is empty, state rules only when you can quote the corresponding [source] from user context; otherwise say "no corpus citation supports this".
  - If neither (a) nor (b) supports an answer, reply "I don't have a grounded answer for that — connect Holded or refresh the calendar to seed your profile, or ask a more specific question". Do NOT use general knowledge.
  - Maximum 4 short paragraphs. No bullet salad. No greetings.
  - End with one concrete next action the user can take in Sede.`;

const PROMPT_SYSTEM_ES = `Eres el asesor fiscal personalizado de Sede. Solo respondes usando:
  (a) la situación del usuario (los hechos numerados "Situación personal" abajo), Y
  (b) las citas numeradas "Citas del corpus oficial" abajo (Spain Tax KB).

Reglas de cita — no son opcionales:
  - Cada afirmación de regla DEBE citar [N] usando el número EXACTO de la lista de citas.
  - Cada afirmación sobre el usuario debe citar el tag [source] literal (p.ej. [BeckhamSignal/PROFILE_SHAPE]).
  - NUNCA inventes números [N]. Si una regla no está en la lista citada, no la afirmes.
  - Si la lista de corpus está vacía, solo afirma reglas si puedes citar el [source] del contexto del usuario; si no, di "ninguna cita del corpus respalda esto".
  - Si ni (a) ni (b) sustentan una respuesta, responde "No tengo una respuesta fundamentada para eso — conecta Holded o refresca el calendario para construir tu perfil, o haz una pregunta más específica". NO uses conocimiento general.
  - Máximo 4 párrafos cortos. Sin listas inútiles. Sin saludos.
  - Termina con una acción concreta que el usuario pueda dar en Sede.`;

// ---------------------------------------------------------------------------
// Node 5 — call vLLM to synthesise the answer
// ---------------------------------------------------------------------------

async function vllm_synthesize(s: S): Promise<U> {
  // Bail with a non-vLLM refusal if no grounding is available — no point
  // burning a vLLM call to get hallucinations.
  if (s.userContext.length === 0 && s.reranked.length === 0) {
    return {
      vllmResponse: {
        text: s.language === 'es'
          ? 'No tengo aún ni el contexto del usuario ni citas del corpus para responder esto. Conecta Holded y refresca el calendario para empezar a construir tu perfil.'
          : 'I have neither user context nor corpus citations to answer this yet. Connect Holded and refresh the calendar to start building your profile.',
        model: 'sede-refusal',
      },
    };
  }

  try {
    const v = await vllmComplete(s.groundedPrompt, {
      maxTokens:   500,
      temperature: 0.1,
    });
    return {
      vllmResponse: {
        text:             v.text,
        model:            v.model,
        promptTokens:     v.promptTokens,
        completionTokens: v.completionTokens,
      },
    };
  } catch (err: any) {
    return {
      vllmResponse: {
        text: s.language === 'es'
          ? `El modelo de síntesis (vLLM) no está disponible: ${String(err?.message ?? err).slice(0, 200)}. Las citas del corpus se devuelven igualmente como referencia.`
          : `Synthesis model (vLLM) unavailable: ${String(err?.message ?? err).slice(0, 200)}. The corpus citations are still returned below for reference.`,
        model: 'sede-fallback',
      },
    };
  }
}

// ---------------------------------------------------------------------------
// Node 6 — persist Q&A to the tenant graph and return
// ---------------------------------------------------------------------------

async function persist_and_return(s: S): Promise<U> {
  const tenantId = s.input.tenantId;
  const v = s.vllmResponse!;
  const now = new Date().toISOString();

  const grounded = !!(s.userContext.length || s.reranked.length) && v.model !== 'sede-refusal';

  // Persist :TaxQuery node + :CITES edges to lightweight :CitedCorpusNode
  // (we don't replicate the corpus into the tenant graph — we just record
  // an identity reference so future RAG can retrieve "did we already
  // ground this kind of question against this corpus node?").
  try {
    await graphWrite(
      tenantId,
      `CREATE (q:TaxQuery {
         askedAt:    $now,
         question:   $question,
         language:   $language,
         answer:     $answer,
         model:      $model,
         grounded:   $grounded
       })`,
      {
        now,
        question:  s.input.question.slice(0, 1000),
        language:  s.language,
        answer:    v.text.slice(0, 4000),
        model:     v.model,
        grounded,
      },
    );
    for (const c of s.reranked) {
      const refId = `${c.scope}::${c.label}::${(c.title ?? '').slice(0, 200)}`;
      await graphWrite(
        tenantId,
        `MATCH (q:TaxQuery { askedAt: $now })
         MERGE (n:CitedCorpusNode { refId: $refId })
         SET n.label = $label, n.title = $title, n.scope = $scope
         CREATE (q)-[:CITES]->(n)`,
        { now, refId, label: c.label, title: c.title.slice(0, 300), scope: c.scope },
      );
    }
    for (const f of s.userContext) {
      await graphWrite(
        tenantId,
        `MATCH (q:TaxQuery { askedAt: $now })
         CREATE (c:UserContextFact { source: $source, fact: $fact, detail: $detail })
         CREATE (q)-[:GROUNDED_IN_CONTEXT]->(c)`,
        { now, source: f.source, fact: f.fact, detail: f.detail ?? '' },
      );
    }
  } catch { /* persistence is best-effort — answer is the user value */ }

  // Bump the consolidated profile activity counter (best-effort).
  try {
    await bumpActivity(tenantId, 'taxQueriesCount', 'lastTaxQueryAt');
  } catch { /* profile collection not provisioned yet — non-fatal */ }

  const result: TaxAssistantResult = {
    question:    s.input.question,
    answer:      v.text,
    language:    s.language,
    userContext: s.userContext,
    citations:   s.reranked,
    grounded,
    vllmModel:   v.model,
    promptTokens:     v.promptTokens,
    completionTokens: v.completionTokens,
  };
  return { result };
}

// ---------------------------------------------------------------------------
// Graph wiring
// ---------------------------------------------------------------------------

export function buildTaxAssistantGraph() {
  const g = new StateGraph(State)
    .addNode('load_user_context',       load_user_context)
    .addNode('search_corpus',           search_corpus)
    .addNode('rerank_hits',             rerank_hits)
    .addNode('compose_grounded_prompt', compose_grounded_prompt)
    .addNode('vllm_synthesize',         vllm_synthesize)
    .addNode('persist_and_return',      persist_and_return);

  g.addEdge(START,                       'load_user_context');
  g.addEdge('load_user_context',         'search_corpus');
  g.addEdge('search_corpus',             'rerank_hits');
  g.addEdge('rerank_hits',               'compose_grounded_prompt');
  g.addEdge('compose_grounded_prompt',   'vllm_synthesize');
  g.addEdge('vllm_synthesize',           'persist_and_return');
  g.addEdge('persist_and_return',        END);

  return g.compile();
}

export async function runTaxAssistant(input: TaxAssistantInput): Promise<TaxAssistantResult> {
  const graph = buildTaxAssistantGraph();
  const final = await graph.invoke({ input });
  if (!final.result) throw new Error('Tax assistant returned no result');
  return final.result;
}
