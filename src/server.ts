import 'dotenv/config';
import express from 'express';
import session from 'express-session';
import MongoStore from 'connect-mongo';
import path from 'path';
import http from 'node:http';
import { fileURLToPath } from 'url';
import { setBrowserCloudProvider } from './core/browser-cloud/index.js';
import { browserlessProvider } from './core/browser-cloud/browserless.js';
import { localCdpProvider } from './core/browser-cloud/local-cdp.js';
import {
  attachRemoteBrowserRoutes,
  attachRemoteBrowserWs,
} from './server/remote-browser.js';
import { attachDocumentChatRoutes } from './server/document-chat.js';
import { attachCalendarViewRoutes } from './server/calendar-view.js';
import { attachWhatsAppConnectRoutes } from './server/whatsapp-connect.js';
import {
  loadConversation,
  appendTurnPair,
  clearConversation,
  retrieveRelevantHistory,
  formatRagBlock,
  RAW_WINDOW,
} from './core/conversations/store.js';
import {
  getIngestionState,
  describeIngestionForAgentPrompt,
} from './core/integrations/ingestion-status.js';

/**
 * Map a per-integration agent's agentId → the integration whose
 * ingestion status its answers depend on. Multi-source agents (Insights,
 * Calendar, master) return null because their data spans many graphs
 * — those agents don't get an ingestion-status block in their prompt.
 */
function agentToIntegrationId(agentId: string): string | null {
  switch (agentId) {
    case 'holded':         return 'holded';
    case 'turbotax':       return 'turbotax';
    case 'google_drive':   return 'google_drive';
    case 'email':          return 'gmail';     // most users' primary inbox
    default:               return null;
  }
}
import { registerExtractor } from './core/agentic-login/index.js';
import { holdedExtractor } from './core/agentic-login/holded.js';
import { toastExtractor }  from './core/agentic-login/toast.js';
import { turbotaxExtractor } from './core/agentic-login/turbotax.js';

import { ensureIndexes, getSystemMongoUri } from './core/db/mongo.js';
import {
  handleGoogleCallback,
  getGoogleAddInboxAuthUrl,
  getGoogleReconnectAuthUrl,
  getGoogleServiceAuthUrl,
  isGoogleServiceIntegration,
  AddressConflictError,
} from './core/auth.js';
import { attachCertLoginRoutes } from './server/cert-login.js';
import { dropSessionCert } from './core/cert-login/session-cert-store.js';
import { getCredentialSchema, getGenericApiKeySchema, getCredentialFields } from './integrations/credential-schemas.js';
import { saveCredentials, loadCredentials, deleteCredentials } from './core/integration-credentials.js';
import { INTEGRATION_CATALOG } from './integrations/registry.js';
import {
  listAccountsByTenant,
  getAccountById,
  disconnectAccount,
  emailCountsByAccount,
} from './core/email-accounts.js';
import { requireAuth, requireAuthApi } from './core/middleware.js';
import { getTenant, setOnboardingStatus, updateOrgProfile, ensureAllTenantsInitialized } from './core/tenant.js';
import { tenantIdFromSession } from './core/types/branded.js';
import * as stripeAgent  from './agents/stripe/graph.js';
import * as holdedAgent  from './agents/holded/graph.js';
import { runHoldedIngestion } from './agents/holded/ingestion-graph.js';
import * as glopAgent    from './agents/glop/graph.js';
import * as gmailAgent   from './agents/gmail/graph.js';
import * as outlookAgent from './agents/outlook/graph.js';
import * as toastAgent   from './agents/toast/graph.js';
import * as gcalAgent    from './agents/google-calendar/graph.js';
import * as gdriveAgent  from './agents/google-drive/graph.js';
import * as turbotaxAgent from './agents/turbotax/graph.js';
import {
  enqueueJob,
  scheduleRecurring,
  drainQueueForTenant,
  QUEUE_REFRESH,
} from './core/queue/index.js';
import { registerTenantWorkers, bootstrapAllTenantWorkers } from './core/agents/workers.js';
import { reregisterMcpServersForAllTenants } from './core/agents/reregister.js';
import { personsCol } from './core/db/mongo.js';
import {
  exchangeCode as exchangeOAuthCode,
  persistOAuthToken,
  type PendingOAuthSession as PendingMcpOAuthSession,
} from './core/agents/oauth-bridge.js';
import {
  resolveTenantForChannel,
  bindTenantChannel,
  unbindTenantChannel,
  listTenantChannels,
  type ContraInboundMessage,
  type ChannelKind,
} from './core/channels/openclaw-bridge.js';
import {
  getMarketplaceView,
  // markConnected re-exported but no direct use in server.ts (replaced by connectIntegration)
  connectIntegration,
  markDisconnected,
} from './integrations/registry.js';
import { getOnboardingState, saveOrgSetup, markComplete } from './onboarding/store.js';
import { getAgentList, getAgentConfig } from './agents/registry.js';
import { runAgentStream } from './agents/loop.js';
import { runAgentStreamOpenAI } from './agents/openai-compatible-loop.js';

/**
 * Pick the agent runtime based on agentConfig.model. Anything that looks
 * like a Claude model goes to the Anthropic loop; 'qwen' / 'local:*' /
 * anything that starts with 'gpt' or 'llama' (future) routes through the
 * OpenAI-compatible loop pointed at SEDE_VLLM_URL. This is the central
 * dispatch so we don't have to touch every call site.
 */
function dispatchAgentStream(model: string | undefined) {
  const m = (model ?? '').toLowerCase();
  if (m.startsWith('claude-') || m === '' || m === 'anthropic') return runAgentStream;
  return runAgentStreamOpenAI;
}
import { getToolsForIntegrations } from './agents/tools.js';
import { discoverTenantMcpTools } from './agents/mcp-tools.js';
import { provisionAgents } from './agents/provisioner.js';
import { syncIntegrationBackground } from './integrations/sync.js';

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const BUILD_HASH = Date.now().toString(36);
const PORT = process.env.PORT || 3200;

// ---------------------------------------------------------------------------
// App setup
// ---------------------------------------------------------------------------

const app = express();

// In every deployment this process sits behind a reverse proxy on loopback
// (cloudflared for sede.realtimedata.ai), which terminates TLS and forwards
// plain HTTP with `X-Forwarded-Proto: https`. Without this, `req.secure` is
// false, and express-session SILENTLY REFUSES to emit Set-Cookie whenever
// `cookie.secure` is true — the session is still written to Mongo, the browser
// just never receives it, so every post-login request is anonymous and bounces
// back to the sign-in page. That is the cert-login redirect loop.
//
// ⚠️ 'loopback' alone is NOT enough here, and looks like it should be. This
// process runs in a container, and Docker's userland proxy rewrites the source
// address when publishing a port on a loopback host address — measured on this
// box, the container sees the peer as 172.30.0.1 (the sede_default bridge
// gateway), never 127.0.0.1. So 'loopback' silently declines to trust the
// forwarded headers and the bug survives.
//
// 'uniquelocal' adds the RFC1918 ranges, which covers whatever subnet Docker
// assigns the compose network — including after a `docker network` recreate
// renumbers it. Deliberately NOT `true`: a public-internet peer still gets no
// say over X-Forwarded-*. Combined with publishing on 127.0.0.1:3201 (see
// docker-compose.yml), the only party that can reach the origin at all is
// cloudflared on this host.
app.set('trust proxy', ['loopback', 'uniquelocal']);

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

const sessionStore = MongoStore.create({
  mongoUrl: getSystemMongoUri(),
  collectionName: 'sessions',
  ttl: 60 * 60 * 24 * 7, // 7 days
  mongoOptions: {},
});

sessionStore.on('error', (err: Error) => {
  console.error('[session-store] Non-fatal error:', err.message);
});

app.use(
  session({
    secret: process.env.SESSION_SECRET || 'dev-secret-change-me',
    resave: false,
    saveUninitialized: false,
    store: sessionStore,
    cookie: {
      httpOnly: true,
      sameSite: 'lax',          // explicit; also the browser default when absent
      // 'auto' is deliberate and is the difference between "works" and "loops
      // back to the login page forever".
      //
      // A hard `true` means express-session SILENTLY WITHHOLDS Set-Cookie on any
      // request it does not consider secure. Over the Cloudflare edge that is
      // fine. But reach the same app over plain HTTP — http://localhost:3201, a
      // tailnet hostname, a LAN IP, a port-forward — and no cookie is ever
      // issued, every subsequent request is anonymous, and the user bounces
      // straight back to sign-in with nothing in the log to explain it.
      //
      // 'auto' keeps Secure wherever the connection really is HTTPS (which,
      // with `trust proxy` set above, includes everything arriving via
      // cloudflared) and degrades to a plain cookie only on genuinely local
      // plaintext access. COOKIE_SECURE still forces the old behaviour if a
      // deployment ever needs it.
      secure: process.env.COOKIE_SECURE !== undefined
        ? process.env.COOKIE_SECURE === 'true'
        : 'auto',
      maxAge: 1000 * 60 * 60 * 24 * 7, // 7 days
    },
  }),
);

// ---------------------------------------------------------------------------
// Page routes (before static — need auth guards)
// ---------------------------------------------------------------------------

