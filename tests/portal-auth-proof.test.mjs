/**
 * Portal authentication — identity proof, for every portal.
 *
 * The marker sets are ordinary Spanish words that appear on public pages
 * describing each service. Markers alone declared sessions that did not exist.
 * These tests hold the rule that fixed it, across the whole registry rather
 * than for the one portal where it was found.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { PORTAL_REGISTRY } from '../src/core/login/portals.ts';
import { __testables } from '../src/core/login/generic-graph.ts';

const { detectAuthenticated, detectAuthenticatedProven } = __testables;
const NIF = 'X1234567L';

describe('every portal is protected, not just the one that failed', () => {
  for (const [slug, cfg] of Object.entries(PORTAL_REGISTRY)) {
    test(`${slug}: a page with markers but WITHOUT the user's NIF is not a session`, () => {
      // Build a page that satisfies this portal's own positive markers.
      const marker = cfg.landingMarkers.textRxAny[0].source.replace(/[\\^$.*+?()[\]{}|\\\\]/g, '');
      const publicPage = `<html><body>${marker} Cerrar sesión Notificaciones Pendientes</body></html>`;
      assert.equal(
        detectAuthenticatedProven('https://x/', publicPage, cfg, NIF), false,
        `${slug} accepted a page that never proved whose it was`);
    });

    test(`${slug}: the same page WITH the NIF is accepted`, () => {
      const marker = cfg.landingMarkers.textRxAny[0].source.replace(/[\\^$.*+?()[\]{}|\\\\]/g, '');
      const mine = `<html><body>${marker} Cerrar sesión Notificaciones Pendientes con NIF ${NIF}</body></html>`;
      // Only assert when the portal's own markers actually match our synthetic
      // page — otherwise we are testing the fixture, not the rule.
      if (detectAuthenticated('https://x/', mine, cfg)) {
        assert.equal(detectAuthenticatedProven('https://x/', mine, cfg, NIF), true,
          `${slug} rejected a page carrying the user's own NIF`);
      }
    });
  }

  test('an unknown identity falls back to markers rather than failing shut', () => {
    const cfg = PORTAL_REGISTRY.dehu;
    const page = '<html><body>Notificaciones Pendientes Cerrar sesión</body></html>';
    assert.equal(detectAuthenticatedProven('https://x/', page, cfg, ''), true);
  });

  test('a negative marker still wins even when the NIF is present', () => {
    const cfg = PORTAL_REGISTRY.dehu;
    const page = `<html><body>Acceder a DEHú Notificaciones Pendientes ${NIF}</body></html>`;
    assert.equal(detectAuthenticatedProven('https://x/', page, cfg, NIF), false);
  });
});

// ---------------------------------------------------------------------------
// What a failed read is allowed to claim
// ---------------------------------------------------------------------------

/**
 * The bug these pin: `generic-graph` swallowed every pre-flight error with
 * `.catch(() => [])`, and `buildLoginSummary` had no branch for an empty page
 * list. An aborted run — most often "the session ended so there is no warm
 * certificate" — fell through to "cert NOT accepted. Login failed.", telling
 * the user a portal had refused their certificate when nothing was contacted.
 *
 * Four outcomes, four different claims. Conflating any two of them puts a false
 * cause on the screen, and the fixes for them are not the same.
 */
const page = (o) => ({
  url: 'https://portal.example/', finalUrl: 'https://portal.example/', status: 0, ok: false,
  title: '', certAccepted: false, htmlExcerpt: '', links: [], text: '', durationMs: 1, ...o,
});

describe('a failed read never claims more than it knows', () => {
  test('nothing attempted is not a refusal', async () => {
    const { buildLoginSummary } = await import('../src/core/login/primitives.ts');
    for (const pages of [[], [page({ error: 'never started: no warm certificate for tenant' })]]) {
      const { summary, notes } = buildLoginSummary('dehu', pages);
      assert.match(summary, /never started/);
      assert.ok(!/did not accept|NOT accepted/i.test(summary),
        'an unattempted read claimed the certificate was refused');
      assert.ok(notes.includes('dehu_never_started'));
    }
  });

  test('attempted but unanswered is not a refusal either', async () => {
    const { buildLoginSummary } = await import('../src/core/login/primitives.ts');
    const { summary, notes } = buildLoginSummary('dehu', [page({ error: 'net::ERR_TIMED_OUT' })]);
    assert.match(summary, /no response from the portal/);
    assert.match(summary, /ERR_TIMED_OUT/);
    assert.ok(!/did not accept/i.test(summary));
    assert.ok(notes.includes('dehu_no_response'));
  });

  test('answered and declined IS a refusal, and says so', async () => {
    const { buildLoginSummary } = await import('../src/core/login/primitives.ts');
    const { summary } = buildLoginSummary('dehu', [page({ status: 200 })]);
    assert.match(summary, /answered but did not accept the certificate/);
  });

  test('accepted is reported without hedging', async () => {
    const { buildLoginSummary } = await import('../src/core/login/primitives.ts');
    const { summary, notes } = buildLoginSummary('dehu', [page({ status: 200, certAccepted: true })]);
    assert.match(summary, /cert accepted on all 1 probe URL/);
    assert.ok(notes.includes('dehu_cert_ok'));
  });
});
