import type { IntegrationMeta, ConnectedIntegration, EmailAccount } from '../core/types.js';
import { integrationsCol } from '../core/db/mongo.js';
import { listAccountsByTenant } from '../core/email-accounts.js';

// ---------------------------------------------------------------------------
// Full integration catalog
// ---------------------------------------------------------------------------

export const INTEGRATION_CATALOG: IntegrationMeta[] = [
  // ─── Email ────────────────────────────────────────────────────────────────
  {
    id: 'gmail',
    name: 'Gmail',
    icon: '📧',
    description: 'Google Workspace email inbox.',
    // Phase 3 (ADR 0001 rev-4): connection handled by gmail-agent + self-hosted mcp-gmail.
    // Leverages the tenant's existing Google OAuth from sign-in / add-inbox.
    authType: 'agent',
    category: 'email',
    comingSoon: false,
    onboardingComplexity: 'instant',
    tags: ['google', 'workspace', 'mail', 'inbox'],
    docsUrl: 'https://developers.google.com/gmail/api',
  },
  {
    id: 'outlook',
    name: 'Outlook',
    icon: '📨',
    description: 'Microsoft 365 / Exchange Online email inbox.',
    // Phase 3a (ADR 0001 rev-4): connection handled by outlook-agent + self-hosted mcp-outlook.
    // Leverages the tenant's existing Microsoft OAuth from sign-in.
    authType: 'agent',
    category: 'email',
    comingSoon: false,
    onboardingComplexity: 'instant',
    tags: ['microsoft', '365', 'mail', 'inbox', 'exchange'],
    docsUrl: 'https://learn.microsoft.com/en-us/graph/api/resources/mail-api-overview',
  },

  // ─── Finance (Spain-first) ────────────────────────────────────────────────
  {
    id: 'holded',
    name: 'Holded',
    icon: '📘',
    description: 'Spanish accounting: invoices, expenses, VAT, chart of accounts.',
    // Phase 3g: agentic-login. User signs in to Holded; agent fetches
    // the API key from /settings/developers. See src/core/agentic-login/holded.ts.
    authType: 'agent',
    agenticLogin: true,
    // Manual path for anyone who already has a key, or whose streamed login
    // won't run. POST /connect with { apiKey } takes the same route the
    // extractor's register() takes: save credentials, schedule the refresh,
    // backfill, then offer the optional cert step.
    manualApiKey: {
      label:    'Holded API key',
      helpText: 'Holded → Control Panel → Developers → New API key, with read scopes on invoicing.',
    },
    category: 'finance',
    comingSoon: false,
    onboardingComplexity: 'instant',
    countryHint: 'ES',
    tags: ['accounting', 'spain', 'españa', 'invoicing', 'iva', 'vat', 'contabilidad'],
    docsUrl: 'https://developers.holded.com/',
  },

  // ─── Tax (US-first) ───────────────────────────────────────────────────────
  {
    id: 'turbotax',
    name: 'TurboTax',
    icon: '🧾',
    description: 'US tax returns: 1040s, schedules, refund/owed, withholding & estimates.',
    // Agentic-login. TurboTax consumer has no public API — user signs in
    // via their local Brave; the LangGraph at src/agents/turbotax/login-graph.ts
    // navigates the post-login surface and scrapes prior returns,
    // current-year-in-progress, schedule detail, and estimated-payment
    // status into a per-tenant Mongo collection.
    // Note: Intuit consumer ToS prohibits automated access — driver is
    // the user's *own* CDP-attached browser, pacing is human-like, no
    // headless. Mitigates but does not eliminate risk; document the
    // trade-off in the wizard when surfacing this card.
    authType: 'agent',
    agenticLogin: true,
    category: 'finance',
    comingSoon: false,
    onboardingComplexity: 'instant',
    countryHint: 'US',
    tags: ['tax', 'taxes', 'us', '1040', 'irs', 'turbotax', 'intuit', 'refund', 'schedule-c', 'withholding'],
    docsUrl: 'https://turbotax.intuit.com/',
  },

  // ─── Payments ─────────────────────────────────────────────────────────────
  {
    id: 'stripe',
    name: 'Stripe',
    icon: '💳',
    description: 'Online payments, subscriptions, revenue, customers.',
    // Phase 1 (ADR 0001 rev-4): connection handled by stripe-agent + mcp.stripe.com.
    // The wizard calls POST /api/integrations/stripe/connect; legacy apikey path retired.
    authType: 'agent',
    category: 'payments',
    comingSoon: false,
    onboardingComplexity: 'instant',
    tags: ['payments', 'online', 'subscriptions', 'checkout', 'charges', 'cards'],
    docsUrl: 'https://stripe.com/docs/keys',
  },

  // ─── Reservations ─────────────────────────────────────────────────────────
  {
    id: 'thefork',
    name: 'TheFork',
    icon: '🍴',
    description: 'Reservations, covers, no-shows, reviews (Spain & EU).',
    authType: 'apikey',
    category: 'reservations',
    comingSoon: false,
    onboardingComplexity: 'instant',
    countryHint: 'ES',
    tags: ['reservations', 'bookings', 'reviews', 'restaurant', 'spain'],
    docsUrl: 'https://partners.thefork.com/',
  },

  // ─── Scheduling & Docs (Google services; reuse Google OAuth) ──────────────
  {
    id: 'google_calendar',
    name: 'Google Calendar',
    icon: '📅',
    description: 'Events, reservations, staff shifts, deliveries calendar.',
    // Phase 3d (ADR 0001 rev-4): connection handled by gcal-agent + self-hosted
    // mcp-google-calendar. Reuses the tenant's Google OAuth token from sign-in
    // (calendar.readonly scope added via /auth/google?mode=add-google-service).
    authType: 'agent',
    category: 'scheduling',
    comingSoon: false,
    onboardingComplexity: 'instant',
    tags: ['calendar', 'schedule', 'events', 'google', 'workspace'],
    docsUrl: 'https://developers.google.com/calendar',
  },
  {
    id: 'google_drive',
    name: 'Google Drive',
    icon: '📁',
    description: 'Invoices, menus, supplier contracts — searchable document store.',
    // Connection handled by gdrive-agent + self-hosted mcp-google-drive.
    // Reuses the tenant's Google OAuth token from sign-in (drive.readonly
    // scope added via /auth/google?mode=add-google-service&service=drive).
    // Once connected, the chat agent's MCP-tool auto-discovery exposes
    // google_drive__list_files / search_files / get_file / download_file
    // directly to the LLM — self-service queries work end-to-end.
    authType: 'agent',
    category: 'docs',
    comingSoon: false,
    onboardingComplexity: 'instant',
    tags: ['drive', 'docs', 'files', 'google', 'workspace'],
    docsUrl: 'https://developers.google.com/drive',
  },

  // ─── Marketing / Reputation (Google) ──────────────────────────────────────
  {
    id: 'google_business',
    name: 'Google Business Profile',
    icon: '🏪',
    description: 'Local listing, reviews, profile insights, posts.',
    authType: 'oauth2',
    category: 'reviews',
    comingSoon: false,
    onboardingComplexity: 'oauth-review',
    tags: ['reviews', 'local', 'seo', 'gmb', 'google', 'maps'],
    docsUrl: 'https://developers.google.com/my-business',
    guidance: 'Google Business Profile API access requires one-time provider approval via the Business Profile API form. Fill the form, wait for approval (typically 7–10 days), and this integration will connect via your existing Google account.',
  },

  // ─── Marketing / Social (Meta family — partner review) ────────────────────
  {
    id: 'meta_business',
    name: 'Meta Business',
    icon: '🟦',
    description: 'Facebook Pages, Ads Manager, Catalog insights (Meta).',
    authType: 'partner',
    category: 'marketing',
    comingSoon: true,
    onboardingComplexity: 'oauth-review',
    tags: ['facebook', 'meta', 'ads', 'pages', 'marketing'],
    docsUrl: 'https://developers.facebook.com/docs/marketing-apis',
    guidance: 'Meta Business API requires an App in Meta for Developers with advanced access to business_management, pages_read_engagement, ads_read. Advanced access requires Meta App Review, including data-use justification and a demo video. Expect 2–4 weeks.',
  },
  {
    id: 'instagram_business',
    name: 'Instagram Business',
    icon: '📸',
    description: 'Post performance, DMs, comments, audience insights.',
    authType: 'partner',
    category: 'marketing',
    comingSoon: true,
    onboardingComplexity: 'oauth-review',
    tags: ['instagram', 'social', 'posts', 'engagement', 'meta'],
    docsUrl: 'https://developers.facebook.com/docs/instagram-api',
    guidance: 'Instagram Business API is part of the Meta Graph API. Requires a Facebook Page linked to the Instagram Business account + Meta App Review for instagram_basic, instagram_manage_insights, pages_show_list scopes.',
  },
  {
    id: 'whatsapp',
    name: 'WhatsApp',
    icon: '💬',
    description: 'Link your personal WhatsApp as a device. Messages stream into the whatsapp_messages table for chat + RAG.',
    // Linked-device pairing (same protocol as WhatsApp Web). User opens
    // WhatsApp → Settings → Linked Devices → scans the QR our wizard
    // shows. We become a virtual device on their account and receive
    // all messages in real time. Travis 2026-05-12: "you took the wrong
    // approach for WhatsApp integration. You can link WhatsApp as
    // another device, what you did was related to WA Business."
    // See feedback memory: feedback_messaging_linked_device.md.
    authType: 'agent',
    agenticLogin: true,
    category: 'comms',
    comingSoon: false,
    onboardingComplexity: 'instant',
    tags: ['whatsapp', 'messaging', 'linked device', 'wa web', 'personal'],
    docsUrl: 'https://faq.whatsapp.com/378279804439436',
    guidance: 'Open WhatsApp on your phone → Settings → Linked Devices → "Link a Device" → scan the QR code shown in the wizard. Contra appears as another device on your WhatsApp account and receives messages in real time. Works with your personal WhatsApp — no WhatsApp Business account, no Meta approval, no separate phone number. Pairing typically takes < 30 seconds.',
  },

  // ─── Delivery (Spain-first + global) ──────────────────────────────────────
  {
    id: 'glovo',
    name: 'Glovo',
    icon: '🛵',
    description: 'Spanish food delivery orders, commissions, cancellations.',
    authType: 'partner',
    category: 'delivery',
    comingSoon: true,
    onboardingComplexity: 'partner-approval',
    countryHint: 'ES',
    tags: ['delivery', 'glovo', 'spain', 'orders', 'commissions'],
    docsUrl: 'https://partners.glovoapp.com/',
    guidance: 'Glovo Partner API is gated to existing Glovo Partners with a signed contract. Request access via Glovo Partner Portal; your account manager provisions an API key. No self-service signup.',
  },
  {
    id: 'uber_eats',
    name: 'Uber Eats',
    icon: '🥡',
    description: 'Order volume, rating, payouts across Uber Eats.',
    authType: 'partner',
    category: 'delivery',
    comingSoon: true,
    onboardingComplexity: 'oauth-review',
    tags: ['delivery', 'uber', 'eats', 'orders'],
    docsUrl: 'https://developer.uber.com/docs/eats',
    guidance: 'Uber Eats API requires an approved app in the Uber Developer Portal with Eats Marketplace scopes. Production access requires Uber review of a demo + business case. Sandbox is immediately available for development.',
  },
  {
    id: 'just_eat',
    name: 'Just Eat',
    icon: '🍱',
    description: 'Orders, payouts, availability across Just Eat Takeaway.',
    authType: 'partner',
    category: 'delivery',
    comingSoon: true,
    onboardingComplexity: 'partner-approval',
    tags: ['delivery', 'just eat', 'takeaway', 'orders'],
    docsUrl: 'https://developers.just-eat.com/',
    guidance: 'Just Eat Takeaway partner API is contract-gated. Integration through their Partner Portal requires an existing restaurant contract + a signed API addendum. No public self-service path.',
  },

  // ─── CRM / Data (Phase 2) ────────────────────────────────────────────────
  {
    id: 'salesforce',
    name: 'Salesforce',
    icon: '☁️',
    description: 'CRM, pipeline & accounts.',
    authType: 'oauth2',
    category: 'crm',
    comingSoon: true,
    onboardingComplexity: 'instant',
    tags: ['crm', 'sales', 'pipeline', 'accounts', 'leads'],
    docsUrl: 'https://developer.salesforce.com/docs/apis',
  },
  {
    id: 'hubspot',
    name: 'HubSpot',
    icon: '🟠',
    description: 'CRM & marketing hub.',
    authType: 'oauth2',
    category: 'crm',
    comingSoon: true,
    onboardingComplexity: 'instant',
    tags: ['crm', 'marketing', 'inbound', 'deals'],
    docsUrl: 'https://developers.hubspot.com/',
  },
  {
    id: 'snowflake',
    name: 'Snowflake',
    icon: '❄️',
    description: 'Cloud data warehouse for BI and custom datasets.',
    authType: 'credentials',
    category: 'data',
    comingSoon: true,
    onboardingComplexity: 'instant',
    tags: ['warehouse', 'bi', 'sql', 'data', 'analytics'],
    docsUrl: 'https://docs.snowflake.com/',
  },
  {
    id: 'quickbooks',
    name: 'QuickBooks',
    icon: '💼',
    description: 'US/global accounting & invoicing.',
    authType: 'oauth2',
    category: 'finance',
    comingSoon: true,
    onboardingComplexity: 'instant',
    tags: ['accounting', 'qbo', 'intuit', 'invoicing'],
    docsUrl: 'https://developer.intuit.com/app/developer/qbo/docs/get-started',
  },

  // ─── POS / Restaurant ops (existing) ──────────────────────────────────────
  {
    id: 'glop',
    name: 'Glop TPV',
    icon: '🇪🇸',
    description: 'Spanish hospitality POS — sales, open orders, products, employee productivity.',
    // Glop issues Client ID + Client Secret via partner registration
    // (soporte@glop.es). The wizard renders a 2-field credential form;
    // the agent is NOT involved in obtaining the credentials — the user
    // gets them from Glop directly. See src/agents/glop/graph.ts for
    // the connect flow and src/mcp-servers/glop/server.ts for the tools.
    authType: 'credentials',
    category: 'pos',
    countryHint: 'ES',
    featured: true,           // pinned to the top of the marketplace
    comingSoon: false,
    onboardingComplexity: 'instant',
    tags: ['pos', 'tpv', 'hostelería', 'restaurante', 'spain', 'glop', 'sales', 'orders'],
    docsUrl: 'https://apidoc.glop.es/docs/glop-api-rest/',
    guidance:
      'Glop\'s REST API is partner-gated. Email soporte@glop.es with your CIF/NIF and business name to receive a Client ID + Secret Key, then paste them here. Once connected, the Glop agent appears in the sidebar.',
  },
  {
    id: 'toast',
    name: 'Toast POS',
    icon: '🍞',
    description: 'Point-of-sale & order data.',
    // Phase 3g: agentic-login. User signs in to Toast Web; agent walks
    // the API access page and extracts clientId/clientSecret/restaurantGuid.
    // See src/core/agentic-login/toast.ts.
    authType: 'agent',
    agenticLogin: true,
    category: 'pos',
    comingSoon: false,
    onboardingComplexity: 'instant',
    tags: ['pos', 'orders', 'restaurant', 'toast'],
    docsUrl: 'https://doc.toasttab.com/',
  },
  {
    id: 'r365',
    name: 'Restaurant365',
    icon: '🏪',
    description: 'Restaurant accounting & labor (US-focused).',
    authType: 'credentials',
    category: 'finance',
    comingSoon: false,
    onboardingComplexity: 'instant',
    tags: ['accounting', 'labor', 'restaurant', 'r365'],
    docsUrl: 'https://www.restaurant365.com/',
  },
];

