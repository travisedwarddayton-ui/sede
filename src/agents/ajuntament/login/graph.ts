/**
 * Ajuntament login — thin wrapper around the generic config-driven login graph.
 * Real auth flow + selectors live in src/core/login/portals.ts.
 *
 * Today only Madrid (AJUNTAMENT_MADRID config) is wired. Adding Barcelona /
 * Valencia / other municipios = adding a new PortalConfig + selecting based
 * on input.municipio. POC scope: Madrid only.
 */

import { runGenericLogin } from '../../../core/login/generic-graph.js';
import { AJUNTAMENT_MADRID } from '../../../core/login/portals.js';
import type { LoginInput, LoginResult } from '../../../core/login/types.js';

export async function runAjuntamentLogin(input: LoginInput): Promise<LoginResult> {
  return runGenericLogin({ ...input, config: AJUNTAMENT_MADRID });
}
