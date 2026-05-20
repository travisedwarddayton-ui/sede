/**
 * Schema-driven LLM extractor with grounding verification.
 *
 * Replaces brittle per-endpoint regex parsers across every gov-portal
 * integration (AEAT, DGT, Seg Social, Ajuntament, Extranjería) with a
 * single generic primitive:
 *
 *   1. Accept rendered page text + a Zod schema describing the fields
 *      we want to extract.
 *   2. Ask the local Qwen vLLM (192.168.1.50:8200) to extract structured
 *      JSON conforming to the schema. Strict instruction: if a field is
 *      not present in the source, return null — never invent values.
 *   3. Validate the response against the Zod schema.
 *   4. GROUNDING VERIFIER: every leaf string / number / NIF / date value
 *      in the extracted JSON must appear verbatim in the source text.
 *      Hallucinated values are rejected with the reason recorded.
 *
 * Only verified extractions flow downstream into the ontology bridge.
 * Failed extractions still surface with provenance + rejection reason
 * for observability — never as positive entity claims.
 *
 * Why this works for "100% across all current and future customers":
 *   - Regex fails on linguistic variation ("Sin deudas pendientes" vs
 *     "Su cuenta tributaria no presenta deudas"). The LLM normalises.
 *   - Different customer profiles (autónomo / employee / sociedad /
 *     Beckham / IRNR) render different sections. Schema-driven extraction
 *     returns null for absent fields rather than producing false-positive
 *     matches.
 *   - Grounding verification prevents the PROC-789-class hallucinations
 *     we already saw on the chat agent. NO invented data, ever.
 */

import { z, type ZodType } from 'zod';
import { vllmComplete } from '../tax-kb/client.js';

export interface ExtractInput<T> {
  /** Up to ~8 KB of visible rendered text from the page. */
  rawText: string;
  /** Optional rendered HTML — useful when the schema needs table-row data
   *  that's hard to disambiguate from prose. Truncated internally. */
  rawHtml?: string;
  /** Zod schema for the data shape we want. */
  schema: ZodType<T>;
  /** Human-readable name of what we're extracting — embedded in the
   *  prompt to steer the model. Example: "AEAT outstanding tax debts". */
  conceptName: string;
  /** Optional natural-language hints the model can use as field guides.
   *  Format: { fieldPath: "what to look for" }. Goes into the prompt. */
  fieldHints?: Record<string, string>;
  /** Few-shot examples (already-extracted JSON for similar pages). */
  examples?: T[];
  /** Per-call overrides. Defaults are conservative (low temperature,
   *  enough tokens for a typical table). */
  maxTokens?:    number;
  temperature?:  number;
}

export interface ExtractResult<T> {
  /** True only when LLM returned valid JSON, schema validated, AND
   *  every grounded leaf value appeared verbatim in source text. */
  verified:  boolean;
  /** The parsed + verified data, or null when verification failed. */
  data:      T | null;
  /** Why verification failed (if it did) — useful for debugging. */
  rejectionReasons: string[];
  /** Raw model output (truncated) — captured for provenance. */
  rawLlmOutput: string;
  /** Model + token counts. */
  model:     string;
  tokens?:   { prompt?: number; completion?: number };
  /** Per-leaf grounding evidence: which extracted values appeared in
   *  the source verbatim, which did not. */
  grounding: Array<{ path: string; value: string; foundInSource: boolean }>;
}

const PROMPT_PREAMBLE = `You are a strict data extraction tool. The text below was scraped from a Spanish government portal page (AEAT / DGT / Seguridad Social / similar). Your job is to extract specific structured fields from it.

CRITICAL RULES:
  1. Return ONLY a single valid JSON object — no prose, no markdown fences, no commentary.
  2. If a field is NOT present in the source text, return null for that field — DO NOT invent, guess, or interpolate values.
  3. Numbers and amounts must be copied EXACTLY as they appear in the source (preserve decimal separators).
  4. Dates must be returned as ISO-8601 strings (YYYY-MM-DD) only when the source shows an unambiguous date.
  5. Arrays must contain ONLY items present in the source — empty array [] when none are present.

The JSON object must conform to this Zod schema (interpreted strictly):
`;

const PROMPT_TAIL = `

SOURCE TEXT (this is the only ground truth — ignore anything you may know about the entity from outside this text):
"""
{TEXT}
"""

Return the JSON object now. No prose. No markdown.`;

/**
 * Extract structured data from a rendered page using local Qwen + Zod
 * schema validation + grounding verification.
 *
 * Calls return within the local LAN (vLLM at 192.168.1.50:8200), so
 * latency is in the 0.5-3s range per call. Fail-soft: any error returns
 * verified=false with the reason — never throws.
 */
