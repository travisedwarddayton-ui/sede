/**
 * DEHú login — thin wrapper around the generic config-driven login graph.
 * Real auth flow + selectors live in src/core/login/portals.ts.
 */

import { runGenericLogin } from '../../../core/login/generic-graph.js';
import { DEHU } from '../../../core/login/portals.js';
import type { LoginInput, LoginResult } from '../../../core/login/types.js';

export async function runDehuLogin(input: LoginInput): Promise<LoginResult> {
  return runGenericLogin({ ...input, config: DEHU });
}
