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
