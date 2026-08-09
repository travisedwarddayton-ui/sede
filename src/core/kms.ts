/**
 * Sede KMS — envelope encryption for sensitive blobs (digital certs, P12 keys).
 *
 * ⚠️ CURRENTLY UNWIRED (2026-08-09). Nothing imports this module. The cert
 * path no longer persists the PKCS#12 at all — it is held in process memory
 * for the session only, in src/core/cert-login/session-cert-store.ts. This
 * file is kept intact, not deleted, because it is the correct implementation
 * to re-wire if a GCP billing account is ever reopened and a CMK provisioned;
 * see docs/DEPLOY.md. Do not assume it runs.
 *
 * Pattern: per-blob random 256-bit DEK encrypts the payload with AES-256-GCM.
 * The DEK itself is wrapped by a Google Cloud KMS symmetric CMK and the wrapped
 * blob is stored alongside the ciphertext. Decryption fetches the wrapped DEK
 * back through KMS, then unwraps locally.
 *
 * Fail-closed: if SEDE_GCP_PROJECT / SEDE_KMS_LOCATION / SEDE_KMS_KEYRING /
 * SEDE_KMS_KEY are not all set, every call throws. There is no fake/in-memory
 * fallback — production paths only.
 */

import { KeyManagementServiceClient } from '@google-cloud/kms';
import {
  randomBytes,
  createCipheriv,
  createDecipheriv,
  type CipherGCM,
  type DecipherGCM,
} from 'node:crypto';

const ALGO = 'aes-256-gcm';
const DEK_BYTES = 32;
const NONCE_BYTES = 12;
const AUTH_TAG_BYTES = 16;

export interface KmsConfig {
  projectId:  string;
  location:   string;
  keyRing:    string;
  cryptoKey:  string;
}

export interface SealedBlob {
  /** KMS-wrapped data-encryption key (base64). */
  wrappedDek: string;
  /** AES-256-GCM ciphertext (base64). */
  ciphertext: string;
  /** 96-bit nonce / IV (base64). */
  nonce: string;
  /** 128-bit GCM auth tag (base64). */
  authTag: string;
  /** Resource name of the KMS CMK used, for forward-compat / audit. */
  kmsKeyName: string;
}

// ---------------------------------------------------------------------------
// Configuration — strict, fail-closed
// ---------------------------------------------------------------------------

function readConfig(): KmsConfig {
  const projectId = process.env.SEDE_GCP_PROJECT;
  const location  = process.env.SEDE_KMS_LOCATION;
  const keyRing   = process.env.SEDE_KMS_KEYRING;
  const cryptoKey = process.env.SEDE_KMS_KEY;
  const missing: string[] = [];
  if (!projectId) missing.push('SEDE_GCP_PROJECT');
  if (!location)  missing.push('SEDE_KMS_LOCATION');
  if (!keyRing)   missing.push('SEDE_KMS_KEYRING');
  if (!cryptoKey) missing.push('SEDE_KMS_KEY');
  if (missing.length > 0) {
    throw new Error(
      `[sede/kms] not configured — missing env: ${missing.join(', ')}. ` +
      `Sede refuses to start without real KMS. Provision a CMK in GCP and set ` +
      `all four vars before retrying.`
    );
  }
  return {
    projectId: projectId!,
    location:  location!,
    keyRing:   keyRing!,
    cryptoKey: cryptoKey!,
  };
}

function keyResourceName(cfg: KmsConfig): string {
  return `projects/${cfg.projectId}/locations/${cfg.location}` +
         `/keyRings/${cfg.keyRing}/cryptoKeys/${cfg.cryptoKey}`;
}

// ---------------------------------------------------------------------------
// Client (lazy, single per process)
// ---------------------------------------------------------------------------

let _client: KeyManagementServiceClient | null = null;
let _config: KmsConfig | null = null;

function client(): { kms: KeyManagementServiceClient; cfg: KmsConfig; keyName: string } {
  if (_client === null || _config === null) {
    _config = readConfig();
    _client = new KeyManagementServiceClient();
  }
  return { kms: _client, cfg: _config, keyName: keyResourceName(_config) };
}

/** Test-only — allows unit tests to inject a stub client without env vars. */
export function __setKmsClientForTests(
  c: KeyManagementServiceClient | null,
  cfg: KmsConfig | null,
): void {
  _client = c;
  _config = cfg;
}

// ---------------------------------------------------------------------------
// Seal / unseal
// ---------------------------------------------------------------------------

export async function seal(plaintext: Buffer): Promise<SealedBlob> {
  const { kms, keyName } = client();
  const dek   = randomBytes(DEK_BYTES);
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv(ALGO, dek, nonce) as CipherGCM;
  const ct1 = cipher.update(plaintext);
  const ct2 = cipher.final();
  const ciphertext = Buffer.concat([ct1, ct2]);
  const authTag = cipher.getAuthTag();
  const [enc] = await kms.encrypt({ name: keyName, plaintext: dek });
  if (!enc.ciphertext) {
    throw new Error('[sede/kms] KMS encrypt returned no ciphertext');
  }
  const wrappedDek = Buffer.from(enc.ciphertext as Uint8Array).toString('base64');
  return {
    wrappedDek,
    ciphertext: ciphertext.toString('base64'),
    nonce:      nonce.toString('base64'),
    authTag:    authTag.toString('base64'),
    kmsKeyName: keyName,
  };
}

export async function unseal(blob: SealedBlob): Promise<Buffer> {
  const { kms } = client();
  const wrappedDek = Buffer.from(blob.wrappedDek, 'base64');
  const [dec] = await kms.decrypt({
    name: blob.kmsKeyName,
    ciphertext: wrappedDek,
  });
  if (!dec.plaintext) {
    throw new Error('[sede/kms] KMS decrypt returned no plaintext');
  }
  const dek     = Buffer.from(dec.plaintext as Uint8Array);
  if (dek.length !== DEK_BYTES) {
    throw new Error(`[sede/kms] unwrapped DEK has wrong length ${dek.length}`);
  }
  const nonce   = Buffer.from(blob.nonce,    'base64');
  const authTag = Buffer.from(blob.authTag,  'base64');
  const ct      = Buffer.from(blob.ciphertext, 'base64');
  if (nonce.length   !== NONCE_BYTES)    throw new Error('[sede/kms] nonce length');
  if (authTag.length !== AUTH_TAG_BYTES) throw new Error('[sede/kms] auth tag length');
  const decipher = createDecipheriv(ALGO, dek, nonce) as DecipherGCM;
  decipher.setAuthTag(authTag);
  const pt1 = decipher.update(ct);
  const pt2 = decipher.final();
  return Buffer.concat([pt1, pt2]);
}