// ---------------------------------------------------------------------------
// Catalog accessor
// ---------------------------------------------------------------------------

export function getAllIntegrations(): IntegrationMeta[] {
  return INTEGRATION_CATALOG;
}

// ---------------------------------------------------------------------------
// Connected integrations (per tenant)
// ---------------------------------------------------------------------------

export async function getConnectedIntegrations(tenantId: string): Promise<ConnectedIntegration[]> {
  const col = await integrationsCol(tenantId);
  return col.find({}, { projection: { _id: 0 } }).toArray() as Promise<ConnectedIntegration[]>;
}

export async function markConnected(
  tenantId: string,
  integrationId: string,
  config: Record<string, any> = {},
): Promise<void> {
  const col = await integrationsCol(tenantId);
  const now = new Date();

  await col.updateOne(
    { integrationId },
    {
      $set: {
        tenantId,       // kept for debuggability
        integrationId,
        config,
        lastSyncAt: null,
        updatedAt: now,
      },
      $setOnInsert: { connectedAt: now },
    },
    { upsert: true },
  );
}

/**
 * Higher-level wrapper around markConnected. Use this from connect handlers
 * (server.ts, agentic-login extractors, OAuth callbacks) instead of calling
 * markConnected directly.
 *
 * Steps:
 *   1. markConnected — record the integration on the tenant
 *   2. provisionAgents — (re)create per-tenant agent configs based on the
 *      now-current set of connected integrations. This is what makes a new
 *      agent appear in the sidebar the moment a user finishes connecting
 *      an integration (post-onboarding too — the previous code only ran
 *      provisionAgents on /api/onboarding/complete).
 *
 * provisionAgents is idempotent (saveAgentConfigs upserts), so calling
 * this on every connect is safe.
 */
