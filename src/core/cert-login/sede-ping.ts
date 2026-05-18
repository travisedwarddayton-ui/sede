/**
 * Live mTLS probe against a real sede portal.
 *
 * We hit a known-public landing endpoint on dehu.redsara.es (the gov inbox
 * portal) using the user's parsed P12. If the TLS handshake completes and
 * the server returns 2xx/3xx (any HTTP response, even an "unauthorised" page)
 * we know the cert+key pair authenticates correctly at the transport layer.
 *
 * Soft-fail: if this probe fails for network reasons we still let the user
 * complete login — the OCSP "good" status is the authoritative check.
 */

import https from 'node:https';
import { request } from 'node:https';

export interface PingResult {
  ok: boolean;
  status?: number;
  message?: string;
}

const PROBE_HOST = 'dehu.redsara.es';
const PROBE_PATH = '/dehu/';

export function sedePing(certPem: string, keyPem: string): Promise<PingResult> {
  return new Promise((resolve) => {
    const req = request({
      host:   PROBE_HOST,
      port:   443,
      path:   PROBE_PATH,
      method: 'GET',
      cert:   certPem,
      key:    keyPem,
      // The sede chain is rooted in FNMT-RCM SERVIDORES SEGUROS, which
      // is shipped with the platform CA bundle. We use Node's default
      // trust store for the server side of TLS.
      rejectUnauthorized: true,
      timeout: 10_000,
      headers: {
        'User-Agent': 'Sede/0.1 (+https://github.com/travisedwarddayton-ui/sede) cert-login-probe',
        'Accept':     'text/html,*/*;q=0.1',
      },
    }, (res) => {
      // Drain so the socket can close cleanly.
      res.resume();
      resolve({ ok: true, status: res.statusCode ?? 0 });
    });
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, message: 'sede-ping-timeout' });
    });
    req.on('error', (err: NodeJS.ErrnoException) => {
      // ECONNRESET / EPROTO / certificate-verification errors land here.
      // Surface the message so the UI can show *why* the probe didn't run,
      // but don't gate login on this.
      resolve({ ok: false, message: `${err.code ?? 'err'}: ${err.message}` });
    });
    req.end();
  });
}
