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

  /**
   * status 0 means the navigation threw: DNS, TLS, timeout, a rejected client
   * certificate at handshake time. No HTTP response ever arrived.
   *
   * That is NOT the same as the portal answering and declining to log us in,
   * and saying "cert NOT accepted" for both told the operator the certificate
   * was refused when the portal may never have been reached. The two have
   * different fixes, so they get different sentences, and the first underlying
   * error is carried through instead of being dropped.
   */
  const answered  = pages.filter((p) => p.status > 0);
  const noAnswer  = pages.length > 0 && answered.length === 0;
  const firstErr  = pages.find((p) => p.error)?.error;

  const notes: string[] = [];
  if (allAccepted) notes.push(`${system}_cert_ok`);
  else if (anyAccepted) notes.push(`${system}_cert_partial`);
  else if (noAnswer) notes.push(`${system}_no_response`);
  else notes.push(`${system}_cert_failed`);
  if (requiresClave) notes.push(`${system}_clave_fallback_required`);
  if (pages.some((p) => p.error)) notes.push(`${system}_errors_present`);
  if (firstErr) notes.push(`${system}_first_error: ${String(firstErr).split('\n')[0].slice(0, 300)}`);

  const summary = allAccepted
    ? `${system}: cert accepted on all ${pages.length} probe URL(s).`
    : anyAccepted
      ? `${system}: cert accepted on ${pages.filter((p) => p.certAccepted).length}/${pages.length} URL(s).`
      : noAnswer
        ? `${system}: no response from the portal on ${pages.length} URL(s) — nothing was read, and `
          + 'the certificate was never judged'
          + (firstErr ? `. First error: ${String(firstErr).split('\n')[0].slice(0, 160)}` : '.')
        : `${system}: the portal answered but did not accept the certificate. `
          + (requiresClave ? 'Cl@ve fallback required.' : 'Login failed.');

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