export async function connectIntegration(
  tenantId: string,
  integrationId: string,
  config: Record<string, any> = {},
): Promise<void> {
  // Two writes for two sources of truth that the codebase historically kept
  // separately:
  //   1. per-tenant `connected_integrations` collection (markConnected) —
  //      what the marketplace API + getMarketplaceView reads
  //   2. system-DB Person.connectedIntegrations array (addConnectedIntegration)
  //      — what provisionAgents reads to decide which agents to create
  // Without both, agents don't appear when an integration connects via the
  // wizard (markConnected fires but addConnectedIntegration doesn't), which
  // was the actual bug behind "I connected calendar but no agent appeared".
  await markConnected(tenantId, integrationId, config);
  // Lazy imports keep the module-load graph clean (provisioner / tenant
  // can grow dependencies without making registry.ts pull them in
  // transitively).
  const [{ provisionAgents }, { getTenant, addConnectedIntegration }] = await Promise.all([
    import('../agents/provisioner.js'),
    import('../core/tenant.js'),
  ]);
  await addConnectedIntegration(tenantId, integrationId);
  const tenant = await getTenant(tenantId);
  if (tenant) {
    try { await provisionAgents(tenant); }
    catch (err: any) { console.error('[connectIntegration] provisionAgents failed:', err?.message ?? err); }
  }
}

