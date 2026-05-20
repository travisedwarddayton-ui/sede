import { MongoClient, type Db, type Collection } from 'mongodb';
import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';
import type {
  Person,
  EmailAccount,
  OAuthToken,
  ConnectedIntegration,
  AgentConfig,
  EmailAccountRegistryEntry,
} from '../types.js';
import { ENTITIES, RUNTIME_COLLECTIONS } from './schema.js';

// ---------------------------------------------------------------------------
// Database naming
// ---------------------------------------------------------------------------
//
//  contra_system             — global: persons, sessions
//  contra_<tenantId_safe>    — per tenant: everything else
//
// Isolation at the database level means no tenantId filter needed on queries
// inside tenant collections — the DB boundary is the security perimeter.
// tenantId is still stored in documents for debuggability and data dumps.

const SYSTEM_DB = 'contra_system';

export function tenantDbName(tenantId: string): string {
  // UUIDs → replace hyphens; result: contra_550e8400_e29b_41d4_...
  return `contra_${tenantId.replace(/-/g, '_')}`;
}

// ---------------------------------------------------------------------------
// Client singleton — one MongoClient, many Db handles
// ---------------------------------------------------------------------------

let _client: MongoClient | null = null;

async function getClient(): Promise<MongoClient> {
  if (_client) return _client;

  const uri = process.env.MONGO_URI;
  if (!uri) throw new Error('MONGO_URI env var is required');

  _client = new MongoClient(uri);
  await _client.connect();
  return _client;
}

// ---------------------------------------------------------------------------
// DB accessors
// ---------------------------------------------------------------------------

export async function systemDb(): Promise<Db> {
  return (await getClient()).db(SYSTEM_DB);
}

async function tenantDb(tenantId: string): Promise<Db> {
  return (await getClient()).db(tenantDbName(tenantId));
}

// ---------------------------------------------------------------------------
// System collections (no tenantId param)
// ---------------------------------------------------------------------------

export async function personsCol(): Promise<Collection<Person>> {
  return (await systemDb()).collection<Person>('persons');
}

export async function emailAccountRegistryCol(): Promise<Collection<EmailAccountRegistryEntry>> {
  return (await systemDb()).collection<EmailAccountRegistryEntry>('email_account_registry');
}

// ---------------------------------------------------------------------------
// Tenant collections (tenantId routes to the right DB)
// ---------------------------------------------------------------------------

export async function emailAccountsCol(tenantId: string): Promise<Collection<EmailAccount>> {
  return (await tenantDb(tenantId)).collection<EmailAccount>('email_accounts');
}

export async function oauthTokensCol(tenantId: string): Promise<Collection<OAuthToken>> {
  return (await tenantDb(tenantId)).collection<OAuthToken>('oauth_tokens');
}

export async function integrationsCol(tenantId: string): Promise<Collection<ConnectedIntegration>> {
  return (await tenantDb(tenantId)).collection<ConnectedIntegration>('connected_integrations');
}

export async function agentConfigsCol(tenantId: string): Promise<Collection<AgentConfig>> {
  return (await tenantDb(tenantId)).collection<AgentConfig>('agent_configs');
}

export async function onboardingCol(tenantId: string): Promise<Collection<Record<string, any>>> {
  return (await tenantDb(tenantId)).collection('onboarding');
}

export async function emailsCol(tenantId: string): Promise<Collection<Record<string, any>>> {
  return (await tenantDb(tenantId)).collection('emails');
}

/**
 * Per-tenant TurboTax / tax-return store. One row per
 * (tenantId, source, kind[, year]). Phase 1 stores
 * `kind: 'agentic_login_snapshot'` rows from the LangGraph; Phase 2 will
 * add per-year `kind: 'return_summary'`, `kind: 'schedule_detail'` etc.
 *
 * Sensitive data — tax data contains income, dependents, employer
 * identifiers. For multi-tenant production, field-level encryption is a
 * P0 follow-up; for the current single-operator local deployment the
 * Mongo volume's at-rest protection is the same tier as
 * integration_credentials and emails.
 */
export async function taxReturnsCol(tenantId: string): Promise<Collection<Record<string, any>>> {
  return (await tenantDb(tenantId)).collection('tax_returns');
}

/**
 * Per-tenant agent-chat conversations. ONE document per
 * (tenantId, agentId, conversationId='default'). Each message carries a
 * 512-dim voyage-3-lite embedding so older turns can be retrieved by
 * semantic similarity when the raw history grows past the window we
 * inline into context. See src/core/conversations/store.ts for read/
 * append/RAG-retrieve helpers.
 *
 * Per-tenant DB isolation is the foundation — every conversation lives
 * inside `contra_<tenantId>`, never crossable from another tenant by
 * construction.
 */
export async function agentConversationsCol(tenantId: string): Promise<Collection<Record<string, any>>> {
  return (await tenantDb(tenantId)).collection('agent_conversations');
}

export async function getTenantDb(tenantId: string) {
  return tenantDb(tenantId);
}

/**
 * MongoClient handle — exposed for libraries (LangGraph MongoDBSaver) that
 * need a raw client + database name pair, not just a Db handle.
 */
export async function getMongoClient(): Promise<MongoClient> {
  return getClient();
}

// ---------------------------------------------------------------------------
// Runtime collection accessors (per-tenant Mongo, no graph node)
// ---------------------------------------------------------------------------

