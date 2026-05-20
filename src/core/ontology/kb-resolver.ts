/**
 * Spain Tax KB resolver — vLLM-assisted query expansion + re-ranking.
 *
 * Problem: substring search on the corpus misses when the user-facing
 * label ("Modelo 303") doesn't match the corpus title ("autoliquidación
 * del Impuesto sobre el Valor Añadido"). Pure keyword search returns 0
 * hits for the codes Sede works in.
 *
 * Solution: ask the local Qwen vLLM at 192.168.1.50:8200 to generate
 * Spanish corpus-shaped query variants for each entity, then re-rank
 * the union of hits to pick the canonical rule.
 *
 *   resolveKbRule(entityLabel, hint)
 *     → vLLM: "give me 3 Spanish phrases an AEAT BOE Orden would use"
 *     → searchKb(variant) × N (parallel, dedupe by id)
 *     → vLLM: "which of these hits is the canonical definition of X?"
 *     → returns the best hit (or null if no relevant hit)
 *
 * Local-LLM-only. Fail-soft — if vLLM is unreachable, falls back to the
 * raw hint string (same behaviour as before).
 */

import { vllmComplete, searchKb, type SearchHit } from '../tax-kb/client.js';

export interface KbResolveResult {
  hit:          SearchHit;
  kbId:         string;
  title:        string;
  snippet:      string;
  matchedQuery: string;
  rerank:       'llm' | 'first-hit';
}

const QUERY_VARIANTS = 3;

/**
 * Resolve a canonical KB rule for an entity. `hint` is what the user sees
 * (e.g. "Modelo 303 — IVA trimestral"). `kind` is a coarse type tag the
 * variant-generator prompt uses to steer phrasing.
 */
export async function resolveKbRule(opts: {
  hint:   string;
  kind:   'modelo' | 'regime' | 'iae' | 'norma' | 'concept';
  limit?: number;
}): Promise<KbResolveResult | null> {
  const limit = opts.limit ?? 5;

  // 1) Generate variants via local Qwen. If vLLM fails, fall back to the
  //    raw hint and one strip-prefix variant.
  let variants: string[];
  try {
    variants = await generateVariants(opts.hint, opts.kind);
  } catch {
    variants = [opts.hint, opts.hint.replace(/^Modelo\s+\d+\s*[—-]?\s*/i, '')];
  }
  if (variants.length === 0) variants = [opts.hint];

  // 2) Run searchKb for each variant in parallel; dedupe hits by id.
  const seen = new Map<string, { hit: SearchHit; matchedQuery: string }>();
  const results = await Promise.all(variants.map(async (v) => {
    try {
      const r = await searchKb(v, { limit });
      return { variant: v, hits: r.hits };
    } catch {
      return { variant: v, hits: [] as SearchHit[] };
    }
  }));
  for (const { variant, hits } of results) {
    for (const h of hits) {
      const id = stableHitId(h);
      if (!seen.has(id)) seen.set(id, { hit: h, matchedQuery: variant });
    }
  }
  if (seen.size === 0) return null;

  const candidates = Array.from(seen.entries()).map(([id, { hit, matchedQuery }]) => ({ id, hit, matchedQuery }));

  // 3) Single hit → no re-rank needed.
  if (candidates.length === 1) {
    const c = candidates[0];
    return packResult(c.id, c.hit, c.matchedQuery, 'first-hit');
  }

  // 4) Multi-hit → ask vLLM to pick the canonical one for this entity.
  try {
    const idx = await rerankHits(opts.hint, opts.kind, candidates);
    if (idx >= 0 && idx < candidates.length) {
      const c = candidates[idx];
      return packResult(c.id, c.hit, c.matchedQuery, 'llm');
    }
  } catch { /* fall through */ }

  // 5) Fallback: first-hit order from variant-zero.
  const c0 = candidates[0];
  return packResult(c0.id, c0.hit, c0.matchedQuery, 'first-hit');
}

// ---------------------------------------------------------------------------
// vLLM helpers
// ---------------------------------------------------------------------------

