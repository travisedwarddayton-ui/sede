/**
 * OCSP responder client.
 *
 * Spec: RFC 6960. We build a minimal OCSP request for a single (issuer, cert)
 * tuple, POST it to the responder URL embedded in the cert's AIA extension,
 * and parse the response. We accept three responder statuses: GOOD, REVOKED,
 * UNKNOWN.
 *
 * If the cert has no AIA OCSP URL, we return { status: 'no-responder' } —
 * the graph treats that as a soft warning rather than a hard fail (some
 * issuers still rely on CRL only).
 */

import forge from 'node-forge';

export type OcspStatus = 'good' | 'revoked' | 'unknown' | 'no-responder' | 'error';

export interface OcspResult {
  status: OcspStatus;
  /** Responder URL we hit (or null if no AIA OCSP present). */
  responderUrl: string | null;
  /** Revocation timestamp, present only when status === 'revoked'. */
  revokedAt?: Date;
  /** Free-text reason for status === 'error'. */
  errorReason?: string;
}

/**
 * Pull the OCSP URL out of the cert's Authority Information Access extension.
 */
export function extractOcspUrl(cert: forge.pki.Certificate): string | null {
  const ext = cert.getExtension('authorityInfoAccess') as any | undefined;
  if (!ext) return null;
  // node-forge does not pre-parse AIA; the raw value is the DER octet string.
  // The accessMethod OID for OCSP is 1.3.6.1.5.5.7.48.1.
  const raw = ext.value as string | undefined;
  if (!raw) return null;
  try {
    const asn1 = forge.asn1.fromDer(raw);
    if (!Array.isArray(asn1.value)) return null;
    for (const access of asn1.value as forge.asn1.Asn1[]) {
      if (!Array.isArray(access.value)) continue;
      const method = access.value[0] as forge.asn1.Asn1;
      const oid = forge.asn1.derToOid(method.value as string);
      if (oid === '1.3.6.1.5.5.7.48.1') {
        const url = access.value[1] as forge.asn1.Asn1;
        return Buffer.from(url.value as string, 'binary').toString('utf8');
      }
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Check revocation status. Pure network operation — no side effects.
 */
export async function checkOcsp(
  cert: forge.pki.Certificate,
  issuer: forge.pki.Certificate,
): Promise<OcspResult> {
  const responderUrl = extractOcspUrl(cert);
  if (!responderUrl) {
    return { status: 'no-responder', responderUrl: null };
  }
  let request: Buffer;
  try {
    request = buildOcspRequest(cert, issuer);
  } catch (err: any) {
    return { status: 'error', responderUrl, errorReason: `request-build: ${String(err?.message ?? err)}` };
  }
  let resp: Response;
  try {
    resp = await fetch(responderUrl, {
      method:  'POST',
      headers: { 'Content-Type': 'application/ocsp-request', 'Accept': 'application/ocsp-response' },
      // Node's fetch accepts Uint8Array at runtime, but the lib.dom.d.ts
      // shipped with @types/node restricts the BodyInit union. Cast to keep
      // the binary OCSP payload as-is — no JSON / URL-encoded fallback exists.
      body: new Uint8Array(request.buffer, request.byteOffset, request.byteLength) as unknown as BodyInit,
    });
  } catch (err: any) {
    return { status: 'error', responderUrl, errorReason: `network: ${String(err?.message ?? err)}` };
  }
  if (!resp.ok) {
    return { status: 'error', responderUrl, errorReason: `http-${resp.status}` };
  }
  const body = Buffer.from(await resp.arrayBuffer());
  try {
    return parseOcspResponse(body, responderUrl);
  } catch (err: any) {
    return { status: 'error', responderUrl, errorReason: `parse: ${String(err?.message ?? err)}` };
  }
}

// ---------------------------------------------------------------------------
// OCSP request construction (RFC 6960 §4.1.1)
// ---------------------------------------------------------------------------

function buildOcspRequest(
  cert:   forge.pki.Certificate,
  issuer: forge.pki.Certificate,
): Buffer {
  // CertID ::= SEQUENCE {
  //   hashAlgorithm  AlgorithmIdentifier,  -- SHA-1 (per common compatibility)
  //   issuerNameHash OCTET STRING,
  //   issuerKeyHash  OCTET STRING,
  //   serialNumber   INTEGER
  // }
  const issuerNameDer = forge.asn1.toDer(forge.pki.distinguishedNameToAsn1(issuer.subject)).getBytes();
  const issuerNameHash = forge.md.sha1.create().update(issuerNameDer).digest().getBytes();
  const issuerPubKeyDer = forge.asn1.toDer(
    forge.pki.publicKeyToAsn1(issuer.publicKey)
  ).getBytes();
  // For RFC 5280 the SPKI hash is over the BIT STRING contents of the SPKI,
  // not the whole SPKI. node-forge gives us the SPKI; the BIT STRING is the
  // last child whose value (stripping the unused-bits leading byte) is what
  // we hash.
  const spkiAsn1 = forge.pki.publicKeyToAsn1(issuer.publicKey);
  const bitString = (spkiAsn1.value as forge.asn1.Asn1[])[1];
  // bitString.value is a binary string whose first byte is the count of
  // unused bits in the trailing octet. SubjectPublicKey is byte-aligned for
  // all algorithms we care about (RSA, EC), so that byte is 0.
  const spkBytes = (bitString.value as string).slice(1);
  const issuerKeyHash = forge.md.sha1.create().update(spkBytes).digest().getBytes();

  const sha1Oid = forge.asn1.create(
    forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
      forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.OID, false,
        forge.asn1.oidToDer('1.3.14.3.2.26').getBytes()),
      forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.NULL, false, ''),
    ]);

  const certID = forge.asn1.create(
    forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
      sha1Oid,
      forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.OCTETSTRING, false, issuerNameHash),
      forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.OCTETSTRING, false, issuerKeyHash),
      forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.INTEGER,    false,
        forge.util.hexToBytes(cert.serialNumber)),
    ]);

  const request = forge.asn1.create(
    forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
      forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
          forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
            certID,
          ]),
        ]),
      ]),
    ]);

  // OCSPRequest ::= SEQUENCE { tbsRequest TBSRequest, ... }
  const firstChild = (request.value as forge.asn1.Asn1[])[0];
  const ocspRequest = forge.asn1.create(
    forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
      // tbsRequest ::= SEQUENCE { ... requestList SEQUENCE OF Request ... }
      forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
        firstChild,
      ]),
    ]);

  const der = forge.asn1.toDer(ocspRequest).getBytes();
  return Buffer.from(der, 'binary');
}