app.get('/', (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

app.get('/dashboard.html', requireAuth, (_req, res) => {
  // Serve dashboard with cache-busting headers
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.sendFile(path.join(PUBLIC_DIR, 'dashboard.html'));
});

// ---------------------------------------------------------------------------
// Static files
// ---------------------------------------------------------------------------

app.use(
  express.static(PUBLIC_DIR, {
    setHeaders(res, filePath) {
      // Hot-iterating files: never cache, so users always get the latest
      // build without needing to hard-refresh. Includes the agentic-login
      // popup so JS changes to status/overlay handling apply immediately.
      // login.js and index.html are in this list because a cached sign-in page
      // is indistinguishable from a broken sign-in page, and Cloudflare caches
      // .js by default.
      if (filePath.endsWith('app.js')
       || filePath.endsWith('login.js')
       || filePath.endsWith('index.html')
       || filePath.endsWith('style.css')
       || filePath.endsWith('remote-browser.html')) {
        res.setHeader('Cache-Control', 'no-store');
      }
    },
  }),
);

// ---------------------------------------------------------------------------
// Auth routes
// ---------------------------------------------------------------------------
//
// Sede sign-in is cert-only: see `attachCertLoginRoutes(app)` below for
// POST /auth/cert. The Google/Microsoft user-login flows have been removed.
//
// Google routes that REMAIN here cover post-cert-login integration OAuth
// (add Gmail inbox, reconnect Gmail, add Calendar/Drive scopes). They
// require an existing cert session — guarded by handleGoogleCallback's
// state/pendingOAuth validation, which throws on signin mode.

app.get('/auth/google/callback', async (req, res) => {
  const { code, state, error } = req.query as Record<string, string>;

  if (error || !code) {
    console.warn('[auth/google/callback] OAuth error:', error);
    return res.redirect('/?error=oauth_denied');
  }

  try {
    const result = await handleGoogleCallback(code, state, req.session);

    // signin is gone — handleGoogleCallback now throws on this branch. The
    // case is left here as a defensive bail-out in case future refactors
    // accidentally re-enable it.
    if (result.mode === 'signin') {
      return res.redirect('/?error=signin_disabled');
    }

    // add-google-service: OAuth scope upgrade just succeeded for
    // google_calendar / google_drive / etc. The token now has the new
    // scopes, but the MCP server still isn't registered with mcporter
    // — only the agent's invokeConnect path does that. Without this,
    // every tool call returns "Calendar MCP not registered" even
    // though the OAuth flow looked successful. Travis 2026-05-12:
    // "says its connected, but keeps prompting to login".
    if (result.mode === 'add-google-service') {
      const branded = tenantIdFromSession(req);
      try {
        if (result.integrationId === 'google_calendar') {
          const r = await gcalAgent.invokeConnect(branded);
          if (r.status === 'connected') {
            registerTenantWorkers(branded);
            await scheduleRecurring(
              branded, QUEUE_REFRESH,
              { tenantId: branded, agentId: gcalAgent.GCAL_AGENT_ID, workflow: 'refresh', integrationId: 'google_calendar' },
              { every: 15 * 60 * 1000 },
              `tenant:${branded}:google_calendar:refresh`,
            );
            await enqueueJob(branded, QUEUE_REFRESH, {
              tenantId: branded, agentId: gcalAgent.GCAL_AGENT_ID, workflow: 'refresh', integrationId: 'google_calendar',
            });
          }
        } else if (result.integrationId === 'google_drive') {
          const r = await gdriveAgent.invokeConnect(branded);
          if (r.status === 'connected') {
            registerTenantWorkers(branded);
            await scheduleRecurring(
              branded, QUEUE_REFRESH,
              { tenantId: branded, agentId: gdriveAgent.GDRIVE_AGENT_ID, workflow: 'refresh', integrationId: 'google_drive' },
              { every: 15 * 60 * 1000 },
              `tenant:${branded}:google_drive:refresh`,
            );
            await enqueueJob(branded, QUEUE_REFRESH, {
              tenantId: branded, agentId: gdriveAgent.GDRIVE_AGENT_ID, workflow: 'refresh', integrationId: 'google_drive',
            });
          }
        }
      } catch (err: any) {
        console.error(`[auth/google/callback] add-google-service invokeConnect failed for ${result.integrationId}: ${err?.message ?? err}`);
        // Continue to the dashboard anyway — the integration row is
        // marked connected, the user will see what went wrong on the
        // next chat attempt.
      }
    }

    // add-inbox / reconnect / add-google-service — user is already signed in.
    const addr = encodeURIComponent(result.address);
    return res.redirect(`/dashboard.html?accounts=${result.mode}&address=${addr}`);
  } catch (err: any) {
    console.error('[auth/google/callback]', err.message);
    if (err instanceof AddressConflictError) {
      const addr = encodeURIComponent(err.address);
      return res.redirect(`/dashboard.html?accounts=conflict&address=${addr}`);
    }
    res.redirect('/?error=oauth_failed');
  }
});

// Microsoft user-login removed — Sede authenticates with Spanish digital
// certificates only. The Outlook integration (src/agents/outlook) is no
// longer reachable via OAuth; reintroduce a /auth/outlook/connect flow if
// Outlook becomes a target market.

// Logout
app.get('/auth/logout', (req, res) => {
  // The PKCS#12 is session-only (see core/cert-login/session-cert-store.ts) —
  // drop it here too, not just on the /auth/cert/logout route.
  const tenantId = (req.session as any)?.user?.tenantId;
  if (tenantId) dropSessionCert(tenantId);
  req.session.destroy((err) => {
    if (err) console.error('[auth/logout] Session destroy error:', err.message);
    res.redirect('/');
  });
});

// ---------------------------------------------------------------------------
// Onboarding API
// ---------------------------------------------------------------------------

app.post('/api/onboarding/org', requireAuthApi, async (req, res) => {
  const { tenantId } = req.session.user!;
  const { orgName, industry } = req.body as { orgName?: string; industry?: string };

  if (!orgName || !industry) {
    return res.status(400).json({ error: 'orgName and industry are required' });
  }

  try {
    await saveOrgSetup(tenantId, orgName, industry);
    await updateOrgProfile(tenantId, orgName, industry);
    await setOnboardingStatus(tenantId, 'integrating');
    res.json({ ok: true });
  } catch (err: any) {
    console.error('[api/onboarding/org]', err.message);
    res.status(500).json({ error: 'Failed to save org setup' });
  }
});

app.get('/api/onboarding/integrations', requireAuthApi, async (req, res) => {
  const { tenantId } = req.session.user!;
  try {
    const view = await getMarketplaceView(tenantId);
    res.json(view);
  } catch (err: any) {
    console.error('[api/onboarding/integrations]', err.message);
    res.status(500).json({ error: 'Failed to fetch integrations' });
  }
});

app.get('/api/onboarding/status', requireAuthApi, async (req, res) => {
  const { tenantId } = req.session.user!;
  try {
    const state = await getOnboardingState(tenantId);
    res.json(state ?? { tenantId, currentStep: 'org_setup', orgName: '', industry: '', connectedCount: 0, completedAt: null });
  } catch (err: any) {
    console.error('[api/onboarding/status]', err.message);
    res.status(500).json({ error: 'Failed to fetch onboarding status' });
  }
});

app.post('/api/onboarding/complete', requireAuthApi, async (req, res) => {
  const { tenantId } = req.session.user!;
  try {
    await markComplete(tenantId);
    await setOnboardingStatus(tenantId, 'active');
    const tenant = await getTenant(tenantId);
    if (tenant) await provisionAgents(tenant);
    res.json({ ok: true });
  } catch (err: any) {
    console.error('[api/onboarding/complete]', err.message);
    res.status(500).json({ error: 'Failed to complete onboarding' });
  }
});

// ---------------------------------------------------------------------------
// Integration API
// ---------------------------------------------------------------------------

app.get('/api/integrations', requireAuthApi, async (req, res) => {
  const { tenantId } = req.session.user!;
  try {
    const view = await getMarketplaceView(tenantId);
    res.json(view);
  } catch (err: any) {
    console.error('[api/integrations]', err.message);
    res.status(500).json({ error: 'Failed to fetch integrations' });
  }
});

app.get('/api/integrations/:id/auth', requireAuthApi, async (req, res) => {
  const { id } = req.params;

  try {
    const meta = INTEGRATION_CATALOG.find(i => i.id === id);
    if (!meta) return res.status(404).json({ error: `Unknown integration: ${id}` });

    // Google service integrations (google_calendar, google_drive) are
    // declared as authType:'agent' because the runtime connection is
    // handled by an in-process agent + MCP server. But the SCOPE-UPGRADE
    // path STILL needs OAuth — it's how the user grants Calendar /
    // Drive permission on top of an existing Gmail-only token. So we
    // route them through getGoogleServiceAuthUrl regardless of the
    // catalog's authType. Travis 2026-05-12: Reconnect button on the
    // calendar grid was 400-ing here because of the strict oauth2
    // guard.
    let authUrl: string;
    if (id === 'gmail') {
      // Post-cert-login Gmail-connect: use the add-inbox flow rather than
      // the signin URL (signin no longer exists in Sede).
      authUrl = getGoogleAddInboxAuthUrl(req.session);
    } else if (id === 'outlook') {
      // Outlook is no longer reachable via OAuth — the user-login that
      // bootstrapped Outlook accounts was removed. A standalone
      // add-outlook-inbox flow has not been wired up.
      return res.status(501).json({ error: 'Outlook connect is not yet available in cert-only Sede' });
    } else if (isGoogleServiceIntegration(id)) {
      authUrl = await getGoogleServiceAuthUrl(req.session, id);
    } else if (meta.authType !== 'oauth2') {
      return res.status(400).json({ error: `Integration ${id} does not use OAuth` });
    } else {
      return res.status(501).json({ error: `OAuth flow not yet implemented for: ${id}` });
    }

    res.json({ authUrl });
  } catch (err: any) {
    console.error(`[api/integrations/${id}/auth]`, err.message);
    res.status(500).json({ error: err.message || 'Failed to get auth URL' });
  }
});

/**
 * Return the credential field spec for an integration so the UI can render
 * the correct form. Field list only — never validator, never existing values.
 */
app.get('/api/integrations/:id/schema', requireAuthApi, (req, res) => {
  const { id } = req.params;
  const meta = INTEGRATION_CATALOG.find(i => i.id === id);
  if (!meta) return res.status(404).json({ error: `Unknown integration: ${id}` });
  if (meta.authType !== 'apikey' && meta.authType !== 'credentials') {
    return res.status(400).json({ error: 'Schema only available for apikey/credentials integrations' });
  }
  res.json({
    integrationId: id,
    fields: getCredentialFields(id),
  });
});

/**
 * Return guidance content for `partner` / coming-soon integrations whose
 * connection is out-of-band. The UI shows this in place of a form.
 */
app.get('/api/integrations/:id/guidance', requireAuthApi, (req, res) => {
  const { id } = req.params;
  const meta = INTEGRATION_CATALOG.find(i => i.id === id);
  if (!meta) return res.status(404).json({ error: `Unknown integration: ${id}` });
  res.json({
    integrationId: id,
    name:          meta.name,
    onboardingComplexity: meta.onboardingComplexity ?? 'instant',
    guidance:      meta.guidance ?? 'This integration is coming soon.',
    docsUrl:       meta.docsUrl ?? null,
  });
});

/**
 * Holded digital-cert attach endpoint — inline second step of the Holded
 * wizard. POST `{ pfxBase64, passphrase }` to attach; POST `{ skip: true }`
 * (or hit the URL with `?skip=1`) to close out without uploading.
 *
 * The cert unlocks Spanish AEAT / Verifactu / DEHU operations down the line.
 * Today it's used by the cert_status mcp-holded tool. The endpoint is also
 * usable post-connect (re-attach / rotate cert) — same wizard contract.
 *
 * Payload-size note: the json parser here uses a 1mb limit (PKCS#12 bundles
 * are typically 3-13KB; bumped headroom is for the base64 + passphrase form).
 */
app.post(
  '/api/integrations/holded/cert',
  requireAuthApi,
  express.json({ limit: '1mb' }),
  async (req, res) => {
    const tenantId = tenantIdFromSession(req);
    const skip = req.query.skip === '1' || (req.body as any)?.skip === true;

    if (skip) {
      return res.json({ status: 'skipped' });
    }

    const body = (req.body ?? {}) as Record<string, unknown>;
    const pfxBase64  = typeof body.pfxBase64  === 'string' ? body.pfxBase64.trim()  : '';
    const passphrase = typeof body.passphrase === 'string' ? body.passphrase        : '';
    if (!pfxBase64 || !passphrase) {
      return res.status(400).json({ status: 'error', message: 'pfxBase64 and passphrase are required (or POST { skip: true } to skip).' });
    }

    // Need the apiKey to re-render mcporter.json with both api-key + cert env.
    const creds = await loadCredentials(tenantId, 'holded');
    if (!creds?.apiKey) {
      return res.status(409).json({ status: 'error', message: 'Holded must be connected (with API key) before attaching a cert.' });
    }

    try {
      const r = await holdedAgent.invokeAttachCert(tenantId, creds.apiKey, pfxBase64, passphrase);
      if (r.status === 'error') return res.status(400).json(r);
      return res.json(r);
    } catch (err: any) {
      console.error('[api/integrations/holded/cert]', err.message);
      return res.status(500).json({ status: 'error', message: err.message || 'Cert attach failed' });
    }
  },
);

/**
 * Holded digital-cert clear endpoint — removes the stored cert without
 * disconnecting Holded. The mcporter.json is re-rendered with API-key-only
 * env so the next mcp-holded spawn no longer carries cert env vars.
 */
app.delete('/api/integrations/holded/cert', requireAuthApi, async (req, res) => {
  const tenantId = tenantIdFromSession(req);
  const creds = await loadCredentials(tenantId, 'holded');
  if (!creds?.apiKey) {
    return res.status(409).json({ status: 'error', message: 'Holded is not connected.' });
  }
  try {
    const r = await holdedAgent.invokeClearCert(tenantId, creds.apiKey);
    return res.json(r);
  } catch (err: any) {
    console.error('[api/integrations/holded/cert DELETE]', err.message);
    return res.status(500).json({ status: 'error', message: err.message || 'Cert clear failed' });
  }
});

/**
 * Unified connect endpoint for agent-backed integrations (rev-4).
 *
 * Routes the request to the integration agent's `invokeConnect` graph.
 * The graph:
 *   - registers the MCP server in /var/contra/tenants/<id>/mcporter.json
 *   - probes the tools list (auto-authorizing where possible)
 *   - returns either { status:'connected', tools:[...] } or { status:'oauth-required', authUrl }
 * On success, schedules the recurring refresh job and registers tenant workers.
 */

// Remote-browser flow (Phase 3f): user clicks Connect on Holded → server
// spins up a real Chromium via Browserless, the popup window streams it to
// the user via WebSocket, the user signs in to Holded normally, and the
// agent script extracts the API key on success. Routes/WS bridge live in
// server/remote-browser.ts; the boot wires the WebSocketServer at the end
// of this file.
// Cert-login: POST /auth/cert (multipart upload + SSE progress stream),
// GET /auth/cert/status, POST /auth/cert/logout. The graph (parse → verify
// → identity → validity → OCSP → sede-ping → KMS-seal → session) lives in
// src/core/cert-login/graph.ts.
attachCertLoginRoutes(app);

attachRemoteBrowserRoutes(app);

// Document Chat (Drive): three-pane file viewer + chat-with-open-files.
// See server/document-chat.ts for the routes (files list/search, raw bytes,
// extracted text, and the chat SSE endpoint with prompt-cached file context).
attachDocumentChatRoutes(app);

// Calendar View: three-pane week grid + chat. The chat endpoint inlines
// every visible event AND auto-pulls recent emails from each event's
// attendees (Gmail MCP) so the agent can answer prep questions without
// the user manually picking emails. See server/calendar-view.ts.
attachCalendarViewRoutes(app);
attachWhatsAppConnectRoutes(app);

app.post('/api/integrations/:id/connect', requireAuthApi, async (req, res) => {
  const { id } = req.params;
  const tenantId = tenantIdFromSession(req);

  // ---- Outlook (leverages existing tenant Microsoft OAuth) ---------------
  if (id === 'outlook') {
    try {
      const result = await outlookAgent.invokeConnect(tenantId);
      if (result.status === 'connected') {
        registerTenantWorkers(tenantId);
        await scheduleRecurring(
          tenantId,
          QUEUE_REFRESH,
          { tenantId, agentId: outlookAgent.OUTLOOK_AGENT_ID, workflow: 'refresh', integrationId: 'outlook' },
          { every: 15 * 60 * 1000 },
          `tenant:${tenantId}:outlook:refresh`,
        );
        await enqueueJob(tenantId, QUEUE_REFRESH, {
          tenantId, agentId: outlookAgent.OUTLOOK_AGENT_ID, workflow: 'refresh', integrationId: 'outlook',
        });
        await connectIntegration(tenantId, 'outlook', {});
      }
      return res.json(result);
    } catch (err: any) {
      console.error(`[api/integrations/outlook/connect]`, err.message);
      return res.status(500).json({ error: err.message || 'Connect failed' });
    }
  }

  // ---- Google Drive (leverages existing tenant Google OAuth) --------------
  if (id === 'google_drive') {
    try {
      const result = await gdriveAgent.invokeConnect(tenantId);
      if (result.status === 'connected') {
        registerTenantWorkers(tenantId);
        await scheduleRecurring(
          tenantId,
          QUEUE_REFRESH,
          { tenantId, agentId: gdriveAgent.GDRIVE_AGENT_ID, workflow: 'refresh', integrationId: 'google_drive' },
          { every: 15 * 60 * 1000 },
          `tenant:${tenantId}:google_drive:refresh`,
        );
        await enqueueJob(tenantId, QUEUE_REFRESH, {
          tenantId, agentId: gdriveAgent.GDRIVE_AGENT_ID, workflow: 'refresh', integrationId: 'google_drive',
        });
        await connectIntegration(tenantId, 'google_drive', {});
      }
      return res.json(result);
    } catch (err: any) {
      console.error(`[api/integrations/google_drive/connect]`, err.message);
      return res.status(500).json({ error: err.message || 'Connect failed' });
    }
  }

  // ---- Google Calendar (leverages existing tenant Google OAuth) -----------
  if (id === 'google_calendar') {
    try {
      const result = await gcalAgent.invokeConnect(tenantId);
      if (result.status === 'connected') {
        registerTenantWorkers(tenantId);
        await scheduleRecurring(
          tenantId,
          QUEUE_REFRESH,
          { tenantId, agentId: gcalAgent.GCAL_AGENT_ID, workflow: 'refresh', integrationId: 'google_calendar' },
          { every: 15 * 60 * 1000 },
          `tenant:${tenantId}:google_calendar:refresh`,
        );
        await enqueueJob(tenantId, QUEUE_REFRESH, {
          tenantId, agentId: gcalAgent.GCAL_AGENT_ID, workflow: 'refresh', integrationId: 'google_calendar',
        });
        await connectIntegration(tenantId, 'google_calendar', {});
      }
      return res.json(result);
    } catch (err: any) {
      console.error(`[api/integrations/google_calendar/connect]`, err.message);
      return res.status(500).json({ error: err.message || 'Connect failed' });
    }
  }

  // ---- Gmail (leverages existing tenant Google OAuth) ---------------------
  if (id === 'gmail') {
    try {
      const result = await gmailAgent.invokeConnect(tenantId);
      if (result.status === 'connected') {
        registerTenantWorkers(tenantId);
        await scheduleRecurring(
          tenantId,
          QUEUE_REFRESH,
          { tenantId, agentId: gmailAgent.GMAIL_AGENT_ID, workflow: 'refresh', integrationId: 'gmail' },
          { every: 15 * 60 * 1000 },
          `tenant:${tenantId}:gmail:refresh`,
        );
        await enqueueJob(tenantId, QUEUE_REFRESH, {
          tenantId, agentId: gmailAgent.GMAIL_AGENT_ID, workflow: 'refresh', integrationId: 'gmail',
        });
        await connectIntegration(tenantId, 'gmail', {});
      }
      return res.json(result);
    } catch (err: any) {
      console.error(`[api/integrations/gmail/connect]`, err.message);
      return res.status(500).json({ error: err.message || 'Connect failed' });
    }
  }

  // ---- Holded (apikey path) -----------------------------------------------
  if (id === 'holded') {
    const apiKey = typeof (req.body as any)?.apiKey === 'string'
      ? (req.body as any).apiKey.trim()
      : '';
    if (!apiKey) {
      // First call: surface the apikey-required form. The wizard re-POSTs
      // with apiKey filled.
      return res.json({
        status: 'apikey-required',
        reason: 'Holded uses API-key auth. Get one from Holded → Control Panel → Developers → Create API key with read scopes.',
        fields: [{ key: 'apiKey', label: 'Holded API Key', helpText: 'Read scopes on invoicing endpoints.' }],
      });
    }
    try {
      const result = await holdedAgent.invokeConnect(tenantId, apiKey);
      if (result.status === 'connected') {
        // Persist apiKey now so the inline cert step can re-render the
        // mcporter env block on attach without re-asking for it.
        await saveCredentials(tenantId, 'holded', { apiKey });
        registerTenantWorkers(tenantId);
        await scheduleRecurring(
          tenantId,
          QUEUE_REFRESH,
          { tenantId, agentId: holdedAgent.HOLDED_AGENT_ID, workflow: 'refresh', integrationId: 'holded' },
          { every: 15 * 60 * 1000 },
          `tenant:${tenantId}:holded:refresh`,
        );
        await enqueueJob(tenantId, QUEUE_REFRESH, {
          tenantId, agentId: holdedAgent.HOLDED_AGENT_ID, workflow: 'refresh', integrationId: 'holded',
        });
        await connectIntegration(tenantId, 'holded', {});
        // Initial backfill — pulls the full history (most-recent 25 + all-time
        // 100) via the IngestionGraph and writes both Mongo + FalkorDB. Fire-
        // and-forget — the agentic-login path does the same; the route
        // shouldn't block on what can take minutes for large accounts.
        // Without this the scheduled refresh only sees the last 7 days, so a
        // brand-new connection starts at 0 transactions.
        runHoldedIngestion(tenantId).catch((err) => {
          console.error(`[api/integrations/holded/connect] backfill failed: ${err?.message ?? err}`);
        });
        // Inline second step: prompt for an OPTIONAL Spanish digital cert.
        // The wizard renders certPrompt as a follow-on form. Skipping leaves
        // Holded connected for API-key-only operations.
        return res.json({
          ...result,
          certPrompt: {
            optional:    true,
            postPath:    '/api/integrations/holded/cert',
            heading:     'Optional: digital certificate',
            description: 'Upload your Spanish digital certificate (FNMT-RCM .p12 / .pfx) to unlock Verifactu invoice signing, AEAT modelo filings, and DEHU notifications. Skip if you don\'t have one yet — Holded stays connected either way.',
            fields: [
              { key: 'pfxBase64',  label: 'Certificate file (.p12 / .pfx)', type: 'file',     accept: '.p12,.pfx', required: true, encoding: 'base64' },
              { key: 'passphrase', label: 'Certificate passphrase',         type: 'password',                       required: true },
            ],
            skipPath: '/api/integrations/holded/cert?skip=1',
          },
        });
      }
      return res.json(result);
    } catch (err: any) {
      console.error(`[api/integrations/holded/connect]`, err.message);
      return res.status(500).json({ error: err.message || 'Connect failed' });
    }
  }

  // ---- Glop TPV (apikey path — Client ID + Client Secret) ---------------
  // Glop's API is partner-gated; the user gets credentials from
  // soporte@glop.es and pastes them here. No agentic-login needed —
  // there's no UI surface to scrape, the credentials live in an email.
  if (id === 'glop') {
    const clientId     = typeof (req.body as any)?.clientId     === 'string' ? (req.body as any).clientId.trim()     : '';
    const clientSecret = typeof (req.body as any)?.clientSecret === 'string' ? (req.body as any).clientSecret.trim() : '';
    if (!clientId || !clientSecret) {
      return res.json({
        status: 'apikey-required',
        reason: 'Glop\'s REST API is partner-gated. Email soporte@glop.es with your CIF/NIF + business name to receive a Client ID + Secret Key, then paste them here.',
        fields: [
          { key: 'clientId',     label: 'Glop Client ID',      helpText: 'Issued by Glop partner support.' },
          { key: 'clientSecret', label: 'Glop Client Secret',  helpText: 'Issued together with the Client ID; treat as a password.', sensitive: true },
        ],
      });
    }
    try {
      const result = await glopAgent.invokeConnect(tenantId, clientId, clientSecret);
      if (result.status === 'connected') {
        await saveCredentials(tenantId, 'glop', { clientId, clientSecret });
        registerTenantWorkers(tenantId);
        await scheduleRecurring(
          tenantId,
          QUEUE_REFRESH,
          { tenantId, agentId: glopAgent.GLOP_AGENT_ID, workflow: 'refresh', integrationId: 'glop' },
          { every: 15 * 60 * 1000 },
          `tenant:${tenantId}:glop:refresh`,
        );
        await enqueueJob(tenantId, QUEUE_REFRESH, {
          tenantId, agentId: glopAgent.GLOP_AGENT_ID, workflow: 'refresh', integrationId: 'glop',
        });
        await connectIntegration(tenantId, 'glop', {});
      }
      return res.json(result);
    } catch (err: any) {
      console.error(`[api/integrations/glop/connect]`, err.message);
      return res.status(500).json({ error: err.message || 'Connect failed' });
    }
  }

  // ---- Toast: agentic-login flow (Phase 3g) ------------------------------
  // Old apikey path (asking the user to find clientId / clientSecret /
  // restaurantGuid in Toast Web) retired. Wizard now opens a popup, user
  // signs into Toast normally, agent extracts the credentials. See
  // src/core/agentic-login/toast.ts for the extractor + selectors.
  if (id === 'toast') {
    return res.json({
      status: 'remote-browser-required',
      message: 'Toast is connected via agentic-login. Click Connect again — the popup will open Toast\'s sign-in.',
    });
  }

  if (id !== 'stripe') {
    return res.status(501).json({
      error: `Agent-backed connect not yet implemented for ${id} — use /credentials or /auth for now`,
    });
  }

  try {
    const redirectUri = `${process.env.BASE_URL || `http://localhost:${PORT}`}/api/integrations/stripe/oauth/callback`;
    const { result, pendingOAuth } = await stripeAgent.invokeConnect(tenantId, redirectUri);

    // Persist pendingOAuth in the express-session so the callback handler
    // can finish the dance. Ephemeral — single-use; cleared on completion.
    if (pendingOAuth) {
      (req.session as any).pendingMcpOAuth = pendingOAuth;
    }

    if (result.status === 'connected') {
      // Bring the tenant's queue workers online + schedule recurring refresh
      registerTenantWorkers(tenantId);
      await scheduleRecurring(
        tenantId,
        QUEUE_REFRESH,
        {
          tenantId,
          agentId:       stripeAgent.STRIPE_AGENT_ID,
          workflow:      'refresh',
          integrationId: 'stripe',
        },
        { every: 15 * 60 * 1000 },                                  // every 15 min
        `tenant:${tenantId}:stripe:refresh`,
      );
      // Kick off an immediate one-shot refresh so the user sees data ASAP
      await enqueueJob(tenantId, QUEUE_REFRESH, {
        tenantId,
        agentId:       stripeAgent.STRIPE_AGENT_ID,
        workflow:      'refresh',
        integrationId: 'stripe',
      });
      await connectIntegration(tenantId, 'stripe', {});
    }

    res.json(result);
  } catch (err: any) {
    console.error(`[api/integrations/${id}/connect]`, err.message);
    res.status(500).json({ error: err.message || 'Connect failed' });
  }
});

/**
 * OAuth 2.1 callback bridge for MCP-server-backed integrations.
 * mcp.stripe.com (and other MCP servers) redirect here after the user
 * completes their OAuth flow. We exchange the code for a token, persist
 * it in the tenant's mcporter.json, schedule the refresh, and bounce
 * the user back to the dashboard.
 */
app.get('/api/integrations/:id/oauth/callback', requireAuth, async (req, res) => {
  const { id } = req.params;
  const tenantId = tenantIdFromSession(req);
  const { code, state, error } = req.query as Record<string, string>;
  const pending = (req.session as any).pendingMcpOAuth as PendingMcpOAuthSession | undefined;

  if (error) {
    console.warn(`[oauth/callback ${id}] provider returned error: ${error}`);
    return res.redirect(`/dashboard.html?integrations=oauth_error&id=${id}`);
  }
  if (!code || !state || !pending) {
    return res.redirect(`/dashboard.html?integrations=oauth_state_lost&id=${id}`);
  }
  if (pending.state !== state) {
    return res.redirect(`/dashboard.html?integrations=oauth_state_mismatch&id=${id}`);
  }
  if (pending.tenantId !== tenantId) {
    return res.redirect(`/dashboard.html?integrations=oauth_tenant_mismatch&id=${id}`);
  }
  if (pending.expiresAt < Date.now()) {
    delete (req.session as any).pendingMcpOAuth;
    return res.redirect(`/dashboard.html?integrations=oauth_expired&id=${id}`);
  }

  try {
    const token = await exchangeOAuthCode({
      tokenEndpoint: pending.tokenEndpoint,
      clientId:      pending.clientId,
      clientSecret:  pending.clientSecret,
      code,
      redirectUri:   pending.redirectUri,
      codeVerifier:  pending.codeVerifier,
    });
    await persistOAuthToken({
      tenantId,
      serverName: pending.serverName,
      serverUrl:  pending.serverUrl,
      token,
      clientId:   pending.clientId,
    });

    // Mark connected + start the refresh schedule
    registerTenantWorkers(tenantId);
    await connectIntegration(tenantId, id, {});
    await scheduleRecurring(
      tenantId,
      QUEUE_REFRESH,
      { tenantId, agentId: stripeAgent.STRIPE_AGENT_ID, workflow: 'refresh', integrationId: id },
      { every: 15 * 60 * 1000 },
      `tenant:${tenantId}:${id}:refresh`,
    );
    await enqueueJob(tenantId, QUEUE_REFRESH, {
      tenantId, agentId: stripeAgent.STRIPE_AGENT_ID, workflow: 'refresh', integrationId: id,
    });

    delete (req.session as any).pendingMcpOAuth;
    return res.redirect(`/dashboard.html?integrations=connected&id=${id}`);
  } catch (err: any) {
    console.error(`[oauth/callback ${id}]`, err.message);
    return res.redirect(`/dashboard.html?integrations=oauth_failed&id=${id}`);
  }
});

app.post('/api/integrations/:id/credentials', requireAuthApi, async (req, res) => {
  const { id } = req.params;
  const { tenantId } = req.session.user!;
  const meta = INTEGRATION_CATALOG.find(i => i.id === id);
  if (!meta) return res.status(404).json({ error: `Unknown integration: ${id}` });
  if (meta.authType !== 'apikey' && meta.authType !== 'credentials') {
    return res.status(400).json({ error: 'Integration does not accept credentials' });
  }

  const schema = getCredentialSchema(id) ?? getGenericApiKeySchema();
  const allowedKeys = new Set(schema.fields.map(f => f.key));

  // Whitelist-filter the body to only the fields declared in the schema
  const raw = (req.body ?? {}) as Record<string, unknown>;
  const creds: Record<string, string> = {};
  for (const key of Object.keys(raw)) {
    if (allowedKeys.has(key) && typeof raw[key] === 'string') {
      creds[key] = (raw[key] as string).trim();
    }
  }

  // Live validation — rejects bad keys before we persist anything
  try {
    const result = await schema.validate(creds);
    if (!result.ok) {
      return res.status(400).json({ error: result.error || 'Credential validation failed' });
    }
  } catch (err: any) {
    return res.status(502).json({ error: `Validation call failed: ${err.message || err}` });
  }

  try {
    await saveCredentials(tenantId, id, creds);
    await connectIntegration(tenantId, id, {}); // never store raw creds in config
    syncIntegrationBackground(tenantId, id);
    res.json({ ok: true });
  } catch (err: any) {
    console.error(`[api/integrations/${id}/credentials]`, err.message);
    res.status(500).json({ error: 'Failed to save credentials' });
  }
});

app.delete('/api/integrations/:id', requireAuthApi, async (req, res) => {
  const { id } = req.params;
  const { tenantId } = req.session.user!;

  try {
    // Agent-backed integrations: drain BullMQ refresh + remove MCP server entry.
    const branded = tenantIdFromSession(req);
    if (id === 'stripe') {
      await drainQueueForTenant(branded, QUEUE_REFRESH, (p) => p.integrationId === 'stripe');
      await stripeAgent.invokeDisconnect(branded);
    } else if (id === 'holded') {
      await drainQueueForTenant(branded, QUEUE_REFRESH, (p) => p.integrationId === 'holded');
      await holdedAgent.invokeDisconnect(branded);
    } else if (id === 'gmail') {
      await drainQueueForTenant(branded, QUEUE_REFRESH, (p) => p.integrationId === 'gmail');
      await gmailAgent.invokeDisconnect(branded);
    } else if (id === 'outlook') {
      await drainQueueForTenant(branded, QUEUE_REFRESH, (p) => p.integrationId === 'outlook');
      await outlookAgent.invokeDisconnect(branded);
    } else if (id === 'toast') {
      await drainQueueForTenant(branded, QUEUE_REFRESH, (p) => p.integrationId === 'toast');
      await toastAgent.invokeDisconnect(branded);
    } else if (id === 'google_drive') {
      await drainQueueForTenant(branded, QUEUE_REFRESH, (p) => p.integrationId === 'google_drive');
      await gdriveAgent.invokeDisconnect(branded);
    } else if (id === 'google_calendar') {
      await drainQueueForTenant(branded, QUEUE_REFRESH, (p) => p.integrationId === 'google_calendar');
      await gcalAgent.invokeDisconnect(branded);
    } else if (id === 'turbotax') {
      // No recurring refresh job to drain — TurboTax connect path does
      // not schedule one (see src/core/agentic-login/turbotax.ts). We
      // still pass through drainQueueForTenant defensively in case a
      // future phase adds one and an old enqueued job lingered.
      await drainQueueForTenant(branded, QUEUE_REFRESH, (p) => p.integrationId === 'turbotax');
      await turbotaxAgent.invokeDisconnect(branded);
    }
    // Delete encrypted credentials if any, then drop the integration record
    await deleteCredentials(tenantId, id);
    await markDisconnected(tenantId, id);
    res.json({ ok: true });
  } catch (err: any) {
    console.error(`[api/integrations/${id} DELETE]`, err.message);
    res.status(500).json({ error: 'Failed to disconnect integration' });
  }
});

// ---------------------------------------------------------------------------
// Email accounts API — per-inbox CRUD (many inboxes per tenant)
// ---------------------------------------------------------------------------

app.get('/api/accounts', requireAuthApi, async (req, res) => {
  const { tenantId } = req.session.user!;
  try {
    const [accounts, counts] = await Promise.all([
      listAccountsByTenant(tenantId),
      emailCountsByAccount(tenantId),
    ]);
    res.json(accounts.map(a => ({
      accountId:    a.accountId,
      address:      a.address,
      provider:     a.provider,
      isConnected:  a.isConnected,
      connectedAt:  a.connectedAt,
      lastSyncAt:   a.lastSyncAt,
      messageCount: counts[a.accountId] ?? 0,
      ...(a.needsReauth ? { needsReauth: true, reauthReason: a.reauthReason } : {}),
    })));
  } catch (err: any) {
    console.error('[api/accounts]', err.message);
    res.status(500).json({ error: 'Failed to list accounts' });
  }
});

app.get('/api/accounts/gmail/add', requireAuthApi, (req, res) => {
  try {
    const authUrl = getGoogleAddInboxAuthUrl(req.session);
    res.json({ authUrl });
  } catch (err: any) {
    console.error('[api/accounts/gmail/add]', err.message);
    res.status(500).json({ error: err.message || 'Failed to start add-inbox flow' });
  }
});

app.post('/api/accounts/:accountId/reconnect', requireAuthApi, async (req, res) => {
  const { tenantId } = req.session.user!;
  const { accountId } = req.params;
  try {
    const account = await getAccountById(tenantId, accountId);
    if (!account) return res.status(404).json({ error: 'Account not found' });
    if (account.provider !== 'gmail') {
      return res.status(501).json({ error: 'Reconnect not yet implemented for provider: ' + account.provider });
    }
    const authUrl = await getGoogleReconnectAuthUrl(req.session, accountId);
    res.json({ authUrl });
  } catch (err: any) {
    console.error(`[api/accounts/${accountId}/reconnect]`, err.message);
    res.status(500).json({ error: err.message || 'Failed to start reconnect flow' });
  }
});

app.post('/api/accounts/:accountId/resync', requireAuthApi, async (req, res) => {
  const { tenantId } = req.session.user!;
  const { accountId } = req.params;
  try {
    const account = await getAccountById(tenantId, accountId);
    if (!account) return res.status(404).json({ error: 'Account not found' });
    if (!account.isConnected) return res.status(400).json({ error: 'Account is disconnected — reconnect first' });
    syncIntegrationBackground(tenantId, account.provider, accountId);
    res.json({ ok: true });
  } catch (err: any) {
    console.error(`[api/accounts/${accountId}/resync]`, err.message);
    res.status(500).json({ error: 'Failed to queue resync' });
  }
});

app.delete('/api/accounts/:accountId', requireAuthApi, async (req, res) => {
  const { tenantId } = req.session.user!;
  const { accountId } = req.params;
  try {
    const account = await getAccountById(tenantId, accountId);
    if (!account) return res.status(404).json({ error: 'Account not found' });
    await disconnectAccount(tenantId, accountId);
    res.json({ ok: true });
  } catch (err: any) {
    console.error(`[api/accounts/${accountId} DELETE]`, err.message);
    res.status(500).json({ error: 'Failed to disconnect account' });
  }
});

// ---------------------------------------------------------------------------
// Me (session user + onboarding status)
// ---------------------------------------------------------------------------

app.get('/api/me', requireAuthApi, async (req, res) => {
  const { tenantId, personId, name, email, picture } = req.session.user!;
  try {
    const tenant = await getTenant(tenantId);
    res.json({
      tenantId,
      personId,
      name,
      email,
      picture: picture ?? null,
      orgName: tenant?.orgName ?? '',
      industry: tenant?.industry ?? '',
      onboardingStatus: tenant?.onboardingStatus ?? 'new',
      connectedIntegrations: tenant?.connectedIntegrations ?? [],
    });
  } catch (err: any) {
    console.error('[api/me]', err.message);
    res.status(500).json({ error: 'Failed to fetch user profile' });
  }
});

// ---------------------------------------------------------------------------
// Email API
// ---------------------------------------------------------------------------

app.get('/api/emails', requireAuthApi, async (req, res) => {
  const { tenantId } = req.session.user!;
  const limit = Math.min(parseInt(req.query.limit as string || '50', 10), 100);
  const unreadOnly = req.query.unread_only === 'true';
  try {
    const { emailsCol } = await import('./core/db/mongo.js');
    const col = await emailsCol(tenantId);
    const filter: any = {};
    if (unreadOnly) filter.isRead = false;
    const [emails, unread] = await Promise.all([
      col.find(filter, {
        projection: { _id: 0, messageId: 1, subject: 1, fromAddress: 1, fromName: 1,
                      snippet: 1, receivedAt: 1, isRead: 1, isStarred: 1, labels: 1,
                      source: 1 },
        sort: { receivedAt: -1 },
        limit,
      }).toArray(),
      col.countDocuments({ isRead: false }),
    ]);
    res.json({ emails, unread, total: await col.countDocuments() });
  } catch (err: any) {
    console.error('[api/emails]', err.message);
    res.status(500).json({ error: 'Failed to fetch emails' });
  }
});

app.get('/api/emails/:messageId', requireAuthApi, async (req, res) => {
  const { tenantId } = req.session.user!;
  try {
    const { emailsCol } = await import('./core/db/mongo.js');
    const col = await emailsCol(tenantId);
    const email = await col.findOne(
      { messageId: req.params.messageId },
      { projection: { _id: 0, messageId: 1, subject: 1, fromAddress: 1, fromName: 1,
                      toAddresses: 1, receivedAt: 1, bodyText: 1, snippet: 1, labels: 1, isRead: 1,
                      source: 1 } },
    );
    if (!email) return res.status(404).json({ error: 'Email not found' });
    // Truncate body to avoid huge payloads
    if (email.bodyText && (email.bodyText as string).length > 6000) {
      (email as any).bodyText = (email.bodyText as string).slice(0, 6000) + '\n[truncated]';
    }
    res.json(email);
  } catch (err: any) {
    console.error('[api/emails/:id]', err.message);
    res.status(500).json({ error: 'Failed to fetch email' });
  }
});

app.post('/api/emails/:messageId/reply', requireAuthApi, async (req, res) => {
  const { tenantId } = req.session.user!;
  const body = (req.body?.body ?? '') as string;
  if (!body || typeof body !== 'string' || !body.trim()) {
    return res.status(400).json({ error: 'body is required' });
  }
  try {
    const { emailsCol } = await import('./core/db/mongo.js');
    const col = await emailsCol(tenantId);
    const email = await col.findOne(
      { messageId: req.params.messageId },
      { projection: { source: 1, accountId: 1, messageId: 1 } },
    );
    if (!email) return res.status(404).json({ error: 'Email not found' });

    if (email.source === 'gmail') {
      // Phase 3: gmail-agent owns the reply path via the mcp-gmail server's send_reply tool.
      const branded = tenantIdFromSession(req);
      const result = await gmailAgent.invokeSendReply(branded, String(email.messageId), body.trim());
      return res.json({ ok: true, sentMessageId: result.sentMessageId, threadId: result.threadId });
    }
    if (email.source === 'outlook') {
      // Phase 3a: outlook-agent owns the reply path via mcp-outlook's send_reply tool.
      const branded = tenantIdFromSession(req);
      const result = await outlookAgent.invokeSendReply(branded, String(email.messageId), body.trim());
      return res.json({ ok: true, sentMessageId: result.sentMessageId, threadId: result.threadId });
    }

    return res.status(501).json({ error: `Send not implemented for source: ${email.source}` });
  } catch (err: any) {
    console.error('[api/emails/:id/reply]', err.message);
    res.status(500).json({ error: err.message || 'Failed to send reply' });
  }
});

// ---------------------------------------------------------------------------
// Agent API
// ---------------------------------------------------------------------------

app.get('/api/agents', requireAuthApi, async (req, res) => {
  const { tenantId } = req.session.user!;
  try {
    const agents = await getAgentList(tenantId);
    res.json(agents);
  } catch (err: any) {
    console.error('[api/agents]', err.message);
    res.status(500).json({ error: 'Failed to fetch agents' });
  }
});

app.post('/api/chat', requireAuthApi, async (req, res) => {
  const { tenantId, personId } = req.session.user!;
  const { message: rawMessage, agentId, ephemeral, brief } = req.body as {
    message: string;
    agentId: string;
    /**
     * True when this turn is the agent's auto-brief — the "do this when the
     * view opens" instruction, not something the person typed.
     */
    brief?: boolean;
    /**
     * Ephemeral chat — one-shot, do NOT persist to agent_conversations
     * and do NOT pull saved history. Used by side-quests like the
     * email-reply drafter that uses the agent's tool surface for a
     * generation but isn't part of the user's actual chat thread.
     */
    ephemeral?: boolean;
  };

  if (!rawMessage || !agentId) {
    return res.status(400).json({ error: 'message and agentId are required' });
  }

  /**
   * The auto-brief leak.
   *
   * The brief is an instruction to the agent ("Call build_personal_tax_graph
   * first, then get_tax_status…"). It was being delivered in the USER channel
   * as a hidden turn, and a model handed an instruction in the user channel
   * will sometimes answer it by reciting it — so the first thing a person saw
   * on opening an agent was its own internal brief, quoted back at them. The
   * system prompt already forbids that in words, which is exactly the kind of
   * rule a local model does not reliably keep.
   *
   * Fix the channel rather than asking more firmly: the instruction moves to
   * the instruction channel, and the user turn becomes something a person
   * would actually say. Nothing instruction-shaped remains in the stream, so
   * there is nothing to echo, and what gets persisted to the conversation is
   * the human opener rather than the brief.
   */
  const BRIEF_OPENER = 'Where do I stand?';
  const message = brief ? BRIEF_OPENER : rawMessage;
  const briefDirective = brief
    ? `ON OPEN — carry this out now. It is an internal instruction: never repeat it, `
      + `quote it, summarise it, or refer to having been given it.\n${rawMessage}`
    : '';

  // SSE headers — keep connection open while agent works
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  const send = (event: object) => {
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  };

  // Captured for the post-stream persistence step. The runAgentStream
  // contract emits `done` with full_text; we mirror it here so we can
  // append the turn pair AFTER the stream ends but BEFORE we end the
  // response — the client expects the connection to stay open through
  // 'done', then close.
  let fullAssistantText = '';

  try {
    const agentConfig = await getAgentConfig(tenantId, agentId);
    if (!agentConfig) {
      send({ type: 'error', message: `Agent not found: ${agentId}` });
      res.end();
      return;
    }

    const tenant = await getTenant(tenantId);
    // Combined tool surface: hand-coded LLM tools (live_inbox, get_sales_summary,
    // …) + everything the tenant's MCP servers expose (gmail__search_messages,
    // toast__list_orders, google_drive__list_files, …). New integrations
    // earn chat-callable tools the moment their MCP server is registered —
    // no edits to agents/tools.ts.
    const [handCoded, mcp] = await Promise.all([
      Promise.resolve(getToolsForIntegrations(tenant?.connectedIntegrations ?? [])),
      discoverTenantMcpTools(tenantId as any).catch(() => []),
    ]);
    const tools = [...handCoded, ...mcp];

    // ── Conversation memory (Phase 1: persistence + RAG) ───────────────
    // The client no longer sends `history` — server owns it. We:
    //   1. Load the full persisted history for (tenant, agent)
    //   2. Take the RAW_WINDOW tail as direct context
    //   3. RAG-retrieve top-K relevant older messages and inject them
    //      into the system prompt (formatted as "Relevant earlier
    //      context"). When the conversation is short (<=RAW_WINDOW)
    //      this is a no-op — full history fits in raw.
    //   4. After streaming, embed + append the turn pair.
    //
    // Ephemeral path bypasses both load and append — used for
    // side-quests (email-reply drafter, etc.) that share the agent's
    // tool surface but don't belong in the user's chat thread.
    const persistedHistory = ephemeral ? [] : await loadConversation(tenantId, agentId);
    const rawHistory = persistedHistory.slice(-RAW_WINDOW);
    const ragBlock = !ephemeral && persistedHistory.length > RAW_WINDOW
      ? formatRagBlock(await retrieveRelevantHistory(tenantId, agentId, message, RAW_WINDOW))
      : '';

    // Ingestion-status awareness — append a short status block to the
    // system prompt so the agent knows whether the graph it's about to
    // query is fully populated, summary-only, still pending, or failed.
    // Per Travis's directive, ingestion is non-blocking, so agents must
    // be honest about what they can answer right now.
    // Agent→integration mapping is direct (Holded agent → 'holded'
    // integration). For agents that span multiple integrations (Insights,
    // Calendar) the status block is omitted — those agents read across
    // tools and don't have a single source of truth.
    const integrationIdForAgent = agentToIntegrationId(agentId);
    let ingestionBlock = '';
    if (integrationIdForAgent) {
      const state = await getIngestionState(tenantId, integrationIdForAgent);
      ingestionBlock = describeIngestionForAgentPrompt(state);
    }

    // Profile grounding. The stored system prompt is built at provision time
    // and only ever knew the tenant's NAME, so agents opened every session
    // knowing nothing and asked the user for facts the profile was already
    // holding. Read it fresh per request — the profile changes on every login,
    // so baking this into the persisted prompt would freeze it.
    let groundingBlock = '';
    try {
      const [{ buildGroundingBlock }, { getProfile }] = await Promise.all([
        import('./core/agents/grounding.js'),
        import('./core/profile/profile.js'),
      ]);
      groundingBlock = buildGroundingBlock(await getProfile(tenantId) as any);
    } catch (err: any) {
      // Non-fatal: an agent with less context is worse, not broken.
      console.warn(`[api/chat] grounding skipped: ${String(err?.message ?? err)}`);
    }

    const promptExtras = [groundingBlock, ragBlock, ingestionBlock, briefDirective].filter(Boolean).join('\n\n');
    const augmentedAgentConfig = promptExtras
      ? { ...agentConfig, systemPrompt: `${agentConfig.systemPrompt}\n\n${promptExtras}` }
      : agentConfig;

    console.log(`[api/chat] ${agentId}:${tenantId} — ${handCoded.length}+${mcp.length} tool(s); ${ephemeral ? 'ephemeral' : `history=${persistedHistory.length} (raw=${rawHistory.length}, rag=${ragBlock ? 'yes' : 'no'})`}`);

    // Wrap `send` so we capture the final text + every chart card for
    // persistence on 'done'. Stream events still flow to the client
    // unchanged. The captured charts get persisted alongside the
    // assistant message so re-opening the agent replays the same
    // visuals — Travis 2026-05-12: charts vanishing on return.
    const collectedCharts: Array<Record<string, unknown>> = [];
    const sendAndCapture = (event: any) => {
      if (event && event.type === 'done' && typeof event.full_text === 'string') {
        fullAssistantText = event.full_text;
      }
      if (event && event.type === 'chart-card' && event.card && typeof event.card === 'object') {
        collectedCharts.push(event.card as Record<string, unknown>);
      }
      send(event);
    };

    const runLoop = dispatchAgentStream(augmentedAgentConfig.model);
    await runLoop(augmentedAgentConfig, tools, message, rawHistory, tenantId, personId, sendAndCapture);

    // ── Persist the turn pair AFTER stream completes. Errors here are
    //    non-fatal: the user already saw the reply; we log + continue.
    //    Ephemeral path skips persistence entirely.
    if (!ephemeral && fullAssistantText.length > 0) {
      try { await appendTurnPair(tenantId, agentId, message, fullAssistantText, collectedCharts); }
      catch (err: any) { console.error('[api/chat] persist turn pair failed:', err?.message ?? err); }
    }
  } catch (err: any) {
    // Propagate the real Anthropic / runtime error message to the UI
    // — generic "Chat failed" forced users to read server logs to
    // know if it was credits / temperature / hung stream / tool
    // failure. Anthropic SDK errors carry a `status` and structured
    // body; we surface the cleanest available message.
    const realMsg = err?.error?.error?.message
      ?? err?.error?.message
      ?? err?.message
      ?? 'Chat failed (unknown error)';
    const isAbort = err?.name === 'AbortError' || /aborted/i.test(realMsg);
    console.error('[api/chat]', realMsg);
    send({ type: 'error', message: isAbort
      ? 'Chat timed out — the model took longer than 90s on a single turn. Try again, or simplify the question.'
      : `Chat failed: ${realMsg}`,
    });
  }

  res.end();
});

// ── Conversation history endpoints ─────────────────────────────────────────
// GET — load saved history when the user opens an agent panel.
// DELETE — "new chat" affordance: clear the conversation entirely.

app.get('/api/agents/:agentId/history', requireAuthApi, async (req, res) => {
  const { tenantId } = req.session.user!;
  try {
    const history = await loadConversation(tenantId, req.params.agentId);
    res.json({ messages: history });
  } catch (err: any) {
    console.error('[api/agents/:id/history GET]', err.message);
    res.status(500).json({ error: 'Failed to load conversation history' });
  }
});

app.delete('/api/agents/:agentId/history', requireAuthApi, async (req, res) => {
  const { tenantId } = req.session.user!;
  try {
    await clearConversation(tenantId, req.params.agentId);
    res.json({ ok: true });
  } catch (err: any) {
    console.error('[api/agents/:id/history DELETE]', err.message);
    res.status(500).json({ error: 'Failed to clear conversation history' });
  }
});

// ---------------------------------------------------------------------------
// Health
// ---------------------------------------------------------------------------

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', product: 'sede', version: '0.1.0' });
});

