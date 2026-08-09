/**
 * Passphrase-hint LangGraph.
 *
 * FNMT and idCAT export user P12s with a filename that includes the
 * holder's NIF/NIE — e.g. "X0000000T.p12", "FNMT_12345678X.pfx",
 * "idcat_Y1234567Z_cert.p12". The default cert passphrase set during
 * issuance is, for many users, that same NIF — so populating the
 * passphrase field with the NIF saves a step for the common case.
 *
 * Per Travis's directive (2026-05-18): "all flows shall be LangGraph
 * flows." This is a degenerate three-node graph but it's wired the same
 * way as the cert-login graph so the runtime contract stays uniform
 * and future logic (additional sources, validation, telemetry) drops
 * in as new nodes.
 */

import { StateGraph, Annotation, START, END } from '@langchain/langgraph';

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const State = Annotation.Root({
  filename: Annotation<string>({ default: () => '', reducer: (_, v) => v }),
  /** Stripped of path + extension, lowercased. Intermediate for the regex node. */
  basename: Annotation<string | null>({ default: () => null, reducer: (_, v) => v }),
  /** Extracted Spanish tax ID, uppercase. null = not found. */
  nif:      Annotation<string | null>({ default: () => null, reducer: (_, v) => v }),
  /** Free-text source label for telemetry / debugging. */
  source:   Annotation<'filename' | 'none'>({ default: () => 'none', reducer: (_, v) => v }),
});

type HintState = typeof State.State;
type Update = Partial<HintState>;

// ---------------------------------------------------------------------------
// Nodes
// ---------------------------------------------------------------------------

/** Pull just the bare filename (no path, no extension) into state.basename. */
function validate_filename(s: HintState): Update {
  if (!s.filename || s.filename.length === 0) return { basename: null };
  // Strip directory components (both unix and windows separators).
  const noPath = s.filename.replace(/^.*[\\/]/, '');
  // Strip trailing extension(s) — .p12, .pfx, .pem.
  const noExt  = noPath.replace(/\.(p12|pfx|pem|key|cert)$/i, '');
  return { basename: noExt };
}

/**
 * Match a Spanish tax-ID-like substring in the basename. Patterns:
 *   - DNI:  exactly 8 digits + 1 uppercase letter   (e.g. 12345678X)
 *   - NIE:  X|Y|Z + 7 digits + 1 uppercase letter  (e.g. X0000000T)
 * The check letter is validated mod-23 to drop coincidental 8-char runs.
 */
function extract_nif(s: HintState): Update {
  if (!s.basename) return { nif: null, source: 'none' };
  const upper = s.basename.toUpperCase();
  // Greedy: pick the first match — FNMT export filenames put the ID at the
  // start. If no NIE prefix is present, match plain DNI.
  const m = upper.match(/([XYZ]\d{7}[A-Z])|(\d{8}[A-Z])/);
  if (!m) return { nif: null, source: 'none' };
  const candidate = m[0];
  if (!isValidSpanishTaxId(candidate)) return { nif: null, source: 'none' };
  return { nif: candidate, source: 'filename' };
}

/** Final pass — guarantees we never return surrounding whitespace or lowercase. */
function normalize(s: HintState): Update {
  if (s.nif === null) return {};
  return { nif: s.nif.trim().toUpperCase() };
}

/**
 * Spanish tax-ID checksum:
 *   take the 7-or-8 digit body (NIE letters X=0, Y=1, Z=2),
 *   mod 23, index into the letter table.
 */
function isValidSpanishTaxId(id: string): boolean {
  const letters = 'TRWAGMYFPDXBNJZSQVHLCKE';
  let bodyDigits: string;
  if (/^[XYZ]/.test(id)) {
    const prefix = id[0];
    const map: Record<string, string> = { X: '0', Y: '1', Z: '2' };
    bodyDigits = map[prefix] + id.slice(1, -1);
  } else {
    bodyDigits = id.slice(0, -1);
  }
  const checkChar = id.slice(-1);
  const num = parseInt(bodyDigits, 10);
  if (Number.isNaN(num)) return false;
  return letters[num % 23] === checkChar;
}

// ---------------------------------------------------------------------------
// Graph
// ---------------------------------------------------------------------------

export function buildPassphraseHintGraph() {
  const g = new StateGraph(State)
    .addNode('validate_filename', validate_filename)
    .addNode('extract_nif',       extract_nif)
    .addNode('normalize',         normalize);

  g.addEdge(START, 'validate_filename');
  g.addEdge('validate_filename', 'extract_nif');
  g.addEdge('extract_nif',       'normalize');
  g.addEdge('normalize',         END);

  return g.compile();
}

// ---------------------------------------------------------------------------
// Public runner
// ---------------------------------------------------------------------------

export interface HintResult {
  nif:    string | null;
  source: 'filename' | 'none';
}

export async function runPassphraseHint(filename: string): Promise<HintResult> {
  const graph = buildPassphraseHintGraph();
  const final = await graph.invoke({ filename });
  return { nif: final.nif, source: final.source };
}
