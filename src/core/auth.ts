import { v4 as uuidv4 } from 'uuid';
import { randomBytes } from 'crypto';
import { getOrCreateTenant, addConnectedIntegration, getTenant } from './tenant.js';
import { emailAccountsCol, oauthTokensCol, encryptToken } from './db/mongo.js';
import {
  findAddressOwner,
  registerAddress,
  clearAccountNeedsReauth,
  getAccountById,
  listAccountsByTenant,
} from './email-accounts.js';
import { connectIntegration } from '../integrations/registry.js';
import { syncIntegrationBackground } from '../integrations/sync.js';
import { provisionAgents } from '../agents/provisioner.js';
import type { PersonSession } from './types.js';

const REDIRECT_BASE = process.env.BASE_URL || 'http://localhost:3200';
const PENDING_OAUTH_TTL_MS = 10 * 60_000;

// ---------------------------------------------------------------------------
// Pending-OAuth state (lives in express-session — tamper-proof, single-use)
// ---------------------------------------------------------------------------

export type OAuthMode =
  | 'signin'
  | 'add-inbox'
  | 'reconnect'
  | 'add-google-service';

export interface PendingOAuth {
  mode:          OAuthMode;
  nonce:         string;
  tenantId?:     string;
  accountId?:    string;
  /** For add-google-service: which integration ID to mark connected on callback */
  integrationId?: string;
  provider:      'google' | 'microsoft';
  expiresAt:     number;
}

export interface OAuthSessionLike {
  user?: PersonSession;
  pendingOAuth?: PendingOAuth;
}

export function newNonce(): string {
  return randomBytes(16).toString('hex');
}

export class AddressConflictError extends Error {
  constructor(public readonly address: string) {
    super(`Address ${address} is already attached to a different account`);
    this.name = 'AddressConflictError';
  }
}

// ---------------------------------------------------------------------------
// Google OAuth
// ---------------------------------------------------------------------------

const GOOGLE_BASE_SCOPES = [
  'openid',
  'email',
  'profile',
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.send',
];

const GOOGLE_SCOPES = GOOGLE_BASE_SCOPES.join(' ');

/**
 * Scopes added when connecting a specific Google service (Calendar / Drive /
 * Business Profile). The OAuth URL includes base + the target service's scopes
 * so the user re-consents to a superset; the existing primary account's token
 * is replaced with the broader-scoped one.
 */
const GOOGLE_SERVICE_SCOPES: Record<string, string[]> = {
  google_calendar: [
    'https://www.googleapis.com/auth/calendar.readonly',
    'https://www.googleapis.com/auth/calendar.events',
  ],
  google_drive: [
    'https://www.googleapis.com/auth/drive.readonly',
    'https://www.googleapis.com/auth/drive.metadata.readonly',
  ],
  google_business: [
    'https://www.googleapis.com/auth/business.manage',
  ],
};

export function isGoogleServiceIntegration(id: string): boolean {
  return Object.prototype.hasOwnProperty.call(GOOGLE_SERVICE_SCOPES, id);
}

/**
 * Build a Google OAuth2 redirect URL. Friction tuning lives here.
 *
 * Defaults match the original signin behaviour: `prompt=consent` so
 * Google guarantees a refresh_token, no login_hint so the picker shows.
 *
 * Callers reduce friction by passing options:
 *   - `loginHint`: pre-fills Google's account picker with that email.
 *     If the user has that account signed in, Google auto-selects it
 *     and skips the picker entirely. Use for reconnect /
 *     add-google-service where we know exactly which account.
 *   - `prompt`:
 *       'consent'        — force the consent screen (signin only —
 *                          guarantees a refresh_token even if the user
 *                          has authorized us before).
 *       'select_account' — force the picker but skip consent if scopes
 *                          unchanged. Use for add-inbox where the user
 *                          explicitly wants to choose a different account.
 *       undefined        — Google's default. Skips consent if scopes
 *                          already granted; auto-uses single signed-in
 *                          account if there's only one. The friction-
 *                          minimising mode for repeat operations on a
 *                          known account.
 *
 * Google quirk: when `prompt` is omitted, Google may NOT return a
 * refresh_token if the user has authorized this client before. That's
 * fine for reconnect / add-google-service — we already have the user's
 * stored refresh_token and the callback handler tolerates an absent one.
 */
interface BuildGoogleAuthUrlOpts {
  loginHint?: string;
  prompt?:    'consent' | 'select_account' | undefined;
}