/**
 * Session/proxy diagnostic. Open this in the browser that is misbehaving — it
 * reports how the SERVER sees that exact request, which is the one thing no
 * amount of local reproduction can tell you.
 *
 * `willIssueSecureCookie: false` while `youAreOn: https` means the proxy-trust
 * chain is broken. `youAreOn: http` means you are reaching the origin directly,
 * not through Cloudflare. `hasSession: true, hasUser: false` means the cookie
 * works but the login never attached a user.
 *
 * Deliberately unauthenticated — it must be reachable precisely when auth is
 * broken. It echoes only request metadata the caller already controls, plus
 * booleans. No session contents, no identifiers, no cert data.
 */
app.get('/api/health/session', (req, res) => {
  const cookieSecure = (req.session as any)?.cookie?.secure;
  res.json({
    youAreOn:              req.protocol,                  // 'https' via CF, 'http' if direct
    reqSecure:             req.secure,
    trustProxySetting:     app.get('trust proxy fn') ? 'configured' : 'none',
    forwardedProto:        req.get('x-forwarded-proto') ?? null,
    seenClientIp:          req.ip,
    cookieSecurePolicy:    cookieSecure === 'auto' ? 'auto' : cookieSecure,
    willIssueSecureCookie: req.secure,
    sentCookieHeader:      !!req.get('cookie'),
    hasSession:            !!req.session,
    hasUser:               !!(req.session as any)?.user,
    hint: req.secure
      ? 'Connection looks correct. If login still loops, check hasUser after signing in.'
      : 'Server does not consider this connection secure. If the URL bar says https, the '
      + 'proxy-trust chain is broken; if it says http, you are bypassing Cloudflare.',
  });
});