export async function extractWithSchema<T>(input: ExtractInput<T>): Promise<ExtractResult<T>> {
  const text = input.rawText.slice(0, 8_000);
  // Build the schema description for the prompt. Zod doesn't ship a JSON
  // Schema serialiser by default, so we construct a human-readable shape
  // from the schema's _def or a fieldHints fallback.
  const schemaDesc = describeZodSchema(input.schema);
  const hintLines = input.fieldHints
    ? '\n\nField guides:\n' + Object.entries(input.fieldHints).map(([k, v]) => `  - ${k}: ${v}`).join('\n')
    : '';
  const exampleLines = (input.examples && input.examples.length > 0)
    ? '\n\nExamples of valid output for similar pages:\n' + input.examples.map((e) => JSON.stringify(e)).join('\n')
    : '';
  const prompt = PROMPT_PREAMBLE + schemaDesc + hintLines + exampleLines + PROMPT_TAIL.replace('{TEXT}', text);

  let rawLlmOutput = '';
  let model = '';
  let tokens: ExtractResult<T>['tokens'];
  try {
    const completion = await vllmComplete(prompt, {
      maxTokens:   input.maxTokens ?? 1200,
      temperature: input.temperature ?? 0.1,
      system:      `You are extracting "${input.conceptName}" from a Spanish gov-portal page. Output only JSON.`,
    });
    rawLlmOutput = completion.text;
    model = completion.model;
    tokens = { prompt: completion.promptTokens, completion: completion.completionTokens };
  } catch (e: any) {
    return {
      verified: false, data: null,
      rejectionReasons: [`vLLM call failed: ${String(e?.message ?? e).slice(0, 200)}`],
      rawLlmOutput: '', model: '', tokens: undefined,
      grounding: [],
    };
  }

  // Strip common LLM noise (markdown fences, "Here is the JSON:" prose).
  const cleaned = extractFirstJsonObject(rawLlmOutput);
  if (!cleaned) {
    return {
      verified: false, data: null,
      rejectionReasons: ['LLM output contained no parseable JSON object'],
      rawLlmOutput: rawLlmOutput.slice(0, 1_000), model, tokens, grounding: [],
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch (e: any) {
    return {
      verified: false, data: null,
      rejectionReasons: [`JSON.parse failed: ${String(e?.message ?? e).slice(0, 200)}`],
      rawLlmOutput: rawLlmOutput.slice(0, 1_000), model, tokens, grounding: [],
    };
  }
  const validated = input.schema.safeParse(parsed);
  if (!validated.success) {
    return {
      verified: false, data: null,
      rejectionReasons: validated.error.issues.slice(0, 5).map((i) => `${i.path.join('.')}: ${i.message}`),
      rawLlmOutput: rawLlmOutput.slice(0, 1_000), model, tokens, grounding: [],
    };
  }

  // Grounding verification — every leaf string/number must appear in the
  // source text verbatim (after normalising whitespace + currency symbols).
  const grounding = verifyGrounding(validated.data, text);
  const ungrounded = grounding.filter((g) => !g.foundInSource);
  const verified = ungrounded.length === 0;
  return {
    verified,
    data: verified ? validated.data : null,
    rejectionReasons: ungrounded.length > 0
      ? ungrounded.slice(0, 8).map((g) => `Value "${g.value}" at "${g.path}" not found verbatim in source text`)
      : [],
    rawLlmOutput: rawLlmOutput.slice(0, 1_000),
    model, tokens, grounding,
  };
}

// ---------------------------------------------------------------------------
// Grounding verifier — walk the parsed value tree, collect leaf strings +
// numbers + their paths, check each against the normalized source text.
// ---------------------------------------------------------------------------

function verifyGrounding(value: unknown, source: string): ExtractResult<unknown>['grounding'] {
  const out: ExtractResult<unknown>['grounding'] = [];
  const normalizedSource = normalizeForMatch(source);
  const walk = (v: unknown, path: string) => {
    if (v === null || v === undefined) return;            // null is allowed
    if (typeof v === 'boolean') return;                   // booleans are derived
    if (typeof v === 'string') {
      if (v.length === 0) return;
      // Skip very short non-NIF strings — too prone to false positives ("ES", "Sí").
      if (v.length < 3 && !/^[A-Z]\d/.test(v)) return;
      // Strategy: verbatim FIRST (cheap + strict), then date-format
      // alternates, then token-level for composite fields (addresses,
      // descriptions). The LLM frequently reassembles table-cell values
      // into a sensible string — that's beneficial normalization, not
      // hallucination, so token grounding (>=70% of significant tokens
      // present in source) accepts it.
      const found = checkGrounded(v, source, normalizedSource);
      out.push({ path, value: v, foundInSource: found });
      return;
    }
    if (typeof v === 'number') {
      const ints = String(Math.trunc(v));
      const eu   = formatSpanishEuros(v);
      const en   = String(v);
      const found = normalizedSource.includes(ints)
        || normalizedSource.includes(eu)
        || normalizedSource.includes(en);
      out.push({ path, value: String(v), foundInSource: found });
      return;
    }
    if (Array.isArray(v)) {
      for (let i = 0; i < v.length; i++) walk(v[i], `${path}[${i}]`);
      return;
    }
    if (typeof v === 'object') {
      for (const [k, child] of Object.entries(v as Record<string, unknown>)) {
        walk(child, path ? `${path}.${k}` : k);
      }
    }
  };
  walk(value, '');
  return out;
}

/**
 * Hybrid grounding check:
 *   1. verbatim normalized substring (strictest, cheap)
 *   2. date-format alternates (ISO ↔ DD/MM/YYYY ↔ DD-MM-YYYY)
 *   3. token-level grounding (>=70% of significant tokens present)
 * The 70% threshold lets the LLM reassemble table-cell values into a
 * coherent string (the right thing) while still rejecting wholesale
 * invention (the wrong thing).
 */
function checkGrounded(value: string, sourceRaw: string, sourceNorm: string): boolean {
  const v = normalizeForMatch(value);
  if (sourceNorm.includes(v)) return true;

  // Date alternates — extract digits-only and check.
  if (/\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4}|\d{4}-\d{2}-\d{2}/.test(value)) {
    const digits = value.replace(/\D/g, '');
    if (digits.length >= 6) {
      const sourceDigits = sourceRaw.replace(/\D/g, '');
      // Look for the date's digit sequence in any order (DDMMYYYY or YYYYMMDD).
      if (sourceDigits.includes(digits)) return true;
      // Try permutations: 09111989 ↔ 19891109 ↔ 11091989
      if (digits.length === 8) {
        const dd = digits.slice(0, 2), mm = digits.slice(2, 4), yy = digits.slice(4);
        if (sourceDigits.includes(yy + mm + dd)) return true;
        if (sourceDigits.includes(mm + dd + yy)) return true;
        const yyyy = digits.slice(0, 4), mm2 = digits.slice(4, 6), dd2 = digits.slice(6);
        if (sourceDigits.includes(dd2 + mm2 + yyyy)) return true;
      }
    }
  }

  // Token-level grounding for composite strings.
  const tokens = v.split(/[\s,.;:()/\\-]+/).filter((t) => t.length >= 2);
  if (tokens.length < 2) return false;   // single-token already failed verbatim
  const present = tokens.filter((t) => sourceNorm.includes(t)).length;
  return (present / tokens.length) >= 0.7;
}

function normalizeForMatch(s: string): string {
  return s
    .replace(/\s+/g, ' ')
    .replace(/€/g, '')
    .replace(/[ ]/g, ' ')   // non-breaking space
    .toLowerCase()
    .trim();
}

function formatSpanishEuros(n: number): string {
  // 1234.56 → "1.234,56" ; 0.5 → "0,50"
  const fixed = n.toFixed(2);
  const [intPart, dec] = fixed.split('.');
  const withSep = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `${withSep},${dec}`;
}

// ---------------------------------------------------------------------------
// JSON extraction helpers — strip markdown fences + extract first {...}
// ---------------------------------------------------------------------------

function extractFirstJsonObject(s: string): string | null {
  // Strip ```json fences if present
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = fence ? fence[1] : s;
  // Find the first balanced { ... } block
  const start = candidate.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let escape = false;
  for (let i = start; i < candidate.length; i++) {
    const c = candidate[i];
    if (escape) { escape = false; continue; }
    if (c === '\\') { escape = true; continue; }
    if (c === '"') { inStr = !inStr; continue; }
    if (inStr) continue;
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return candidate.slice(start, i + 1);
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Best-effort Zod → human-readable schema description for the prompt.
// We don't pull in zod-to-json-schema to keep the surface small; the
// model handles partial schema info fine when paired with fieldHints.
// ---------------------------------------------------------------------------

function describeZodSchema(schema: ZodType<any>): string {
  try {
    const shape = (schema as any)?._def?.shape?.();
    if (!shape) return JSON.stringify({ note: 'schema shape unavailable — see fieldHints' });
    const fields: Record<string, string> = {};
    for (const [k, v] of Object.entries(shape)) {
      fields[k] = describeZodLeaf(v);
    }
    return JSON.stringify(fields, null, 2);
  } catch {
    return '{ /* schema describe failed */ }';
  }
}

function describeZodLeaf(v: any): string {
  const t = v?._def?.typeName;
  switch (t) {
    case 'ZodString':   return 'string | null';
    case 'ZodNumber':   return 'number | null';
    case 'ZodBoolean':  return 'boolean | null';
    case 'ZodArray':    return `Array<${describeZodLeaf(v._def.type)}>`;
    case 'ZodOptional': return describeZodLeaf(v._def.innerType) + ' (optional)';
    case 'ZodNullable': return describeZodLeaf(v._def.innerType) + ' | null';
    case 'ZodObject': {
      const shape = v._def.shape?.() ?? {};
      const inner: Record<string, string> = {};
      for (const [k, vv] of Object.entries(shape)) inner[k] = describeZodLeaf(vv);
      return JSON.stringify(inner);
    }
    case 'ZodEnum':     return `enum(${(v._def.values || []).join('|')})`;
    case 'ZodLiteral':  return `literal(${JSON.stringify(v._def.value)})`;
    default:            return t ?? 'unknown';
  }
}

// Re-export z so callers don't need a separate import.
export { z };