function buildGoogleAuthUrl(
  state?: string,
  extraScopes: string[] = [],
  opts: BuildGoogleAuthUrlOpts = { prompt: 'consent' },
): string {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  if (!clientId) throw new Error('GOOGLE_CLIENT_ID is not set');

  const scopes = Array.from(new Set([...GOOGLE_BASE_SCOPES, ...extraScopes])).join(' ');

  const params = new URLSearchParams({
    client_id:     clientId,
    redirect_uri:  `${REDIRECT_BASE}/auth/google/callback`,
    response_type: 'code',
    scope:         scopes,
    access_type:   'offline',
    include_granted_scopes: 'true',
  });
  if (opts.prompt) params.set('prompt', opts.prompt);
  if (opts.loginHint) params.set('login_hint', opts.loginHint);
  if (state) params.set('state', state);

  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

// Google "Sign in" entry removed. Sede authenticates with Spanish digital
// certificates only — see src/core/cert-login/graph.ts. Gmail / Calendar /
// Drive remain reachable as POST-login *integrations* via the helpers below.

/** Begin an "add another Gmail inbox" flow. Stores intent in session.
 *
 * No login_hint: the user is explicitly trying to add a DIFFERENT
 * account, pre-selecting their primary would be wrong. `select_account`
 * forces Google to show the picker (skipping consent if already granted)
 * — best UX for "I want to choose which account to add". */
export function getGoogleAddInboxAuthUrl(session: OAuthSessionLike): string {
  if (!session.user) throw new Error('Cannot add inbox: no active session');
  const nonce = newNonce();
  session.pendingOAuth = {
    mode:      'add-inbox',
    nonce,
    tenantId:  session.user.tenantId,
    provider:  'google',
    expiresAt: Date.now() + PENDING_OAUTH_TTL_MS,
  };
  return buildGoogleAuthUrl(
    encodeState({ mode: 'add-inbox', nonce }),
    [],
    { prompt: 'select_account' },
  );
}

/** Begin a "reconnect this specific inbox" flow.
 *
 * We know exactly which account this is for, so login_hint auto-selects
 * it and Google skips both the picker and consent (scopes haven't
 * changed). For users with multiple Google accounts in their browser,
 * this is the difference between 2 clicks and 0. Async to look up the
 * account's email address. */
export async function getGoogleReconnectAuthUrl(
  session: OAuthSessionLike,
  accountId: string,
): Promise<string> {
  if (!session.user) throw new Error('Cannot reconnect: no active session');
  const account = await getAccountById(session.user.tenantId, accountId);
  const nonce = newNonce();
  session.pendingOAuth = {
    mode:      'reconnect',
    nonce,
    tenantId:  session.user.tenantId,
    accountId,
    provider:  'google',
    expiresAt: Date.now() + PENDING_OAUTH_TTL_MS,
  };
  return buildGoogleAuthUrl(
    encodeState({ mode: 'reconnect', nonce }),
    [],
    {
      // Reconnect against the same account → auto-select.
      loginHint: account?.address,
      // Drop prompt=consent: scopes are unchanged so Google just refreshes
      // the access_token. Refresh_token absence is harmless — we keep the
      // existing one (callback handler tolerates this).
      prompt: undefined,
    },
  );
}

/**
 * Begin a flow that extends the user's existing Google OAuth token with the
 * scopes needed for a specific Google service (Calendar / Drive / Business
 * Profile). On success, the primary account's token is replaced with the
 * broader-scoped one and the integration is marked connected.
 *
 * login_hint = the user's primary Gmail address, so Google auto-selects
 * the correct account. prompt is omitted: if scopes were already granted
 * (re-connecting after disconnect), Google skips consent entirely; if
 * the new scopes aren't yet granted, Google shows the consent for ONLY
 * the new scopes. Either way, no account picker.
 */
export async function getGoogleServiceAuthUrl(
  session: OAuthSessionLike,
  integrationId: string,
): Promise<string> {
  if (!session.user) throw new Error('Cannot connect Google service: no active session');
  const extra = GOOGLE_SERVICE_SCOPES[integrationId];
  if (!extra) throw new Error(`Unknown Google service integration: ${integrationId}`);

  // Find the tenant's primary Gmail account so we can pre-fill
  // login_hint. EmailAccount.provider is 'gmail' for Google-backed
  // inboxes (the legacy field name); Microsoft inboxes are 'outlook'.
  // If there isn't one (rare — user signed in via Microsoft only),
  // fall back to the picker by omitting the hint.
  const accounts = await listAccountsByTenant(session.user.tenantId);
  const primary = accounts.find(a => a.provider === 'gmail' && a.isConnected) ?? accounts.find(a => a.provider === 'gmail');

  const nonce = newNonce();
  session.pendingOAuth = {
    mode:      'add-google-service',
    nonce,
    tenantId:  session.user.tenantId,
    integrationId,
    provider:  'google',
    expiresAt: Date.now() + PENDING_OAUTH_TTL_MS,
  };
  return buildGoogleAuthUrl(
    encodeState({ mode: 'add-google-service', nonce }),
    extra,
    {
      loginHint: primary?.address,
      prompt:    undefined,
    },
  );
}

export type GoogleCallbackResult =
  // signin is preserved in the union for backward-compat with existing
  // route handlers that switch on .mode — handleGoogleCallback now throws
  // on this mode rather than returning it.
  | { mode: 'signin';             session: PersonSession }
  | { mode: 'add-inbox';          accountId: string; address: string }
  | { mode: 'reconnect';          accountId: string; address: string }
  | { mode: 'add-google-service'; integrationId: string; address: string };

export async function handleGoogleCallback(
  code: string,
  rawState: string | undefined,
  session: OAuthSessionLike,
): Promise<GoogleCallbackResult> {
  const state = decodeState(rawState);
  const pending = session.pendingOAuth;

  // Sede no longer accepts Google as a sign-in provider. Reject anything
  // that arrives without a valid pendingOAuth (which is set only by the
  // post-login add-inbox / reconnect / add-google-service helpers above).
  if (
    !state || state.mode === 'signin' ||
    !pending || pending.provider !== 'google' || pending.mode === 'signin'
  ) {
    session.pendingOAuth = undefined;
    throw new Error('Google sign-in is disabled. Sign in with your digital certificate.');
  }

  const tokens = await exchangeGoogleCode(code);
  const user = await fetchGoogleUserInfo(tokens.access_token);

  // Validate state / pendingOAuth
  if (pending.expiresAt < Date.now()) {
    session.pendingOAuth = undefined;
    throw new Error('OAuth state expired');
  }
  if (state.nonce !== pending.nonce) {
    session.pendingOAuth = undefined;
    throw new Error('OAuth state nonce mismatch');
  }
  if (!session.user || session.user.tenantId !== pending.tenantId) {
    session.pendingOAuth = undefined;
    throw new Error('OAuth state tenant mismatch');
  }

  // Consume the pending record regardless of outcome
  session.pendingOAuth = undefined;

  if (pending!.mode === 'add-inbox') {
    const accountId = await attachGmailAccount(pending!.tenantId!, user.email, tokens, { exclusive: true });
    return { mode: 'add-inbox', accountId, address: user.email.toLowerCase() };
  }

  // Reconnect: the Google-returned email must match the stored account address.
  if (pending!.mode === 'reconnect') {
    const existing = await getAccountById(pending!.tenantId!, pending!.accountId!);
    if (!existing) throw new Error('Account not found for reconnect');
    if (existing.address !== user.email.toLowerCase()) {
      throw new Error(
        `Reconnect address mismatch: expected ${existing.address}, got ${user.email.toLowerCase()}`,
      );
    }
    await attachGmailAccount(pending!.tenantId!, user.email, tokens, { exclusive: false });
    return { mode: 'reconnect', accountId: pending!.accountId!, address: existing.address };
  }

  // Add Google service: extend existing Gmail token's scopes, mark integration connected.
  if (pending!.mode === 'add-google-service') {
    if (!pending!.integrationId) throw new Error('Missing integrationId for add-google-service');
    // Upsert tokens on the primary Gmail account for this Google identity
    await attachGmailAccount(pending!.tenantId!, user.email, tokens, { exclusive: false });
    // Mark the target integration connected on the tenant
    await connectIntegration(pending!.tenantId!, pending!.integrationId, { primaryAddress: user.email.toLowerCase() });
    await addConnectedIntegration(pending!.tenantId!, pending!.integrationId);
    syncIntegrationBackground(pending!.tenantId!, pending!.integrationId);
    return { mode: 'add-google-service', integrationId: pending!.integrationId, address: user.email.toLowerCase() };
  }

  throw new Error(`Unhandled OAuth mode: ${pending!.mode}`);
}

async function exchangeGoogleCode(code: string) {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  if (!clientId || !clientSecret) throw new Error('Google OAuth credentials not configured');

  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method:  'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body:    new URLSearchParams({
      code,
      client_id:     clientId,
      client_secret: clientSecret,
      redirect_uri:  `${REDIRECT_BASE}/auth/google/callback`,
      grant_type:    'authorization_code',
    }).toString(),
  });

  if (!tokenRes.ok) {
    const body = await tokenRes.text();
    throw new Error(`Google token exchange failed: ${body}`);
  }

  return (await tokenRes.json()) as {
    access_token:  string;
    refresh_token?: string;
    expires_in:    number;
    id_token?:     string;
  };
}