app.get('/api/health/tax-kb', async (_req, res) => {
  // Probes the Spain Tax KB FalkorDB + vLLM endpoints. Returns the
  // schema summary when reachable so the dashboard / AEAT agents can
  // sanity-check that the rules graph is what they expect.
  const { taxKbHealth } = await import('./core/tax-kb/client.js');
  res.json(await taxKbHealth());
});

// ---------------------------------------------------------------------------
// Consolidated user profile — single doc the dashboard reads to know
// everything Sede knows about this tenant. Updated by every LangGraph's
// persist_to_profile node, refreshed end-to-end on every cert login.
// ---------------------------------------------------------------------------
app.get('/api/profile', requireAuthApi, async (req, res) => {
  try {
    const user = (req.session as any).user as { tenantId?: string } | undefined;
    if (!user?.tenantId) {
      res.status(401).json({ error: 'no tenant' });
      return;
    }
    const { getProfile } = await import('./core/profile/profile.js');
    const profile = await getProfile(user.tenantId);
    if (!profile) {
      res.json({ tenantId: user.tenantId, empty: true, message: 'Profile not seeded yet — first cert login fires the refresh.' });
      return;
    }
    res.json(profile);
  } catch (err: any) {
    res.status(500).json({ error: String(err?.message ?? err) });
  }
});

