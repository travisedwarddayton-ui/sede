/**
 * Sede ontology — FalkorDB index initialization.
 *
 * Idempotent. Runs once per tenant graph. Creates an index on `id` for
 * every entity label (which is the natural-key for all MERGE operations).
 * Without these indexes, repeated MERGE traversals do full label scans.
 */

import { getGraph } from '../db/graph.js';
import { LABELS } from './types.js';

export async function initOntologyIndexes(tenantId: string): Promise<void> {
  const graph = await getGraph(tenantId);
  for (const label of Object.values(LABELS)) {
    try {
      await graph.query(`CREATE INDEX ON :${label}(id)`);
    } catch (_) { /* already exists — FalkorDB throws; safe to ignore */ }
  }
}