async function generateVariants(hint: string, kind: string): Promise<string[]> {
  // The corpus uses brief BOE-style titles. Examples:
  //   "Ley 37/1992, de 28 de diciembre, del Impuesto sobre el Valor Añadido"
  //   "Orden HFP/1338/2023, de 13 de diciembre — Modelo 151"
  //   "régimen especial trabajadores desplazados"
  //   "Real Decreto 439/2007 — Reglamento del IRPF"
  // Substring search hits whenever ANY variant is a substring of one of these
  // titles. So we want SHORT phrases (2-6 words) — full sentences miss.
  const system =
    'Eres un experto en BOE y normativa fiscal española. Generas frases CORTAS ' +
    '(2 a 6 palabras) que aparezcan literalmente en el título de una Ley, Real Decreto, ' +
    'u Orden ministerial. Nunca frases largas. Una por línea. Sin numeración ni explicaciones.';
  const prompt =
    `Entidad: ${hint}\n\n` +
    `Devuelve ${QUERY_VARIANTS} frases CORTAS (2-6 palabras cada una), una por línea, ` +
    `que sean substrings literales de títulos BOE. Incluye al menos:\n` +
    `  • el nombre canónico del tributo o régimen (ej. "Impuesto sobre el Valor Añadido")\n` +
    `  • una cita de norma si la conoces (ej. "Ley 37/1992", "Orden HAC/646/2021", "Real Decreto 439/2007")\n` +
    `  • un concepto-clave del título (ej. "régimen especial trabajadores desplazados")\n\n` +
    `Ejemplos correctos (entidad → frases):\n` +
    `  Modelo 303 → "Impuesto sobre el Valor Añadido" / "Ley 37/1992" / "Orden HAC/646/2021"\n` +
    `  Modelo 100 → "Impuesto sobre la Renta de las Personas Físicas" / "Ley 35/2006"\n` +
    `  Modelo 151 → "régimen especial trabajadores desplazados" / "Orden HFP/1338/2023"\n` +
    `  Modelo 720 → "bienes y derechos en el extranjero" / "Orden HAP/72/2013"\n` +
    `  Beckham → "régimen especial trabajadores desplazados" / "artículo 93 LIRPF"`;
  const r = await vllmComplete(prompt, { maxTokens: 220, temperature: 0.2, system });
  const lines = r.text
    .split(/\r?\n/)
    .map((l) => l.replace(/^[\s\-\*\d\.\)\•]+/, '').trim())
    // Strip surrounding quotes the LLM sometimes adds
    .map((l) => l.replace(/^["'«](.+)["'»]$/, '$1').trim())
    .filter((l) => l.length >= 3 && l.length <= 80);
  // Always include the raw hint as one variant for safety.
  const all = [...new Set([hint, ...lines])];
  return all.slice(0, QUERY_VARIANTS + 2);
}

async function rerankHits(
  hint: string,
  kind: string,
  candidates: Array<{ id: string; hit: SearchHit; matchedQuery: string }>,
): Promise<number> {
  const summarized = candidates.map((c, i) => {
    const p = c.hit.properties ?? {};
    const title = String(p.title ?? p.name ?? p.label ?? '(no title)').slice(0, 120);
    const snippet = String(p.text ?? p.summary ?? p.descripcion ?? '').slice(0, 200);
    const labels = c.hit.labels?.join('+') ?? '?';
    return `[${i}] (${labels}) ${title} — ${snippet}`;
  }).join('\n');

  const system =
    'Eres un experto en normativa fiscal española. Te doy una entidad y una lista numerada ' +
    'de candidatos del corpus. Eliges el ÚNICO candidato que define canónicamente la entidad. ' +
    'Responde SOLO con el número entre corchetes, sin texto adicional. Si ninguno encaja, ' +
    'responde [-1].';
  const prompt =
    `Entidad (${kind}): ${hint}\n\nCandidatos:\n${summarized}\n\n¿Cuál define canónicamente la entidad?`;
  const r = await vllmComplete(prompt, { maxTokens: 8, temperature: 0, system });
  const m = r.text.match(/\[?(-?\d+)\]?/);
  if (!m) return -1;
  return parseInt(m[1], 10);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function stableHitId(hit: SearchHit): string {
  const p = hit.properties ?? {};
  return String(
    p.id ?? p.ref ?? p.code ?? p.numero ?? p.number ?? p.title ?? p.name ?? JSON.stringify(p).slice(0, 64),
  );
}

function packResult(
  id: string,
  hit: SearchHit,
  matchedQuery: string,
  rerank: 'llm' | 'first-hit',
): KbResolveResult {
  const p = hit.properties ?? {};
  const title = String(p.title ?? p.name ?? p.label ?? '(no title)').slice(0, 200);
  const snippet = String(p.text ?? p.summary ?? p.descripcion ?? '').slice(0, 280);
  return { hit, kbId: id, title, snippet, matchedQuery, rerank };
}