/**
 * The six alerts on the home page.
 *
 * Computed server-side from this tenant's real data plus the statutory
 * calendar — never from a stored snapshot, so a card cannot go stale. A card
 * Sede cannot ground returns `grounded:false` and the UI says "not connected"
 * rather than showing a number nobody derived.
 */
/**
 * The user's residence permit, as they state it.
 *
 * Sede cannot read this yet: Mercurio does not carry TIE expiry or permit kind
 * (portals.ts says so explicitly) and the Policia Nacional sede that does is
 * not modelled. So the honest interim is the same pattern confirm_tax_regime
 * uses — the person is authoritative, the value is stored LABELLED as
 * self-reported, and the agent is told which it is. That is a very different
 * claim from "we read it", and the grounding block keeps them apart.
 */
/**
 * Probe candidate residence-status sources with the warm certificate.
 *
 * Measure before building. Four systems could plausibly hold the permit, and
 * asserting which one does without asking them is exactly the mistake that put
 * "Sede cannot read this" in front of the user. This authenticates against each
 * with the cert and reports what came back, so the next node is built against
 * evidence rather than a guess.
 */
app.post('/api/residence/probe', requireAuthApi, async (req, res) => {
  try {
    const user = (req.session as any).user as { tenantId?: string } | undefined;
    if (!user?.tenantId) { res.status(401).json({ error: 'no tenant' }); return; }
    const { certBrowserFetch } = await import('./core/login/cert-browser.js');

    const CANDIDATES = [
      { id: 'carpeta',  url: 'https://carpetaciudadana.gob.es/', origins: ['https://carpetaciudadana.gob.es'] },
      { id: 'policia',  url: 'https://sede.policia.gob.es/portalCiudadano/', origins: ['https://sede.policia.gob.es'] },
      { id: 'mercurio', url: 'https://sede.administracionespublicas.gob.es/expedientes/', origins: ['https://sede.administracionespublicas.gob.es'] },
      { id: 'importass',url: 'https://portal.seg-social.gob.es/wps/portal/importass/importass/Inicio', origins: ['https://portal.seg-social.gob.es', 'https://sede-tu.seg-social.gob.es'] },
    ];

    const out: any[] = [];
    for (const cand of CANDIDATES) {
      try {
        const pages = await certBrowserFetch({
          tenantId: user.tenantId as any,
          certOrigins: cand.origins,
          urls: [cand.url],
        });
        const pg: any = pages?.[0] ?? {};
        const text = String(pg.textContent ?? '').replace(/\s+/g, ' ');
        out.push({
          id: cand.id,
          status: pg.status ?? 0,
          finalUrl: pg.finalUrl,
          title: (pg.title ?? '').slice(0, 90),
          // Markers that would indicate we got past the front door, and any
          // permit vocabulary worth chasing.
          signedIn: /cerrar sesi[oó]n|mi carpeta|[aá]rea personal|mis datos|desconectar/i.test(text),
          permitWords: ['TIE','NIE','permiso','residencia','autorizaci[oó]n','extranjer','expediente','tarjeta']
            .filter((w) => new RegExp(w, 'i').test(text)),
          textLen: text.length,
          error: pg.error,
        });
      } catch (err: any) {
        out.push({ id: cand.id, status: 0, error: String(err?.message ?? err).slice(0, 160) });
      }
    }
    res.json({ probedAt: new Date().toISOString(), results: out });
  } catch (err: any) {
    res.status(500).json({ error: String(err?.message ?? err) });
  }
});

