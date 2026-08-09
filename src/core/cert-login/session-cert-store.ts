/**
 * Session-only certificate store — the user's PKCS#12 never touches disk or
 * the database.
 *
 * Replaces the KMS-sealed `StoredCert.sealedP12` column. The trade was made
 * deliberately (Travis, 2026-08-09): GCP KMS is unreachable on this account,
 * and `src/core/kms.ts` is fail-closed by design with no local fallback, so
 * rather than weaken the envelope by wrapping the DEK with a key that lives on
 * the same box as the ciphertext, we stop persisting the blob at all.
 *
 * What this buys:
 *   • No cert material at rest. A stolen Mongo dump yields metadata only.
 *   • No key-management problem, because there is no long-lived key.
 *
 * What it costs — read this before wiring anything to it:
 *   • The cert is gone on process exit, container recreate, and logout. Any
 *     graph that needs mTLS or a cert-injected browser only works while the
 *     user's session is warm.
 *   • Unattended / background refresh against AEAT, DEHú, TGSS, DGT and
 *     Ajuntament therefore cannot run on a timer. They run during a login,
 *     or they do not run. `runFullProfileRefresh` is fired from the login
 *     path precisely because that is the window where the cert exists.
 *
 * Callers must treat "absent" as the normal case, not an error condition, and
 * surface it as "re-upload your certificate" rather than a stack trace.
 *
 * Everything below is process-local memory. Nothing here is serialisable and
 * nothing here may be logged.
 */

/** What we hold per tenant. `der` is the PKCS#12 re-exported at login under
 *  SERVER_P12_PASSPHRASE, so consumers never need the user's passphrase. */
export interface SessionCert {
  nif:      string;
  /** PKCS#12 DER bytes. Never log, never write to disk except as a 0600 tmp
   *  file that the caller unlinks in a `finally`. */
  der:      Buffer;
  /** Cert's own notAfter — we refuse to hand back an expired cert even if the
   *  process has been up longer than the cert's validity. */
  notAfter: Date;
  loadedAt: Date;
}

const store = new Map<string, SessionCert>();

/** Called by the cert-login graph once the chain, identity, validity and OCSP
 *  checks have all passed. Overwrites any previous cert for the tenant. */
export function putSessionCert(tenantId: string, cert: SessionCert): void {
  if (!tenantId) throw new Error('[session-cert] tenantId required');
  if (!cert?.der?.length) throw new Error('[session-cert] empty DER');
  store.set(tenantId, cert);
}

/** Returns null when the tenant has no warm session cert, or when the cert it
 *  holds has since expired (in which case the entry is dropped). */
export function getSessionCert(tenantId: string): SessionCert | null {
  const hit = store.get(tenantId);
  if (!hit) return null;
  if (hit.notAfter.getTime() <= Date.now()) {
    store.delete(tenantId);
    return null;
  }
  return hit;
}

/** Logout, cert rotation, or any point we want the material gone early. */
export function dropSessionCert(tenantId: string): void {
  store.delete(tenantId);
}

/** Test-only / shutdown. */
export function clearSessionCerts(): void {
  store.clear();
}

/** Diagnostics for /api/profile and friends — presence only, no material. */
export function hasSessionCert(tenantId: string): boolean {
  return getSessionCert(tenantId) !== null;
}
