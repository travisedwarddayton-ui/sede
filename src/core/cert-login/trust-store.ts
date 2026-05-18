/**
 * Sede trust store — root CAs whose chain we accept as proof of identity.
 *
 * Loads PEM-encoded roots from ./trust-roots/ at module init. The set is
 * deliberately small (FNMT-RCM + EC-ACC), matching the Catalonia-first
 * MVP scope. Adding a CA = drop a .pem in trust-roots/.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import forge from 'node-forge';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOTS_DIR = join(__dirname, 'trust-roots');

export interface TrustedRoot {
  fileName: string;
  cert:     forge.pki.Certificate;
  /** SHA-256 fingerprint of the DER-encoded cert, lowercase hex. */
  fingerprint: string;
  /** Common Name from subject DN. */
  commonName: string;
}

let _roots: TrustedRoot[] | null = null;

function loadRoots(): TrustedRoot[] {
  const files = readdirSync(ROOTS_DIR).filter((f) => f.endsWith('.pem'));
  if (files.length === 0) {
    throw new Error(
      `[sede/trust-store] no .pem roots in ${ROOTS_DIR}. ` +
      `Sede refuses to start without a trust set.`
    );
  }
  const roots: TrustedRoot[] = [];
  for (const fileName of files) {
    const pem = readFileSync(join(ROOTS_DIR, fileName), 'utf8');
    let cert: forge.pki.Certificate;
    try {
      cert = forge.pki.certificateFromPem(pem);
    } catch (err: any) {
      // node-forge supports RSA only. If the file is ECDSA / EdDSA, skip
      // with a warning rather than failing startup — user-cert chains are
      // always RSA, so a non-RSA root is decorative at best.
      console.warn(`[sede/trust-store] skipping ${fileName}: ${String(err?.message ?? err)}`);
      continue;
    }
    const der  = forge.asn1.toDer(forge.pki.certificateToAsn1(cert)).getBytes();
    const md   = forge.md.sha256.create();
    md.update(der);
    const fingerprint = md.digest().toHex();
    const cn = cert.subject.getField('CN')?.value
            ?? cert.subject.attributes.map((a) => `${a.shortName}=${a.value}`).join(',');
    roots.push({ fileName, cert, fingerprint, commonName: String(cn) });
  }
  if (roots.length === 0) {
    throw new Error('[sede/trust-store] no usable roots after load (all skipped). Refusing to start.');
  }
  return roots;
}

export function trustedRoots(): TrustedRoot[] {
  if (_roots === null) _roots = loadRoots();
  return _roots;
}

/** A forge CA store ready to be passed to forge.pki.verifyCertificateChain. */
export function caStore(): forge.pki.CAStore {
  return forge.pki.createCaStore(trustedRoots().map((r) => r.cert));
}

/** Test-only — replace the trust set with a synthetic CA. Pass `null` to revert. */
export function __setTrustedRootsForTests(roots: TrustedRoot[] | null): void {
  _roots = roots;
}
