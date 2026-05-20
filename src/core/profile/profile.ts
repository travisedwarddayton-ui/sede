/**
 * Consolidated user-profile read/write helpers.
 *
 * Pattern: every LangGraph's `persist_to_profile` node calls
 * `updateProfileSection(tenantId, 'fiscal', { ...patch })` with only the
 * keys it owns. MongoDB merges via $set at the section path. The doc is
 * idempotent — re-running a graph overwrites its dimension cleanly.
 *
 * `getProfile()` is the single read the dashboard + Tax Assistant call
 * to get the user's full situation in one round-trip.
 */

import type { Collection } from 'mongodb';
import { systemDb } from '../db/mongo.js';
import type { UserProfile, UserProfileFiscal, UserProfileSources, UserProfileActivity, UserProfileIdentity, ProfileDimension } from './types.js';

const COLLECTION_NAME = 'user_profiles';

export async function userProfilesCol(): Promise<Collection<UserProfile>> {
  return (await systemDb()).collection<UserProfile>(COLLECTION_NAME);
}

/** Ensure the index — one doc per tenant. Idempotent. */
export async function initUserProfiles(): Promise<void> {
  const col = await userProfilesCol();
  await col.createIndex({ tenantId: 1 }, { unique: true });
}

/** Read the full consolidated profile (or null if not provisioned yet). */
export async function getProfile(tenantId: string): Promise<UserProfile | null> {
  const col = await userProfilesCol();
  return col.findOne({ tenantId }, { projection: { _id: 0 } });
}

/**
 * Upsert a slice of the profile under a top-level dimension. Each LangGraph
 * owns its own keys and writes only those — never the entire doc.
 *
 * Example:
 *   await updateProfileSection(tenantId, 'fiscal', {
 *     beckhamVerdict: 'STRONG-CANDIDATE',
 *     filerKinds:     ['autonomo', 'beckham'],
 *   });
 *
 * Behaviour:
 *   - On first call for a tenant, creates the doc with default sub-objects.
 *   - On subsequent calls, $set's only the patched keys under `<dimension>.k`.
 *   - Always bumps `updatedAt`.
 */
export async function updateProfileSection<
  D extends ProfileDimension,
  P extends Partial<DimensionType<D>>,
>(
  tenantId: string,
  dimension: D,
  patch: P,
): Promise<void> {
  if (!tenantId)               throw new Error('updateProfileSection: tenantId required');
  if (!dimension)              throw new Error('updateProfileSection: dimension required');
  if (!patch || Object.keys(patch).length === 0) return;

  const col = await userProfilesCol();
  const now = new Date();

  // Build $set with dotted paths so we never clobber unrelated sub-fields.
  const set: Record<string, unknown> = { updatedAt: now };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;        // skip undefined — keep prior value
    set[`${dimension}.${k}`] = v;
  }

  // $set with dotted path `<dimension>.<key>` conflicts with $setOnInsert
  // that touches the same dimension as a whole. Initialise only the
  // OTHER dimensions so first-write upserts don't 40051.
  await col.updateOne(
    { tenantId },
    {
      $set: set,
      $setOnInsert: {
        tenantId,
        createdAt: now,
        ...(dimension !== 'identity' ? { identity: {} } : {}),
        ...(dimension !== 'fiscal'   ? { fiscal:   {} } : {}),
        ...(dimension !== 'sources'  ? { sources:  {} } : {}),
        ...(dimension !== 'activity' ? { activity: {} } : {}),
      },
    },
    { upsert: true },
  );
}

/**
 * Convenience — upsert one nested source (e.g. sources.holded) without
 * clobbering its peers. Pass the full sub-object you control.
 */
export async function updateProfileSource<K extends keyof UserProfileSources>(
  tenantId: string,
  source: K,
  patch: Partial<NonNullable<UserProfileSources[K]>>,
): Promise<void> {
  if (!tenantId)             throw new Error('updateProfileSource: tenantId required');
  if (!source)               throw new Error('updateProfileSource: source required');
  if (!patch || Object.keys(patch).length === 0) return;

  const col = await userProfilesCol();
  const now = new Date();
  const set: Record<string, unknown> = { updatedAt: now };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    set[`sources.${String(source)}.${k}`] = v;
  }
  // CRITICAL: $set with dotted path `sources.<k>.<field>` conflicts with
  // $setOnInsert that also touches `sources`. Only initialise the OTHER
  // dimensions on first insert.
  await col.updateOne(
    { tenantId },
    {
      $set: set,
      $setOnInsert: {
        tenantId,
        createdAt: now,
        identity: {},
        fiscal:   {},
        activity: {},
      },
    },
    { upsert: true },
  );
}

/** Bump a counter under `activity` and stamp the matching `at` field atomically. */
export async function bumpActivity(
  tenantId: string,
  counterKey: keyof UserProfileActivity,
  atKey?: keyof UserProfileActivity,
): Promise<void> {
  const col = await userProfilesCol();
  const now = new Date();
  const set: Record<string, unknown> = { updatedAt: now };
  if (atKey) set[`activity.${String(atKey)}`] = now;
  // Both $inc and $set hit `activity.X`, so omit `activity` from $setOnInsert.
  await col.updateOne(
    { tenantId },
    {
      $inc: { [`activity.${String(counterKey)}`]: 1 } as any,
      $set: set,
      $setOnInsert: {
        tenantId,
        createdAt: now,
        identity: {}, fiscal: {}, sources: {},
      },
    },
    { upsert: true },
  );
}

// Type-level helper — pulls the actual TS type for a dimension key.
type DimensionType<D extends ProfileDimension> =
  D extends 'identity' ? UserProfileIdentity :
  D extends 'fiscal'   ? UserProfileFiscal   :
  D extends 'sources'  ? UserProfileSources  :
  D extends 'activity' ? UserProfileActivity :
  never;
