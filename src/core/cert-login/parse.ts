/**
 * PKCS#12 → cert + key + chain parsing.
 *
 * node-forge is the only Node-friendly library that handles the full set of
 * PFX/P12 ciphers FNMT and idCAT actually use (Triple-DES, RC2-40 on older
 * exports). The browser-bundled subset of node-forge does not cover RC2 —
 * we ship the full Node build (already a dep).
 */

import forge from 'node-forge';

export interface ParsedP12 {
  cert:        forge.pki.Certificate;
  privateKey:  forge.pki.PrivateKey;
  chain:       forge.pki.Certificate[];   // includes the leaf at [0] and intermediates after
  /** PEM-encoded leaf certificate, for downstream consumers (KMS storage, sede probes). */
  certPem:     string;
  /** PEM-encoded private key. Held in memory only for the duration of the graph run. */
  privateKeyPem: string;
}

/**
 * Parse a PKCS#12 blob with the user-supplied passphrase.
 *
 * Throws with a recognisable message on bad passphrase so the graph can map
 * the error to a user-facing "wrong passphrase" event without leaking
 * internal details.
 */
export function parsePkcs12(p12Der: Buffer, passphrase: string): ParsedP12 {
  let asn1: forge.asn1.Asn1;
  try {
    asn1 = forge.asn1.fromDer(forge.util.createBuffer(p12Der.toString('binary')));
  } catch {
    throw new ParseError('CORRUPT_P12', 'P12 file is not valid DER');
  }
  let p12: forge.pkcs12.Pkcs12Pfx;
  try {
    p12 = forge.pkcs12.pkcs12FromAsn1(asn1, false, passphrase);
  } catch (err: any) {
    if (/MAC/i.test(String(err?.message))) {
      throw new ParseError('WRONG_PASSPHRASE', 'Passphrase does not unlock the P12');
    }
    throw new ParseError('CORRUPT_P12', `P12 parse failed: ${String(err?.message ?? err)}`);
  }

  // Collect every cert in every bag, and the single key bag.
  const allCerts: forge.pki.Certificate[] = [];
  let key: forge.pki.PrivateKey | undefined;

  for (const safeContents of p12.safeContents) {
    for (const bag of safeContents.safeBags) {
      if (bag.type === forge.pki.oids.certBag && bag.cert) {
        allCerts.push(bag.cert);
      } else if (
        (bag.type === forge.pki.oids.keyBag ||
         bag.type === forge.pki.oids.pkcs8ShroudedKeyBag) &&
        bag.key
      ) {
        if (key) {
          throw new ParseError('MULTIPLE_KEYS', 'P12 contains multiple private keys');
        }
        key = bag.key;
      }
    }
  }

  if (!key)              throw new ParseError('NO_KEY',   'P12 contains no private key');
  if (allCerts.length === 0) throw new ParseError('NO_CERT', 'P12 contains no certificate');

  // Identify the leaf: the cert whose subject is NOT the issuer of any other
  // cert in the bundle. Falls back to first cert if ambiguous.
  const issuerDnSet = new Set(allCerts.map((c) => c.issuer.hash));
  const leaf = allCerts.find((c) => !issuerDnSet.has(c.subject.hash)) ?? allCerts[0];

  // Order chain from leaf upwards.
  const chain: forge.pki.Certificate[] = [leaf];
  let current = leaf;
  const seen = new Set<string>([leaf.subject.hash]);
  while (true) {
    const issuer = allCerts.find(
      (c) => c.subject.hash === current.issuer.hash && !seen.has(c.subject.hash),
    );
    if (!issuer || issuer.subject.hash === current.subject.hash) break;
    chain.push(issuer);
    seen.add(issuer.subject.hash);
    current = issuer;
  }

  return {
    cert:          leaf,
    privateKey:    key,
    chain,
    certPem:       forge.pki.certificateToPem(leaf),
    privateKeyPem: forge.pki.privateKeyToPem(key),
  };
}

export type ParseErrorCode =
  | 'CORRUPT_P12'
  | 'WRONG_PASSPHRASE'
  | 'NO_KEY'
  | 'NO_CERT'
  | 'MULTIPLE_KEYS';

export class ParseError extends Error {
  constructor(public readonly code: ParseErrorCode, message: string) {
    super(message);
    this.name = 'ParseError';
  }
}

// ---------------------------------------------------------------------------
// Identity extraction
// ---------------------------------------------------------------------------

export interface CertIdentity {
  /** Spanish tax ID extracted from the cert. NIF for citizens, NIE for residents. */
  nif:        string;
  fullName:   string;
  /** Hex string of the cert's serial number. */
  certSerial: string;
  /** Issuer's CN — "AC FNMT Usuarios", "EC-Ciutadania", etc. */
  issuerCN:   string;
  notBefore:  Date;
  notAfter:   Date;
}

/**
 * Pull NIF / name / serial out of a parsed cert. FNMT certs encode NIF in
 * one of: subject.serialNumber, OU-prefix "DNI 12345678X", or part of CN.
 * idCAT uses subject.serialNumber with a "IDCES-" prefix in some versions.
 */
export function extractIdentity(cert: forge.pki.Certificate): CertIdentity {
  const subject = cert.subject;
  const issuer  = cert.issuer;

  // serialNumber attribute in DN — primary source for FNMT-Persona Física
  // (since 2016 issuance) and idCAT.
  const dnSerial =
    (subject.getField('serialNumber')?.value as string | undefined) ?? undefined;

  const cn       = String(subject.getField('CN')?.value ?? '');
  const givenName= String((subject.getField('GN')?.value ?? subject.getField('2.5.4.42')?.value) ?? '');
  const surname  = String((subject.getField('SN')?.value ?? subject.getField('2.5.4.4')?.value)  ?? '');

  let nif: string | undefined;
  if (dnSerial) {
    // strip common prefixes: "IDCES-", "IDCEU-", "NIE-", "DNI-"
    nif = dnSerial.replace(/^IDC(ES|EU|AT)-/i, '')
                  .replace(/^(NIF|NIE|DNI)-?/i, '')
                  .trim()
                  .toUpperCase();
  }
  if (!nif) {
    // Older FNMT certs: NIF embedded in CN like "APELLIDO, NOMBRE - 12345678X"
    const m = cn.match(/\b([XYZ]?\d{7,8}[A-Z])\b/);
    if (m) nif = m[1].toUpperCase();
  }
  if (!nif) {
    throw new ParseError('NO_CERT', 'Cannot extract NIF from cert subject');
  }

  const fullName =
    (givenName && surname) ? `${givenName} ${surname}`.trim() :
    cn.replace(/\s*-\s*[XYZ]?\d{7,8}[A-Z]\s*$/, '').replace(/,\s*/, ' ').trim();

  const issuerCN = String(issuer.getField('CN')?.value ?? '');

  return {
    nif,
    fullName,
    certSerial: cert.serialNumber.toUpperCase(),
    issuerCN,
    notBefore:  cert.validity.notBefore,
    notAfter:   cert.validity.notAfter,
  };
}
