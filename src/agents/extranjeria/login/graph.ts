/**
 * Extranjería login — thin wrapper around the generic config-driven login graph.
 * Real auth flow + selectors live in src/core/login/portals.ts.
 *
 * NOTE: Mercurio + Infoext are Akamai-WAFed and may reject our Playwright
 * fingerprint. TIE permit expiry is NOT in Extranjería — that lives in
 * Policía Nacional sede (separate portal config, not yet built).
 */

import { runGenericLogin } from '../../../core/login/generic-graph.js';
import { EXTRANJERIA } from '../../../core/login/portals.js';
import type { LoginInput, LoginResult } from '../../../core/login/types.js';

export async function runExtranjeriaLogin(input: LoginInput): Promise<LoginResult> {
  return runGenericLogin({ ...input, config: EXTRANJERIA });
}
