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
 * Split a patch into the Mongo `$set` and `$unset` halves under `prefix`.
 *
 * The three-state contract every profile writer obeys — this is the whole
 * reason the profile converges rather than accumulating:
 *
 *   value      the graph read it        → $set
 *   null       the graph LOOKED and the source does not carry it → $unset
 *   undefined  the graph did not look at all → left exactly as it was
 *
 * Collapsing the middle case into the third is what made the profile
 * monotonic: a debt that gets paid, an expediente that closes, an activity
 * that goes de alta, or a field whose extractor stops returning junk could
 * never clear, because "no longer present" was indistinguishable from "not
 * attempted". The last bad value simply stayed forever.
 *
 * So: writers that genuinely attempted a field must pass `?? null`, not leave
 * it undefined. `undefined` is reserved for dimensions a given run never
 * touched.
 */
/**
 * A patch shape where every key may additionally be `null`, meaning "the graph
 * looked and the source does not carry this — clear it".
 */
export type Clearable<T> = { [K in keyof T]?: T[K] | null };

export function splitPatch(
  prefix: string,
  patch: Record<string, unknown>,
): { set: Record<string, unknown>; unset: Record<string, ''> } {
  const set: Record<string, unknown> = {};
  const unset: Record<string, ''> = {};
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;          // not attempted — keep prior value
    if (v === null) unset[`${prefix}.${k}`] = '';   // attempted, absent — clear
    else set[`${prefix}.${k}`] = v;
  }
  return { set, unset };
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
 *   - A key passed as `null` is $unset — see splitPatch for why that matters.
 *   - Always bumps `updatedAt`.
 */
export async function updateProfileSection<
  D extends ProfileDimension,
  P extends Clearable<DimensionType<D>>,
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

  // Dotted paths so we never clobber unrelated sub-fields.
  const { set, unset } = splitPatch(dimension, patch as Record<string, unknown>);
  set.updatedAt = now;

  // $set with dotted path `<dimension>.<key>` conflicts with $setOnInsert
  // that touches the same dimension as a whole. Initialise only the
  // OTHER dimensions so first-write upserts don't 40051.
  await col.updateOne(
    { tenantId },
    {
      $set: set,
      ...(Object.keys(unset).length ? { $unset: unset } : {}),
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
 *
 * Same three-state contract as updateProfileSection: `null` clears the field,
 * `undefined` leaves it alone. See splitPatch.
 */
export async function updateProfileSource<K extends keyof UserProfileSources>(
  tenantId: string,
  source: K,
  patch: Clearable<NonNullable<UserProfileSources[K]>>,
): Promise<void> {
  if (!tenantId)             throw new Error('updateProfileSource: tenantId required');
  if (!source)               throw new Error('updateProfileSource: source required');
  if (!patch || Object.keys(patch).length === 0) return;

  const col = await userProfilesCol();
  const now = new Date();
  const { set, unset } = splitPatch(`sources.${String(source)}`, patch as Record<string, unknown>);
  set.updatedAt = now;
  // CRITICAL: $set with dotted path `sources.<k>.<field>` conflicts with
  // $setOnInsert that also touches `sources`. Only initialise the OTHER
  // dimensions on first insert.
  await col.updateOne(
    { tenantId },
    {
      $set: set,
      ...(Object.keys(unset).length ? { $unset: unset } : {}),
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