// ---------------------------------------------------------------------------
// OCSP response parsing — minimal: extract status field only.
// ---------------------------------------------------------------------------

function parseOcspResponse(body: Buffer, responderUrl: string): OcspResult {
  const asn1 = forge.asn1.fromDer(forge.util.createBuffer(body.toString('binary')));
  // OCSPResponse ::= SEQUENCE { responseStatus ENUM, responseBytes [0] EXPLICIT ResponseBytes OPTIONAL }
  const responseStatus = (asn1.value as forge.asn1.Asn1[])[0];
  const statusByte = (responseStatus.value as string).charCodeAt(0);
  if (statusByte !== 0) {
    // 1=malformed 2=internalError 3=tryLater 5=sigRequired 6=unauthorized
    return { status: 'error', responderUrl, errorReason: `responder-status-${statusByte}` };
  }
  const responseBytes = (asn1.value as forge.asn1.Asn1[])[1];
  if (!responseBytes) return { status: 'error', responderUrl, errorReason: 'no-responseBytes' };
  // [0] EXPLICIT → unwrap once.
  const inner = (responseBytes.value as forge.asn1.Asn1[])[0];
  // ResponseBytes ::= SEQUENCE { responseType OID, response OCTET STRING }
  const responseOctet = (inner.value as forge.asn1.Asn1[])[1];
  const basicResp = forge.asn1.fromDer(
    forge.util.createBuffer(responseOctet.value as string),
  );
  // BasicOCSPResponse ::= SEQUENCE { tbsResponseData ResponseData, ... }
  const tbsResponseData = (basicResp.value as forge.asn1.Asn1[])[0];
  // ResponseData ::= SEQUENCE { ..., responses SEQUENCE OF SingleResponse, ... }
  // The responses field is the first SEQUENCE-of after producedAt; navigate by type.
  const tbsChildren = tbsResponseData.value as forge.asn1.Asn1[];
  let responsesSeq: forge.asn1.Asn1 | null = null;
  for (const child of tbsChildren) {
    if (
      child.type === forge.asn1.Type.SEQUENCE &&
      Array.isArray(child.value) &&
      child.value.length > 0 &&
      (child.value[0] as forge.asn1.Asn1).type === forge.asn1.Type.SEQUENCE
    ) {
      // heuristic: the responses SEQUENCE-of is the first SEQUENCE whose
      // first element is itself a SEQUENCE (a SingleResponse). producedAt
      // is GENERALIZEDTIME; responderID is [1]/[2] tagged.
      responsesSeq = child;
      break;
    }
  }
  if (!responsesSeq) return { status: 'error', responderUrl, errorReason: 'no-responses' };
  const single = (responsesSeq.value as forge.asn1.Asn1[])[0];
  // SingleResponse ::= SEQUENCE { certID CertID, certStatus CertStatus, thisUpdate ... }
  const certStatus = (single.value as forge.asn1.Asn1[])[1];
  // certStatus is a CHOICE: [0] IMPLICIT NULL (good), [1] IMPLICIT RevokedInfo, [2] IMPLICIT UnknownInfo.
  if (certStatus.tagClass === forge.asn1.Class.CONTEXT_SPECIFIC) {
    if (certStatus.type === 0) return { status: 'good',    responderUrl };
    if (certStatus.type === 1) {
      // RevokedInfo ::= SEQUENCE { revocationTime GeneralizedTime, ... }
      const revTime = (certStatus.value as forge.asn1.Asn1[])[0];
      const revokedAt = forge.asn1.generalizedTimeToDate(revTime.value as string);
      return { status: 'revoked', responderUrl, revokedAt };
    }
    if (certStatus.type === 2) return { status: 'unknown', responderUrl };
  }
  return { status: 'error', responderUrl, errorReason: 'unparseable-certStatus' };
}