export async function langgraphCheckpointsCol(tenantId: string): Promise<Collection<Record<string, any>>> {
  return (await tenantDb(tenantId)).collection('langgraph_checkpoints');
}

export async function langgraphWritesCol(tenantId: string): Promise<Collection<Record<string, any>>> {
  return (await tenantDb(tenantId)).collection('langgraph_writes');
}

export async function tenantAgentsCol(tenantId: string): Promise<Collection<Record<string, any>>> {
  return (await tenantDb(tenantId)).collection('tenant_agents');
}

export async function bullmqJobsAuditCol(tenantId: string): Promise<Collection<Record<string, any>>> {
  return (await tenantDb(tenantId)).collection('bullmq_jobs_audit');
}

// ---------------------------------------------------------------------------
// System collection accessors — cross-tenant lookups
// ---------------------------------------------------------------------------

export async function tenantChannelsCol(): Promise<Collection<Record<string, any>>> {
  return (await systemDb()).collection('tenant_channels');
}

// ---------------------------------------------------------------------------
// System DB indexes — called once at startup
// ---------------------------------------------------------------------------

export async function ensureIndexes(): Promise<void> {
  const db = await systemDb();
  const persons = db.collection('persons');
  await persons.createIndex({ personId: 1 }, { unique: true });
  await persons.createIndex({ primaryEmail: 1 }, { unique: true });

  const registry = db.collection('email_account_registry');
  await registry.createIndex({ address: 1 }, { unique: true });
  await registry.createIndex({ tenantId: 1 });

  // Channel binding registry — globally unique on (channel, channelAccount).
  // Used by OpenClaw inbound webhook to resolve a channel address → tenantId.
  const channels = db.collection('tenant_channels');
  await channels.createIndex({ channel: 1, channelAccount: 1 }, { unique: true });
  await channels.createIndex({ tenantId: 1 });

  console.log('[mongo] System indexes ensured on contra_system');
}

// ---------------------------------------------------------------------------
// Tenant DB initialization — called when a new tenant is created.
// Indexes are derived from ENTITIES schema so Mongo and FalkorDB stay in sync.
// ---------------------------------------------------------------------------

export async function initTenantMongoDb(tenantId: string): Promise<void> {
  const db = await tenantDb(tenantId);

  // Deduplicate: multiple entities can share a collection (e.g. OAuthToken shares email_accounts key)
  const seen = new Set<string>();

  // Domain entities (canonical) — co-indexed with FalkorDB node labels
  for (const entity of ENTITIES) {
    const col = db.collection(entity.mongoCollection);

    // PK index — unique, derived from mongoKey
    if (!seen.has(`${entity.mongoCollection}:${entity.mongoKey}`)) {
      await col.createIndex({ [entity.mongoKey]: 1 }, { unique: true });
      seen.add(`${entity.mongoCollection}:${entity.mongoKey}`);
    }

    // Additional indexes declared in schema
    for (const idx of entity.mongoIndexes ?? []) {
      await col.createIndex(idx.fields, { unique: idx.unique ?? false });
    }
  }

  // Runtime collections (LangGraph checkpoints, tenant_agents, etc.) — Mongo only, no graph node
  for (const rc of RUNTIME_COLLECTIONS) {
    const col = db.collection(rc.collection);
    for (const idx of rc.indexes) {
      await col.createIndex(idx.fields, { unique: idx.unique ?? false });
    }
  }

  console.log(`[mongo] Tenant DB initialized: ${tenantDbName(tenantId)} (${ENTITIES.length} entities + ${RUNTIME_COLLECTIONS.length} runtime collections)`);
}

// ---------------------------------------------------------------------------
// Session store URI — MongoStore needs its own URL pointing to system DB
// ---------------------------------------------------------------------------

export function getSystemMongoUri(): string {
  const uri = process.env.MONGO_URI || 'mongodb://localhost:27017';
  try {
    const u = new URL(uri);
    u.pathname = `/${SYSTEM_DB}`;
    return u.toString();
  } catch {
    // Fallback: strip everything after the port and append DB name
    return uri.replace(/\/[^/]*$/, '') + `/${SYSTEM_DB}`;
  }
}

// ---------------------------------------------------------------------------
// Token encryption / decryption — AES-256-GCM
// ---------------------------------------------------------------------------

function getEncryptionKey(): Buffer {
  const hex = process.env.ENCRYPTION_KEY;
  if (!hex || hex.length !== 64) {
    throw new Error('ENCRYPTION_KEY must be a 64-char hex string (32 bytes)');
  }
  return Buffer.from(hex, 'hex');
}

/**
 * Encrypt a plaintext token string.
 * Returns: `iv:authTag:ciphertext` — all hex-encoded.
 */
export function encryptToken(plaintext: string): string {
  const key = getEncryptionKey();
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);

  const encrypted = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();

  return `${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

/**
 * Decrypt a token produced by encryptToken.
 */
export function decryptToken(encrypted: string): string {
  const key = getEncryptionKey();
  const parts = encrypted.split(':');
  if (parts.length !== 3) throw new Error('Invalid encrypted token format');

  const [ivHex, authTagHex, ciphertextHex] = parts;
  const iv = Buffer.from(ivHex, 'hex');
  const authTag = Buffer.from(authTagHex, 'hex');
  const ciphertext = Buffer.from(ciphertextHex, 'hex');

  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);

  return Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]).toString('utf8');
}
