/**
 * Sede gov-system login — shared types.
 *
 * Every Spanish government portal Sede needs to log into follows the same
 * shape: cert-injected browser → navigate to portal → detect landing →
 * extract identity → persist provenance + entities. Each portal differs
 * only in the entry URL, the landing-detection rules, and the
 * post-auth extraction selectors.
 *
 * These types are the contract every login LangGraph implements so the
 * Ontology-Build graph can dispatch to them uniformly.
 */

import type { TenantId } from '../types/branded.js';
import type { SourceKind } from '../ontology/types.js';

export interface LoginInput {
  tenantId: TenantId;
  /** Override the default municipio for Ajuntament login. */
  municipio?: 'madrid' | 'barcelona' | 'valencia' | string;
}

export interface CapturedPage {
  url:          string;
  finalUrl:     string;
  status:       number;
  ok:           boolean;
  title:        string;
  /** True if the cert was accepted at this URL (no redirect to Cl@ve / login). */
  certAccepted: boolean;
  /** Brief HTML excerpt for downstream parsers (first 12 KB). */
  htmlExcerpt:  string;
  /** All <a> links — for navigating deeper post-auth pages. */
  links:        Array<{ href: string; label: string }>;
  /** Plain text of <main>/<body> (first 8 KB) for fast scans. */
  text:         string;
  durationMs:   number;
  error?:       string;
}

export interface LoginResult {
  /** Slug of the gov system this login was for. */
  system:        SourceKind;
  tenantId:      TenantId;
  /** Whether cert authentication landed (NOT whether deep parsers succeeded). */
  authenticated: boolean;
  /** Whether the portal redirected to Cl@ve fallback (i.e. cert was rejected). */
  requiresClave: boolean;
  /** Pages captured during the login flow. First is always the entry URL. */
  pages:         CapturedPage[];
  /** Identity / facts extracted from the post-auth landing pages. */
  extracted:     Record<string, unknown>;
  /** The :Source node id this login produced in the tenant graph. */
  sourceId?:     string;
  /** Plain-English summary the agent can quote. */
  summary:       string;
  /** Diagnostics for the agent's closing sentence. */
  notes:         string[];
}
