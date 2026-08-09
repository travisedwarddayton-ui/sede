/**
 * Seguridad Social (TGSS) read — the wiring that was never built.
 *
 * `runSegSocialLogin` and the whole SEG_SOCIAL portal config already existed:
 * cert origins, the TUSS-R login portlet, landing markers, and three data
 * endpoints including the cotización report for autónomos. What was missing was
 * the same thing DEHú was missing before it — a caller, an identity proof, a
 * parser and the profile bookkeeping. `refresh.ts` said "segsocial: enabled but
 * driver not yet built" whether the flag was on or off.
 *
 * This matters beyond one card. Four separate things a person needs to know are
 * blocked behind it: what their cuota actually is, whether the base matches
 * their real income, what the year-end regularización will settle, and how long
 * a tarifa plana has left. None can be answered without reading TGSS, and none
 * may be guessed. See docs/INFORMATION_NEEDS.md.
 *
 * ⚠️ Same session constraint as DEHú: the PKCS#12 lives only while the user is
 * signed in, so this runs from the login refresh, not from a cron.
 *
 * Fail-soft by contract. A failed run must leave the profile saying "we could
 * not read it" rather than "there is nothing", because a base Sede did not read
 * and a base that does not exist are opposite claims.
 */

import { runSegSocialLogin } from '../../agents/segsocial/login/graph.js';
import { updateProfileSection, getProfile } from '../profile/profile.js';
import type { TenantId } from '../types/branded.js';

export interface SegSocialFetchResult {
  ok:            boolean;
  /** True only when cert auth landed on a post-auth page AND proved identity. */
  authenticated: boolean;
  /** Parsed facts. Null means NOT FOUND on the page, never zero or a default. */
  nuss:          string | null;
  regime:        string | null;
  baseEur:       number | null;
  summary:       string;
  notes:         string[];
}

/**
 * Extractors key on the exact Spanish labels the portal config already asserts
 * in `SEG_SOCIAL.landingMarkers` — "Número de la Seguridad Social", the régimen
 * names — plus the standard label of the cotización report. Those strings come
 * from someone who had the real pages in front of them, so keying on them is
 * grounded in the config rather than guessed by me.
 *
 * Every one of these returns null when it does not match. A parser that
 * defaults is a parser that invents, and on this page an invented base is a
 * number somebody would act on.
 */
export const __extract = {
  /** 12 digits, usually written NN NNNNNNNN NN or with slashes. */
  nuss(text: string): string | null {
    const m = text.match(/N[úu]mero de la Seguridad Social[^0-9]{0,40}(\d[\d\s/.-]{9,20}\d)/i);
    if (!m) return null;
    const digits = m[1].replace(/\D/g, '');
    return digits.length === 12 ? digits : null;
  },

  regime(text: string): string | null {
    if (/R[ée]gimen Especial de Trabajadores Aut[óo]nomos|\bRETA\b/i.test(text)) return 'RETA';
    if (/R[ée]gimen General/i.test(text)) return 'general';
    return null;
  },

  /**
   * "Base de cotización: 1.234,56" in Spanish notation — dot for thousands,
   * comma for decimals. Anything that does not parse to a positive number is
   * treated as not found.
   */
  baseEur(text: string): number | null {
    const m = text.match(/Base de cotizaci[óo]n[^0-9]{0,40}([\d.]+,\d{2}|\d+)/i);
    if (!m) return null;
    const n = Number(m[1].replace(/\./g, '').replace(',', '.'));
    return Number.isFinite(n) && n > 0 ? n : null;
  },
};

export async function runSegSocialRead(tenantId: string): Promise<SegSocialFetchResult> {
  const startedAt = new Date();

  let authenticated = false;
  let notes: string[] = [];
  let summary = '';
  let ok = false;
  let nuss: string | null = null;
  let regime: string | null = null;
  let baseEur: number | null = null;

  // Read before the run so the identity proof below can use it.
  let ownNif = '';
  try {
    const prof: any = await getProfile(tenantId);
    ownNif = String(prof?.identity?.nif ?? '').toUpperCase();
  } catch { /* proof degrades to "unproven", which is the safe direction */ }

  try {
    const r = await runSegSocialLogin({ tenantId: tenantId as TenantId });

    /**
     * IDENTITY PROOF — the same rule DEHú needed, for the same reason.
     *
     * SEG_SOCIAL's landing markers are ordinary Spanish phrases that appear on
     * public pages describing the service. Matching them is not proof of a
     * session. The tenant's own NIF cannot appear on a public page, so it is
     * required before any of this is called authenticated. Absent it, the run
     * is unproven — never "you have no base".
     */
    const captured = (r.pages ?? [])
      .map((pg: any) => `${pg.textContent ?? pg.text ?? ''} ${pg.htmlExcerpt ?? ''}`)
      .join(' ');
    const identityProven = !!ownNif && captured.toUpperCase().includes(ownNif);

    authenticated = r.authenticated && identityProven;
    notes = [...(r.notes ?? [])];
    if (r.authenticated && !identityProven) {
      notes.push('Landing markers matched but the captured pages never showed this user\'s NIF, '
        + 'so the session is unproven. Treating as NOT read rather than reporting an empty base.');
    }
    summary = r.summary ?? '';
    ok = authenticated;

    // Parse only from a proven session. Reading numbers off a page we cannot
    // prove belongs to this person is how one tenant's base becomes another's.
    if (authenticated) {
      nuss    = __extract.nuss(captured);
      regime  = __extract.regime(captured);
      baseEur = __extract.baseEur(captured);
      if (baseEur === null) {
        notes.push('Authenticated, but no contribution base was found on the captured pages. '
          + 'The cotización report is a server-side PDF on this portal, so the base may not be '
          + 'in the HTML at all. Recorded as not found rather than as zero.');
      }
    }
  } catch (err: any) {
    summary = `Seguridad Social read failed: ${String(err?.message ?? err).slice(0, 200)}`;
    notes.push(summary);
  }

  // `connected` means "we have successfully read this portal", not "the user
  // asked us to". It stays false on a failed run so every consumer keeps
  // treating the base as unknown.
  await updateProfileSection(tenantId, 'sources', {
    ...(((await getProfile(tenantId)) as any)?.sources ?? {}),
    segsocial: {
      connected:   ok,
      lastFetchAt: startedAt,
      lastError:   ok ? undefined : summary.slice(0, 300),
      ...(nuss    ? { nuss }        : {}),
      ...(regime  ? { regime }      : {}),
      ...(baseEur !== null ? { contributionBaseEur: baseEur, contributionBaseAsOf: startedAt } : {}),
    },
  }).catch(() => { /* bookkeeping must never fail the fetch */ });

  if (ok) {
    summary = baseEur !== null
      ? `read Seguridad Social: base ${baseEur.toFixed(2)} €${regime ? ` (${regime})` : ''}`
      : `authenticated with Seguridad Social${regime ? ` (${regime})` : ''}, no base found in the HTML`;
  }

  return { ok, authenticated, nuss, regime, baseEur, summary, notes };
}