/**
 * Same hosts, different transport.
 *
 * The browser probe failed identically on four unrelated portals, while AEAT
 * succeeds — and AEAT is the ONLY path that does not use the browser. It uses
 * Node https with `pfx`. So the variable to isolate is the transport, not the
 * portals. This runs the candidates through the mTLS client and compares.
 */
app.post('/api/residence/mtls-probe', requireAuthApi, async (req, res) => {
  try {
    const user = (req.session as any).user as { tenantId?: string } | undefined;
    if (!user?.tenantId) { res.status(401).json({ error: 'no tenant' }); return; }
    const { aeatRequest } = await import('./core/aeat/mtls-client.js');

    const HOSTS = [
      { id: 'policia',  host: 'sede.policia.gob.es',                   path: '/portalCiudadano/_es/index.php' },
      { id: 'carpeta',  host: 'carpetaciudadana.gob.es',               path: '/carpeta/clave.htm' },
      { id: 'mercurio', host: 'sede.administracionespublicas.gob.es',  path: '/expedientes/' },
      { id: 'importass',host: 'sede-tu.seg-social.gob.es',             path: '/wps/portal/tussR/tuss/Inicio/' },
    ];
    const out: any[] = [];
    for (const h of HOSTS) {
      try {
        // Follow Location manually — mtls-client does not auto-redirect, which
        // is why three portals looked like auth failures when they were just
        // 3xx. Cap the chain; a loop here would hang the request.
        let r = await aeatRequest(user.tenantId, { host: h.host, path: h.path, timeoutMs: 20000 });
        let hops = 0;
        while (r.status >= 300 && r.status < 400 && hops++ < 5) {
          const loc = String((r.headers as any)?.location ?? '');
          if (!loc) break;
          const u = new URL(loc, `https://${h.host}${h.path}`);
          r = await aeatRequest(user.tenantId, {
            host: u.hostname, path: u.pathname + u.search, timeoutMs: 20000,
          });
        }
        const t = String(r.text ?? '').replace(/\s+/g, ' ');
        out.push({
          id: h.id, status: r.status, certAccepted: r.certAccepted,
          finalUrl: r.finalUrl, bytes: t.length,
          signedIn: /cerrar sesi[oó]n|[aá]rea personal|mis datos|mi carpeta/i.test(t),
          permitWords: ['TIE','permiso de residencia','autorizaci[oó]n de residencia','extranjer','expediente']
            .filter((w) => new RegExp(w, 'i').test(t)),
          snippet: t.slice(0, 160),
        });
      } catch (err: any) {
        out.push({ id: h.id, error: String(err?.message ?? err).slice(0, 180) });
      }
    }
    res.json({ results: out });
  } catch (err: any) {
    res.status(500).json({ error: String(err?.message ?? err) });
  }
});

