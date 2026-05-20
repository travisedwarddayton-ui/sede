/**
 * Sede gov-system login — shared StateGraph node helpers.
 *
 * Composable building blocks every system login LangGraph uses:
 *   • runCertAuth(...)         — launch cert-injected browser against a portal
 *   • recordLoginSource(...)   — persist :Source { kind, ok, certUsed } to ontology
 *   • buildLoginSummary(...)   — common summary string + notes generator
 *
 * Each system's login graph supplies its own:
 *   • entry URL(s)
 *   • cert-acceptance detector (URL/HTML patterns that mean "logged in")
 *   • post-auth extractors (system-specific selectors)
 */

import { recordSource } from '../ontology/writer.js';
import { certBrowserFetch } from './cert-browser.js';
import type { CapturedPage, LoginResult } from './types.js';
import type { SourceKind } from '../ontology/types.js';
import type { TenantId } from '../types/branded.js';

export interface RunCertAuthInput {
  tenantId: TenantId;
  certOrigins: string[];
  urls: string[];
  waitForSelector?: Record<string, string>;
  postLoadAction?: Record<string, (page: any) => Promise<void>>;
  certAcceptedDetector?: (finalUrl: string, html: string, status: number) => boolean;
}

export async function runCertAuth(input: RunCertAuthInput): Promise<CapturedPage[]> {
  return certBrowserFetch(input);
}

export async function recordLoginSource(
  tenantId: string,
  system: SourceKind,
  pages: CapturedPage[],
  authenticated: boolean,
  certSerial?: string,
): Promise<string> {
  return recordSource({
    tenantId,
    kind: system,
    payload: {
      system,
      authenticated,
      pages: pages.map((p) => ({ url: p.url, finalUrl: p.finalUrl, status: p.status, certAccepted: p.certAccepted, error: p.error })),
    },
    certUsed: certSerial,
    ok: authenticated,
    error: authenticated ? undefined : 'cert auth failed at one or more URLs',
  });
}

export function buildLoginSummary(system: SourceKind, pages: CapturedPage[]): { summary: string; notes: string[] } {
  const allAccepted = pages.length > 0 && pages.every((p) => p.certAccepted);
  const anyAccepted = pages.some((p) => p.certAccepted);
  const requiresClave = pages.some((p) => !p.certAccepted && p.status > 0);

  const notes: string[] = [];
  if (allAccepted) notes.push(`${system}_cert_ok`);
  else if (anyAccepted) notes.push(`${system}_cert_partial`);
  else notes.push(`${system}_cert_failed`);
  if (requiresClave) notes.push(`${system}_clave_fallback_required`);
  if (pages.some((p) => p.error)) notes.push(`${system}_errors_present`);

  const summary = allAccepted
    ? `${system}: cert accepted on all ${pages.length} probe URL(s).`
    : anyAccepted
      ? `${system}: cert accepted on ${pages.filter((p) => p.certAccepted).length}/${pages.length} URL(s).`
      : `${system}: cert NOT accepted. ${requiresClave ? 'Cl@ve fallback required.' : 'Login failed.'}`;

  return { summary, notes };
}

export function makeFailedLoginResult(
  system: SourceKind,
  tenantId: TenantId,
  reason: string,
): LoginResult {
  return {
    system,
    tenantId,
    authenticated: false,
    requiresClave: false,
    pages: [],
    extracted: {},
    summary: `${system} login skipped: ${reason}`,
    notes: [`${system}_skipped:${reason}`],
  };
}
