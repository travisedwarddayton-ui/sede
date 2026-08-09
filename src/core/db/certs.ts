/**
 * Sede `certs` system collection.
 *
 * One document per Spanish citizen NIF. Stores cert METADATA ONLY — enough to
 * resolve a returning user back to their tenant and to render validity /
 * issuer on the dashboard. Lives in the system DB (not per-tenant) because
 * cert → tenant mapping is *the* identity primitive — chicken-and-egg if held
 * inside the tenant DB it belongs to.
 *
 * ⚠️ No key material here. The PKCS#12 itself is deliberately NOT persisted;
 * it lives in process memory for the session only, in
 * src/core/cert-login/session-cert-store.ts. A stolen dump of this collection
 * yields names, NIFs and serials — never a usable certificate.
 *
 * Cert rotation: when a user renews their FNMT or idCAT (every 4 years),
 * they re-upload. We replace this document in-place but keep the same NIF
 * and tenantId so all their data is preserved.
 */

import type { Collection } from 'mongodb';
import { getMongoClient } from './mongo.js';

const SYSTEM_DB = 'contra_system';        // shared with the rest of system state
const CERTS_COLLECTION = 'certs';

export interface StoredCert {
  /** Spanish tax ID — the primary key. NIF for Spanish citizens, NIE for residents. */
  nif:           string;
  tenantId:      string;
  fullName:      string;
  certSerial:    string;
  issuerCN:      string;
  notBefore:     Date;
  notAfter:      Date;
  /** SHA-256 fingerprint of the trust root the chain validated against. */
  trustedRootFp: string;
  ocspStatus:    'good' | 'unknown' | 'no-responder';
  sedePingOk:    boolean;
  uploadedAt:    Date;
  lastVerifiedAt:Date;
}

export async function certsCol(): Promise<Collection<StoredCert>> {
  const client = await getMongoClient();
  return client.db(SYSTEM_DB).collection<StoredCert>(CERTS_COLLECTION);
}

export async function ensureCertIndexes(): Promise<void> {
  const col = await certsCol();
  await col.createIndex({ nif:        1 }, { unique: true });
  await col.createIndex({ tenantId:   1 });
  await col.createIndex({ certSerial: 1 });
  await col.createIndex({ notAfter:   1 });
}

export async function findCertByNif(nif: string): Promise<StoredCert | null> {
  const col = await certsCol();
  return col.findOne({ nif });
}

export async function upsertCert(cert: StoredCert): Promise<void> {
  const col = await certsCol();
  await col.replaceOne({ nif: cert.nif }, cert, { upsert: true });
}