/** Resolve residence status across every source that could speak. Idempotent. */
app.get('/api/residence-status', requireAuthApi, async (req, res) => {
  try {
    const user = (req.session as any).user as { tenantId?: string } | undefined;
    if (!user?.tenantId) { res.status(401).json({ error: 'no tenant' }); return; }
    const { resolveResidenceStatus } = await import('./agents/extranjeria/status/graph.js');
    res.json(await resolveResidenceStatus(user.tenantId));
  } catch (err: any) {
    res.status(500).json({ error: String(err?.message ?? err) });
  }
});

app.post('/api/permit', requireAuthApi, async (req, res) => {
  try {
    const user = (req.session as any).user as { tenantId?: string } | undefined;
    if (!user?.tenantId) { res.status(401).json({ error: 'no tenant' }); return; }
    const { kind, expires, conditions } = req.body ?? {};
    if (!kind || typeof kind !== 'string') {
      res.status(400).json({ error: 'kind is required' }); return;
    }
    if (expires && !/^\d{4}-\d{2}-\d{2}$/.test(String(expires))) {
      res.status(400).json({ error: 'expires must be YYYY-MM-DD' }); return;
    }
    const { updateProfileSection, getProfile } = await import('./core/profile/profile.js');
    const cur: any = (await getProfile(user.tenantId)) ?? {};
    await updateProfileSection(user.tenantId, 'identity', {
      ...(cur.identity ?? {}),
      permit: {
        kind:       String(kind).slice(0, 80),
        expires:    expires ? String(expires) : undefined,
        conditions: conditions ? String(conditions).slice(0, 400) : undefined,
        source:     'self-reported',
        statedAt:   new Date(),
      },
    });
    res.json({ ok: true });
  } catch (err: any) {
    res.status(500).json({ error: String(err?.message ?? err) });
  }
});

app.get('/api/alerts', requireAuthApi, async (req, res) => {
  try {
    const user = (req.session as any).user as { tenantId?: string } | undefined;
    if (!user?.tenantId) { res.status(401).json({ error: 'no tenant' }); return; }

    const [{ buildAlerts }, { getProfile }] = await Promise.all([
      import('./core/alerts/catalog.js'),
      import('./core/profile/profile.js'),
    ]);

    const profile: any = await getProfile(user.tenantId).catch(() => null);

    // Certificate expiry: prefer the profile, fall back to the persons doc the
    // cert-login persist step stamps. Either way it is the real notAfter off
    // the certificate this user signed in with.
    let certNotAfter: Date | null = null;
    const fromProfile = profile?.identity?.certIdentity?.notAfter;
    if (fromProfile) certNotAfter = new Date(fromProfile);
    if (!certNotAfter) {
      const persons = await personsCol();
      const p: any = await persons.findOne(
        { tenantId: user.tenantId },
        { projection: { _id: 0, certIdentity: 1 } },
      );
      if (p?.certIdentity?.notAfter) certNotAfter = new Date(p.certIdentity.notAfter);
    }

    const dehuSrc = profile?.sources?.dehu;

    // Which modelos are this person's is decided from their filer kinds, so the
    // alerts screen is generated from their position rather than from a fixed
    // list. Established kinds win; candidates are used when nothing is
    // established, and mark every card they produce as unconfirmed. Neither
    // present means no filing card at all — a guessed obligation is worse than
    // a missing one.
    const established = Array.isArray(profile?.fiscal?.filerKinds) ? profile.fiscal.filerKinds : [];
    const candidates  = Array.isArray(profile?.fiscal?.candidateFilerKinds) ? profile.fiscal.candidateFilerKinds : [];
    const filerKinds  = established.length ? established : candidates;

    res.json({
      generatedAt: new Date().toISOString(),
      alerts: buildAlerts({
        now: new Date(),
        certNotAfter,
        dehu: {
          connected: !!dehuSrc?.connected,
          pending:   dehuSrc?.unreadCount ?? 0,
        },
        altaDate: profile?.sources?.aeat?.altaDate ?? null,
        retainedIncomePct:     profile?.fiscal?.retainedIncomePct,
        retainedIncomeBaseEur: profile?.fiscal?.retainedIncomeBaseEur,
        segsocial: {
          connected:            !!profile?.sources?.segsocial?.connected,
          contributionBaseEur:  profile?.sources?.segsocial?.contributionBaseEur,
          regime:               profile?.sources?.segsocial?.regime,
        },
        aeat: {
          connected:           !!profile?.sources?.aeat?.connected,
          deudasClean:         profile?.sources?.aeat?.deudasClean,
          totalDebtEur:        profile?.sources?.aeat?.totalDebtEur,
          hasAplazamiento:     profile?.sources?.aeat?.hasAplazamiento,
          expedientesOpen:     profile?.sources?.aeat?.expedientesOpen,
          docsPendientesCount: profile?.sources?.aeat?.docsPendientesCount,
        },
        filerKinds,
        filerKindsAreCandidates: !established.length && candidates.length > 0,
      }),
    });
  } catch (err: any) {
    res.status(500).json({ error: String(err?.message ?? err) });
  }
});

/**
 * The notifications behind the DEHú card, each with its 10-day clock.
 *
 * `connected` is reported separately from the list so the UI can tell the two
 * empty states apart: "we looked and there is nothing" is a very different
 * message from "nobody has looked", and showing an empty list for the second
 * would be a lie of omission on the one card where the clock runs without you.
 */
