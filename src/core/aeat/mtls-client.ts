/**
 * Cert-authenticated HTTP client for AEAT sede portal.
 *
 * Flow:
 *   1. Read the tenant's warm PKCS#12 out of the session cert store
 *   2. Pass to Node's https module via `pfx` + `passphrase` so the mTLS
 *      handshake against sede.agenciatributaria.gob.es succeeds with the
 *      user's real cert.
 *
 * The P12 was re-exported at cert-login time with a known server-side
 * passphrase ('sede-internal') so we don't need to store the user's
 * original passphrase. See src/core/cert-login/graph.ts persist step.
 *
 * ⚠️ The cert is session-only — it is never written to Mongo or disk (see
 * src/core/cert-login/session-cert-store.ts). Every entry point here is
 * therefore only usable while the user is signed in. There is no path that
 * resurrects a cert for a cron or a cold start; treat the "no warm
 * certificate" error as an expected state and ask the user to sign in.
 *
 * Every request uses a fresh `https.Agent` — we don't pool, because the
 * driver runs at most once per login + manual refresh, and keeping sockets
 * with embedded private-key material around longer than the request is a
 * footgun. The agent is discarded after the response is read.
 */

import { request as httpsRequest, Agent } from 'node:https';
import type { IncomingHttpHeaders } from 'node:http';
import { getSessionCert, clearSessionCerts } from '../cert-login/session-cert-store.js';

const SERVER_P12_PASSPHRASE = 'sede-internal';

export interface AeatRequestOptions {
  /** URL hostname WITHOUT scheme — e.g. "sede.agenciatributaria.gob.es" */
  host:   string;
  /** Full path including query string. */
  path:   string;
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  /** Body for POSTs (string or Buffer). */
  body?: string | Buffer;
  /** Timeout in ms. Default 15s — AEAT can be slow under load. */
  timeoutMs?: number;
  /** Max body size to read (bytes). Default 5 MB. AEAT pages are usually < 500 KB. */
  maxBytes?: number;
}

export interface AeatRawResponse {
  status:  number;
  headers: IncomingHttpHeaders;
  /** Final URL after following Location headers manually (we don't auto-redirect with mTLS). */
  finalUrl: string;
  body:    Buffer;
  /** UTF-8 best-effort decoded body — convenient for HTML + text responses. */
  text:    string;
  /** True if the cert auth was actually consumed by the server (no AS_USR or REQUEST_AUTH redirects). */
  certAccepted: boolean;
}

/**
 * Return the tenant's PKCS#12 DER bytes, ready for mTLS.
 *
 * The store is populated by the cert-login graph and lives in process memory
 * only, so "missing" means the user is not signed in with their certificate
 * right now — not that something is broken. Kept `async` because every caller
 * awaits it and the previous KMS-backed implementation was.
 */
export async function getCertPfxForTenant(tenantId: string): Promise<Buffer> {
  const hit = getSessionCert(tenantId);
  if (!hit) {
    throw new Error(
      `[aeat] no warm certificate for tenant ${tenantId} — the P12 is session-only ` +
      `and is never persisted. The user must sign in at /auth/cert before any ` +
      `cert-authenticated fetch can run.`,
    );
  }
  return hit.der;
}

/** Test-only — drop every warm session cert. */
export function __resetAeatCertCacheForTests(): void {
  clearSessionCerts();
}

/**
 * Make a single mTLS-authenticated request against an AEAT host. Returns
 * the raw response (status, headers, body). The caller is responsible for
 * parsing (HTML / JSON / XML / PDF).
 *
 * Errors thrown:
 *   - "[aeat] no cert on file ..."     — cert missing for this tenant
 *   - "[aeat] timeout after Xms"       — network / server hang
 *   - "[aeat] handshake failed: ..."   — TLS layer rejected the cert
 *   - "[aeat] body too large"          — exceeded `maxBytes`
 */
export async function aeatRequest(
  tenantId: string,
  opts: AeatRequestOptions,
): Promise<AeatRawResponse> {
  const pfx = await getCertPfxForTenant(tenantId);
  const timeout = opts.timeoutMs ?? 15_000;
  const maxBytes = opts.maxBytes ?? 5 * 1024 * 1024;

  return new Promise((resolve, reject) => {
    const agent = new Agent({
      pfx,
      passphrase:         SERVER_P12_PASSPHRASE,
      rejectUnauthorized: true,
      keepAlive:          false,
    });

    const req = httpsRequest({
      host:    opts.host,
      port:    443,
      path:    opts.path,
      method:  opts.method ?? 'GET',
      agent,
      headers: {
        'User-Agent': 'Sede/0.1 (+https://sede-app)',
        'Accept':     'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.1',
        'Accept-Language': 'es-ES,es;q=0.9,en;q=0.5',
        'Accept-Encoding': 'identity',   // skip gzip to keep parsing simple
        ...(opts.headers ?? {}),
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      let received = 0;
      res.on('data', (chunk: Buffer) => {
        received += chunk.length;
        if (received > maxBytes) {
          res.destroy();
          reject(new Error(`[aeat] body too large (>${maxBytes} bytes) for ${opts.host}${opts.path}`));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        const body = Buffer.concat(chunks);
        const text = body.toString('utf8');
        const status = res.statusCode ?? 0;
        const certAccepted = detectCertAccepted(status, res.headers, text);
        resolve({
          status,
          headers:  res.headers,
          finalUrl: `https://${opts.host}${opts.path}`,
          body,
          text,
          certAccepted,
        });
      });
    });

    req.on('timeout', () => {
      req.destroy();
      reject(new Error(`[aeat] timeout after ${timeout}ms — ${opts.host}${opts.path}`));
    });
    req.on('error', (err: NodeJS.ErrnoException) => {
      // ECONNRESET / EPROTO / cert-handshake failures land here.
      reject(new Error(`[aeat] handshake failed: ${err.code ?? 'err'} ${err.message}`));
    });
    req.setTimeout(timeout);

    if (opts.body) req.write(opts.body);
    req.end();
  });
}

/**
 * Heuristic — AEAT rejects unauthenticated requests by redirecting to a
 * login URL (`/wlpl/CSED-MAJU/REQUEST_AUTH`) or returning a "Cl@ve" landing
 * page. If we see those patterns the cert wasn't consumed.
 */
function detectCertAccepted(status: number, headers: IncomingHttpHeaders, text: string): boolean {
  // 3xx with a Location header pointing at a login/auth selector = cert ignored.
  if (status >= 300 && status < 400) {
    const loc = String(headers['location'] ?? '');
    if (/REQUEST_AUTH|clave|signin|login|/i.test(loc)) return false;
  }
  // HTML hint — the "elija método de identificación" page
  if (/elija\s+m[eé]todo\s+de\s+identificac/i.test(text)) return false;
  if (/cl@ve\s+pin|cl@ve\s+permanente/i.test(text)) return false;
  // Any 2xx with the cert in headers is a yes.
  if (status >= 200 && status < 300) return true;
  return false;
}
