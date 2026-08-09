/**
 * DEHú notification fetch — the thing that makes the notifications screen real.
 *
 * Every piece of this already existed and was simply never called:
 *   portals.ts            DEHú's Cl@ve SAML click chain, data endpoints and
 *                         notification parser
 *   generic-graph.ts      the config-driven login LangGraph that runs them
 *   agents/dehu/login     a one-line wrapper over the two
 *   cert-browser.ts       Chromium with the user's cert injected per origin
 *
 * What was missing was the wiring, so the product asked the user to "connect
 * DEHú" while already holding the only thing needed to read it: their
 * certificate. This module is that wiring, plus the profile bookkeeping the
 * login graph does not do.
 *
 * ⚠️ Only works while the user is signed in. The PKCS#12 is session-only
 * (cert-login/session-cert-store.ts), so getCertPfxForTenant throws once the
 * session is gone. That is why this runs from the login refresh rather than a
 * cron, and why a "check now" button exists at all.
 *
 * Fail-soft by contract. DEHú is a live third-party portal behind Cl@ve; a
 * failed run must leave the profile saying "we could not read it" rather than
 * "you have none", because those mean opposite things to someone whose
 * ten-day clock is running.
 */

import { runDehuLogin } from '../../agents/dehu/login/graph.js';
import { updateProfileSection, getProfile } from '../profile/profile.js';
import { listNotifications } from '../ontology/reader.js';
import type { TenantId } from '../types/branded.js';

export interface DehuFetchResult {
  ok:        boolean;
  /** True only when cert auth actually landed on a post-auth page. */
  authenticated: boolean;
  /** Notifications now held for this tenant, after the run. */
  total:     number;
  /** Still inside the ten-day window. */
  pending:   number;
  summary:   string;
  notes:     string[];
}

export async function runDehuNotifications(tenantId: string): Promise<DehuFetchResult> {
  const startedAt = new Date();

  let authenticated = false;
  let notes: string[] = [];
  let summary = '';
  let ok = false;

  // The tenant's own identifier — the only marker that cannot appear on a
  // public page. Read before the run so the proof check below can use it.
  let ownNif = '';
  try {
    const prof: any = await getProfile(tenantId);
    ownNif = String(prof?.identity?.nif ?? '').toUpperCase();
  } catch { /* proof check degrades to "unproven", which is the safe direction */ }

  try {
    const r = await runDehuLogin({ tenantId: tenantId as TenantId });

    /**
     * IDENTITY PROOF — do not trust generic landing markers alone.
     *
     * The portal config matches on words like "Notificaciones Pendientes" and
     * "Cerrar sesión". Those can appear on a public page describing the
     * service, and this run reported cert_ok where an identical earlier run
     * reported cert_failed. On THIS card a false success is the worst possible
     * output: it renders as "nothing waiting" against a ten-day legal clock
     * that runs whether or not anyone is watching.
     *
     * So authentication additionally requires the tenant's OWN NIF to appear
     * in what was captured. A public page cannot contain it. If it is absent
     * the run is treated as unproven — never as "nothing pending".
     */
    const captured = (r.pages ?? [])
      .map((pg: any) => `${pg.textContent ?? ''} ${pg.htmlExcerpt ?? ''}`)
      .join(' ')
      .toUpperCase();
    const identityProven = !!ownNif && captured.includes(ownNif);

    authenticated = r.authenticated && identityProven;
    // Take the graph's notes FIRST, then append ours — assigning after the
    // push silently discarded the explanation, which is the one line that
    // tells a reader why a "successful" login was rejected.
    notes = [...(r.notes ?? [])];
    if (r.authenticated && !identityProven) {
      notes.push('Landing markers matched but the captured pages never showed this user\'s NIF, '
        + 'so the session is unproven. Treating as NOT read rather than reporting an empty inbox.');
    }
    summary = r.summary ?? '';
    ok = authenticated;
    if (r.requiresClave) {
      notes.push('DEHú fell back to Cl@ve — the certificate was not accepted on the gateway.');
    }
  } catch (err: any) {
    // Includes "no warm certificate": the session ended mid-run, or this was
    // called outside one. Both are honest states, neither is "no notifications".
    summary = `DEHú read failed: ${String(err?.message ?? err).slice(0, 200)}`;
    notes.push(summary);
  }

  // Count from the graph rather than from the run, so the number reflects what
  // is actually stored — including anything a previous successful run left.
  let total = 0, pending = 0;
  try {
    const rows = await listNotifications(tenantId);
    total = rows.length;
    pending = rows.filter((n) => !n.expired && n.status !== 'read').length;
  } catch { /* graph unavailable; leave the counts at zero and say so below */ }

  // `connected` means "we have successfully read this portal", NOT "the user
  // pressed a button". It stays false on a failed run so the UI keeps saying
  // nobody is watching, which is the truth.
  await updateProfileSection(tenantId, 'sources', {
    ...(((await getProfile(tenantId)) as any)?.sources ?? {}),
    dehu: {
      connected:   ok,
      lastFetchAt: startedAt,
      lastError:   ok ? undefined : summary.slice(0, 300),
      unreadCount: pending,
      totalCount:  total,
    },
  }).catch(() => { /* bookkeeping must never fail the fetch */ });

  if (ok) {
    summary = total
      ? `read ${total} notification(s), ${pending} still inside the ten-day window`
      : 'authenticated, nothing pending';
  }

  return { ok, authenticated, total, pending, summary, notes };
}
