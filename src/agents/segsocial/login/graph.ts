/**
 * Seg Social login — thin wrapper around the generic config-driven login graph.
 * Real auth flow + selectors live in src/core/login/portals.ts.
 */

import { runGenericLogin } from '../../../core/login/generic-graph.js';
import { SEG_SOCIAL } from '../../../core/login/portals.js';
import type { LoginInput, LoginResult } from '../../../core/login/types.js';

export async function runSegSocialLogin(input: LoginInput): Promise<LoginResult> {
  return runGenericLogin({ ...input, config: SEG_SOCIAL });
}