async function fetchGoogleUserInfo(accessToken: string) {
  const userRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!userRes.ok) throw new Error(`Google userinfo fetch failed: ${userRes.status}`);
  return (await userRes.json()) as {
    sub:      string;
    name:     string;
    email:    string;
    picture?: string;
  };
}

/**
 * Shared helper: upsert EmailAccount + OAuthToken for a Gmail inbox,
 * register the address in the system registry, and trigger a sync.
 *
 * @param exclusive  When true, reject if the address is already attached to a
 *                   different tenant (add-inbox flow). When false, proceed even
 *                   if the registry conflicts (sign-in flow — primary identity
 *                   wins by default).
 */
async function attachGmailAccount(
  tenantId: string,
  email: string,
  tokens: { access_token: string; refresh_token?: string; expires_in: number },
  opts: { exclusive: boolean },
): Promise<string> {
  const address = email.toLowerCase();

  if (opts.exclusive) {
    const owner = await findAddressOwner(address);
    if (owner && owner.tenantId !== tenantId) {
      throw new AddressConflictError(address);
    }
  }

  const accountsCol = await emailAccountsCol(tenantId);
  const existing = await accountsCol.findOne({ address });
  const accountId = existing?.accountId ?? uuidv4();

  await accountsCol.updateOne(
    { address },
    {
      $set: {
        tenantId,
        accountId,
        address,
        provider:     'gmail',
        isConnected:  true,
        connectedAt:  new Date(),
      },
      $setOnInsert: { lastSyncAt: null },
      $unset: { needsReauth: '', reauthReason: '' },
    },
    { upsert: true },
  );

  // Store encrypted OAuth tokens
  const tokensCol = await oauthTokensCol(tenantId);
  const tokenUpdate: Record<string, any> = {
    tenantId,
    accountId,
    provider:    'gmail',
    accessToken: encryptToken(tokens.access_token),
    expiryDate:  Date.now() + tokens.expires_in * 1000,
    updatedAt:   new Date(),
  };
  if (tokens.refresh_token) {
    tokenUpdate.refreshToken = encryptToken(tokens.refresh_token);
  }
  const setOnInsert = tokens.refresh_token ? {} : { refreshToken: '' };
  await tokensCol.updateOne(
    { accountId },
    { $set: tokenUpdate, $setOnInsert: setOnInsert },
    { upsert: true },
  );

  // System-level registry: try to claim the address for this tenant.
  // In non-exclusive (sign-in) mode, swallow registry conflicts — another
  // tenant may have registered it previously; we don't overwrite.
  try {
    await registerAddress(address, tenantId, accountId, 'gmail');
  } catch (err: any) {
    if (opts.exclusive) throw err;
    console.warn(`[auth] Registry conflict for ${address} (non-exclusive, ignoring): ${err.message}`);
  }

  await connectIntegration(tenantId, 'gmail', {});
  await addConnectedIntegration(tenantId, 'gmail');
  await clearAccountNeedsReauth(tenantId, accountId);

  syncIntegrationBackground(tenantId, 'gmail', accountId);

  console.log(`[auth] Gmail inbox attached: tenant=${tenantId} address=${address}`);
  return accountId;
}

// Microsoft user-login (getMicrosoftAuthUrl + handleMicrosoftCallback +
// attachOutlookAccount + MS_SCOPES) was removed when Sede switched to
// cert-only auth. Outlook is no longer reachable as an integration through
// this codebase; the agent code under src/agents/outlook remains in place
// for when a post-cert-login Outlook-add flow is built.

// ---------------------------------------------------------------------------
// OAuth state encoding — compact: "<mode>:<nonce>"
// ---------------------------------------------------------------------------

function encodeState(s: { mode: OAuthMode; nonce: string }): string {
  return `${s.mode}:${s.nonce}`;
}

function decodeState(raw: string | undefined): { mode: OAuthMode; nonce: string } | null {
  if (!raw) return null;
  const [mode, nonce] = raw.split(':', 2);
  if (
    mode !== 'signin' &&
    mode !== 'add-inbox' &&
    mode !== 'reconnect' &&
    mode !== 'add-google-service'
  ) return null;
  if (!nonce) return null;
  return { mode: mode as OAuthMode, nonce };
}