export async function markDisconnected(tenantId: string, integrationId: string): Promise<void> {
  const col = await integrationsCol(tenantId);
  await col.deleteOne({ integrationId });
}


export async function isIntegrationConnected(
  tenantId: string,
  integrationId: string,
): Promise<boolean> {
  const col = await integrationsCol(tenantId);
  const count = await col.countDocuments({ integrationId });
  return count > 0;
}

// ---------------------------------------------------------------------------
// Marketplace view — catalog + connected status for a tenant
// ---------------------------------------------------------------------------

export interface MarketplaceIntegrationView extends IntegrationMeta {
  connected: boolean;
  /** For email integrations: the per-tenant inboxes attached. */
  accounts?: Array<Pick<EmailAccount, 'accountId' | 'address' | 'isConnected' | 'lastSyncAt' | 'needsReauth' | 'reauthReason'>>;
  /** Rolled up from accounts — any inbox in reauth state flags the card. */
  needsReauth?: boolean;
}

// Note: getMarketplaceView already spreads ...meta, so guidance/docsUrl/
// tags/countryHint/onboardingComplexity all pass through to the client.

export async function getMarketplaceView(
  tenantId: string,
): Promise<MarketplaceIntegrationView[]> {
  const connected = await getConnectedIntegrations(tenantId);
  const connectedIds = new Set(connected.map((c) => c.integrationId));

  // Email accounts split by provider for the email integrations
  const accounts = await listAccountsByTenant(tenantId);
  const accountsByProvider = new Map<string, typeof accounts>();
  for (const a of accounts) {
    const list = accountsByProvider.get(a.provider) ?? [];
    list.push(a);
    accountsByProvider.set(a.provider, list);
  }

  // Sort the catalog before mapping so featured integrations always
  // appear first in the API response — that way even a stale frontend
  // (cached app.js, third-party consumer of the same endpoint) still
  // gets the right top-of-pane order. Within "featured" and "rest"
  // buckets we preserve catalog declaration order as the tiebreaker.
  const ordered = [
    ...INTEGRATION_CATALOG.filter(m => m.featured),
    ...INTEGRATION_CATALOG.filter(m => !m.featured),
  ];

  return ordered.map<MarketplaceIntegrationView>((meta) => {
    const providerAccounts = accountsByProvider.get(meta.id);
    if (providerAccounts && providerAccounts.length > 0) {
      const liveAccounts = providerAccounts.filter(a => a.isConnected);
      const anyNeedsReauth = liveAccounts.some(a => a.needsReauth);
      return {
        ...meta,
        connected: liveAccounts.length > 0,
        ...(liveAccounts.length > 0 ? {
          accounts: liveAccounts.map(a => ({
            accountId:    a.accountId,
            address:      a.address,
            isConnected:  a.isConnected,
            lastSyncAt:   a.lastSyncAt,
            ...(a.needsReauth ? { needsReauth: true, reauthReason: a.reauthReason } : {}),
          })),
          ...(anyNeedsReauth ? { needsReauth: true } : {}),
        } : {}),
      };
    }
    return {
      ...meta,
      connected: connectedIds.has(meta.id),
    };
  });
}