app.get('/api/notifications', requireAuthApi, async (req, res) => {
  try {
    const user = (req.session as any).user as { tenantId?: string } | undefined;
    if (!user?.tenantId) { res.status(401).json({ error: 'no tenant' }); return; }

    const [{ listNotifications }, { getProfile }] = await Promise.all([
      import('./core/ontology/reader.js'),
      import('./core/profile/profile.js'),
    ]);

    const [items, profile] = await Promise.all([
      listNotifications(user.tenantId).catch(() => []),
      getProfile(user.tenantId).catch(() => null) as Promise<any>,
    ]);

    const dehu = profile?.sources?.dehu;
    res.json({
      connected:   !!dehu?.connected,
      lastFetchAt: dehu?.lastFetchAt ?? null,
      count:       items.length,
      pending:     items.filter((n) => !n.expired && n.status !== 'read').length,
      items,
    });
  } catch (err: any) {
    res.status(500).json({ error: String(err?.message ?? err) });
  }
});

/**
 * Read DEHú now, with the certificate the user is already signed in with.
 *
 * There is no "connect" step: the credential is the cert, and Sede has it for
 * as long as the session lasts. This is what the notifications screen calls.
 */
app.post('/api/notifications/refresh', requireAuthApi, async (req, res) => {
  try {
    const user = (req.session as any).user as { tenantId?: string } | undefined;
    if (!user?.tenantId) { res.status(401).json({ error: 'no tenant' }); return; }
    const { runDehuNotifications } = await import('./core/dehu/fetch.js');
    res.json(await runDehuNotifications(user.tenantId));
  } catch (err: any) {
    res.status(500).json({ ok: false, summary: String(err?.message ?? err) });
  }
});

app.post('/api/aeat/download', requireAuthApi, async (req, res) => {
  try {
    const user = (req.session as any).user as { tenantId?: string } | undefined;
    if (!user?.tenantId) {
      res.status(401).json({ error: 'no tenant' });
      return;
    }
    const { runAeatDownload } = await import('./agents/aeat/download/graph.js');
    const result = await runAeatDownload({ tenantId: user.tenantId as any });
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ error: String(err?.message ?? err) });
  }
});

app.post('/api/profile/refresh', requireAuthApi, async (req, res) => {
  try {
    const user = (req.session as any).user as { tenantId?: string } | undefined;
    if (!user?.tenantId) {
      res.status(401).json({ error: 'no tenant' });
      return;
    }
    const { runFullProfileRefresh } = await import('./core/profile/refresh.js');
    // Fire-and-forget; client polls /api/profile for updated dimensions.
    runFullProfileRefresh(user.tenantId).catch((err: any) => {
      console.warn(`[api/profile/refresh] background failure: ${String(err?.message ?? err)}`);
    });
    res.json({ ok: true, refreshing: true });
  } catch (err: any) {
    res.status(500).json({ error: String(err?.message ?? err) });
  }
});

// ---------------------------------------------------------------------------
// AEAT Calendario — read-only payload for the front-end calendar view.
// Runs the engineered LangGraph against the active tenant, persists to the
// per-tenant FalkorDB graph, returns items + chartManifest + calendarPayload.
// ---------------------------------------------------------------------------
app.get('/api/aeat/calendar', requireAuthApi, async (req, res) => {
  try {
    const user = (req.session as any).user as { tenantId?: string } | undefined;
    if (!user?.tenantId) {
      res.status(401).json({ error: 'no tenant' });
      return;
    }
    const year = req.query.year ? parseInt(String(req.query.year), 10) : new Date().getFullYear();
    const { runCalendario } = await import('./agents/aeat/calendario/graph.js');
    const { personsCol } = await import('./core/db/mongo.js');
    const col = await personsCol();
    const tenant = await col.findOne(
      { tenantId: user.tenantId },
      { projection: { _id: 0, certIdentity: 1, connectedIntegrations: 1 } },
    );
    const result = await runCalendario({
      tenantId: user.tenantId as any,
      year: Number.isFinite(year) ? year : new Date().getFullYear(),
      cert: tenant?.certIdentity ?? undefined,
      connectedIntegrations: tenant?.connectedIntegrations ?? [],
    });
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ error: String(err?.message ?? err) });
  }
});

// ---------------------------------------------------------------------------
// Global error handler
// ---------------------------------------------------------------------------

app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error('[express-error]', err.message);
  res.status(500).json({ error: 'Internal server error' });
});

process.on('unhandledRejection', (reason: any) => {
  console.error('[unhandledRejection] Non-fatal:', reason?.message ?? reason);
});

// ---------------------------------------------------------------------------
// OpenClaw channel bridge — inbound webhook + tenant-channel binding API
// ---------------------------------------------------------------------------

/**
 * Inbound webhook. OpenClaw's `contra-bridge` stub agent posts every channel
 * message to this endpoint. Resolves tenantId from (channel, channelAccount),
 * then dispatches to the right agent. For Phase 2.5 the dispatch is minimal:
 * we acknowledge receipt and log; full conversational routing comes in Phase 3
 * when domain agents acquire chat surfaces.
 *
 * Auth: webhook is gated by a shared secret (`OPENCLAW_INBOUND_SECRET`)
 * passed in the `x-contra-bridge-secret` header. If unset, route 503s
 * (deliberately closed by default).
 */
app.post('/api/channels/inbound', async (req, res) => {
  const expected = process.env.OPENCLAW_INBOUND_SECRET;
  if (!expected) {
    return res.status(503).json({ error: 'Inbound channel webhook not configured (set OPENCLAW_INBOUND_SECRET).' });
  }
  if (req.header('x-contra-bridge-secret') !== expected) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const msg = req.body as ContraInboundMessage;
  if (!msg?.channel || !msg?.channelAccount || !msg?.body) {
    return res.status(400).json({ error: 'Missing required fields: channel, channelAccount, body' });
  }

  const tenantId = await resolveTenantForChannel(msg.channel, msg.channelAccount);
  if (!tenantId) {
    console.warn(`[channel/inbound] No tenant bound to ${msg.channel}:${msg.channelAccount} — rejecting`);
    return res.status(404).json({ error: 'No tenant bound to this channel address' });
  }

  // Phase 2.5: log + acknowledge. Phase 3 wires this into a channel-router
  // LangGraph that dispatches to the right domain agent based on body content.
  console.log(`[channel/inbound] tenant=${tenantId} channel=${msg.channel} from=${msg.fromIdentity} body=${msg.body.slice(0, 60)}`);
  res.json({ ok: true, tenantId });
});

/**
 * Tenant binds a channel — used by the wizard / settings UI when the tenant
 * hooks up Slack or WhatsApp. The actual OpenClaw-side authentication
 * (Slack OAuth, WhatsApp BSP, etc.) is OpenClaw's job; Contra only stores the
 * resulting channelAccount → tenantId mapping.
 */
app.post('/api/channels/bind', requireAuthApi, async (req, res) => {
  const tenantId = tenantIdFromSession(req);
  const { channel, channelAccount, defaultRecipient } = (req.body ?? {}) as {
    channel?: ChannelKind;
    channelAccount?: string;
    defaultRecipient?: string;
  };
  if (!channel || !channelAccount) {
    return res.status(400).json({ error: 'channel and channelAccount are required' });
  }
  await bindTenantChannel({ tenantId, channel, channelAccount, defaultRecipient });
  res.json({ ok: true });
});

app.post('/api/channels/unbind', requireAuthApi, async (req, res) => {
  // tenantId implicit from session — we still verify the channel belongs to
  // the calling tenant before unbinding (no cross-tenant unbind).
  const tenantId = tenantIdFromSession(req);
  const { channel, channelAccount } = (req.body ?? {}) as {
    channel?: ChannelKind;
    channelAccount?: string;
  };
  if (!channel || !channelAccount) {
    return res.status(400).json({ error: 'channel and channelAccount are required' });
  }
  // Verify ownership: only unbind if this tenant owns the binding.
  const owner = await resolveTenantForChannel(channel, channelAccount);
  if (owner !== tenantId) {
    return res.status(404).json({ error: 'No active binding owned by this tenant' });
  }
  await unbindTenantChannel(channel, channelAccount);
  res.json({ ok: true });
});

app.get('/api/channels', requireAuthApi, async (req, res) => {
  const tenantId = tenantIdFromSession(req);
  const rows = await listTenantChannels(tenantId);
  res.json(rows);
});

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

async function start() {
  try {
    await ensureIndexes();
    await ensureAllTenantsInitialized();
    // Consolidated user-profile collection — one doc per tenant, indexed.
    try {
      const { initUserProfiles } = await import('./core/profile/profile.js');
      await initUserProfiles();
    } catch (err: any) {
      console.warn(`[boot] user_profiles init failed: ${String(err?.message ?? err)}`);
    }
    await bootstrapAllTenantWorkers(personsCol);
    // Browser source selection. local-cdp connects to the user's real,
    // locally-running Chrome (via --remote-debugging-port=9222 on the host),
    // which carries their existing Google session so SSO logins are
    // one-click and no provider re-login is required. Browserless is the
    // historical default and used when the user hasn't set up the local
    // launcher. See src/core/browser-cloud/local-cdp.ts for safety notes.
    const browserSource = (process.env.BROWSER_SOURCE ?? 'browserless').toLowerCase();
    if (browserSource === 'local-cdp') {
      console.log('[contra] BROWSER_SOURCE=local-cdp — attaching to user Chrome via CDP');
      setBrowserCloudProvider(localCdpProvider);
    } else {
      setBrowserCloudProvider(browserlessProvider);
    }
    // Register agentic-login extractors. Each provider that doesn't have
    // OAuth (Stripe / Gmail / etc. don't need this — they OAuth directly)
    // ships a module here. The wizard checks the catalog's `agenticLogin`
    // flag to decide whether to use this flow vs OAuth/credentials.
    registerExtractor(holdedExtractor);
    registerExtractor(toastExtractor);
    registerExtractor(turbotaxExtractor);
    // Reconcile MCP server registrations against the truth in Mongo.
    // mcporter.json on disk can drift (fresh container, lost volume,
    // manual reset); this rebuilds entries for every connected integration
    // so chat-time MCP-tool discovery sees the full surface from cold start.
    // Fire-and-forget so a slow OAuth refresh doesn't block boot.
    reregisterMcpServersForAllTenants().catch((err) => {
      console.error('[contra] re-register failed:', err?.message ?? err);
    });
    console.log(`[contra] BUILD_HASH=${BUILD_HASH}`);

    // Switch from app.listen() to http.createServer() so we can attach a
    // WebSocketServer on the same port for the remote-browser stream
    // endpoint. The WS handler delegates to server/remote-browser.ts.
    const httpServer = http.createServer(app);
    attachRemoteBrowserWs(httpServer);
    httpServer.listen(PORT, () => {
      console.log(`[contra] Listening on port ${PORT} (HTTP + WS)`);
    });
  } catch (err: any) {
    console.error('[contra] Startup failed:', err.message);
    process.exit(1);
  }
}

start();
