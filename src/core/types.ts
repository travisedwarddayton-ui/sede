export type OnboardingStatus = 'new' | 'org_setup' | 'integrating' | 'active';

export interface Person {
  tenantId: string;        // UUID — PK, = FalkorDB db suffix
  personId: string;        // For provider='cert': Spanish NIF. For legacy 'google'/'microsoft': OAuth sub.
  name: string;
  primaryEmail: string;
  provider: 'cert' | 'google' | 'microsoft';
  onboardingStatus: OnboardingStatus;
  connectedIntegrations: string[];  // integration IDs
  orgName: string;
  industry: string;
  /**
   * Cert identity captured at login — present for provider='cert'. Persisted
   * so the eligibility dashboard can render issuer / validity without a fresh
   * cert upload. NIF lives on `personId`; this just adds the metadata.
   */
  certIdentity?: {
    fullName?:   string;
    issuerCN?:   string;
    notBefore?:  Date;
    notAfter?:   Date;
    certSerial?: string;
  };
  createdAt: Date;
  updatedAt: Date;
}

export interface EmailAccount {
  tenantId: string;
  accountId: string;       // UUID
  address: string;
  provider: 'gmail' | 'outlook';
  isConnected: boolean;    // false after explicit disconnect (emails retained)
  connectedAt: Date;
  lastSyncAt: Date | null;
  needsReauth?: boolean;   // refresh token failed — user must re-consent
  reauthReason?: string;   // last refresh-failure reason (for display)
}

export interface OAuthToken {
  tenantId: string;
  accountId: string;
  provider: 'gmail' | 'outlook';
  accessToken: string;     // AES-256-GCM encrypted
  refreshToken: string;    // AES-256-GCM encrypted
  expiryDate: number;      // ms timestamp
  updatedAt: Date;
}

export interface ConnectedIntegration {
  tenantId: string;
  integrationId: string;
  connectedAt: Date;
  lastSyncAt: Date | null;
  config: Record<string, any>;  // integration-specific stored config (no secrets)
  /**
   * Tiered-ingest lifecycle (Travis 2026-05-12 directive — per-integration
   * IngestionGraph downloads to Mongo + FalkorDB, agent reads graph).
   *
   *   'pending'        — connected; the IngestionGraph is queued or in-flight
   *                      on its `fetch_aggregates` node. Agent should reply
   *                      "still pulling, top-line in ~20s".
   *   'summary_ready'  — aggregates landed; agent can answer top-line
   *                      questions. Month-batch loop is still backfilling
   *                      older history.
   *   'complete'       — month-batch loop hit an empty batch; full history
   *                      is in the graph. Agent answers anything.
   *   'failed'         — IngestionGraph terminated with a failure; surface
   *                      ingestionError to the user, allow re-trigger.
   * Missing/undefined means the integration was connected before the
   * tiered-ingest architecture landed — treat as 'complete' for legacy
   * compat so existing agents don't all start refusing to answer.
   */
  ingestionStatus?: 'pending' | 'summary_ready' | 'complete' | 'failed';
  ingestionStartedAt?: Date | null;
  ingestionSummaryAt?: Date | null;
  ingestionCompleteAt?: Date | null;
  ingestionError?: string | null;
  /** Bookkeeping for the month-batch loop — last month we successfully
   *  pulled (YYYY-MM). The next batch starts at month-before this. */
  lastIngestedMonth?: string | null;
}

/**
 * System-level registry of every email address attached to any tenant.
 * Used to reject 409 when a user tries to add an inbox that belongs elsewhere.
 * One row per connected address; removed on disconnect (so addresses free up).
 */
export interface EmailAccountRegistryEntry {
  address: string;         // unique PK across the whole system
  tenantId: string;
  accountId: string;
  provider: 'gmail' | 'outlook';
  createdAt: Date;
}

export interface AgentConfig {
  tenantId: string;
  agentId: string;
  name: string;
  icon: string;
  hint: string;
  systemPrompt: string;
  model: string;
  temperature: number;
  maxTurns: number;
  toolIds: string[];
  autoBrief: string | null;
  active: boolean;
  /**
   * Sidebar sort priority. Lower numbers float to the top. When two agents
   * share a sortOrder, name asc is the tie-breaker. Default 100.
   * Sede pins at 1 so it always renders first; everything else stays at
   * default until explicitly reordered.
   */
  sortOrder?: number;
  /**
   * If set, this agent is a workflow sub-agent of another agent. Used by
   * the sidebar to render hierarchy — parents render bold with an
   * expand arrow, children indent underneath. Per Travis's directive
   * 2026-05-18: "under AEAT-Tributaria create sub agents which are the
   * core workflows". Same shape generalises to DGT / Seg Social / etc.
   */
  parentAgentId?: string;
  /**
   * On the specified agent turn (1-indexed), pass `tool_choice: {type: 'any'}`
   * to the Anthropic API so the model MUST call at least one tool that turn
   * instead of writing text. Used to keep Haiku-tier models on rails for
   * structured-output workflows where they tend to narrate when they could
   * call a tool — Holded's CFO-dashboard composition is the canonical case:
   * turn 1 pulls data via holded__* tools, turn 2 MUST call `chart` to
   * compose cards (Haiku otherwise dumps line-by-line arithmetic as text).
   * Omit / null for normal `tool_choice: auto` behaviour on every turn.
   */
  forceToolOnTurn?: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface PersonSession {
  tenantId: string;
  personId: string;
  name: string;
  email: string;        // For cert-auth users this is `${nif}@sede.local` — not a real address.
  picture?: string;     // legacy (OAuth providers); cert-auth sets nothing here.
  nif?: string;         // Spanish tax ID — present for cert-auth users.
  certSerial?: string;  // Active cert's serial number — present for cert-auth users.
}

export type IntegrationCategory =
  | 'email'
  | 'comms'
  | 'pos'
  | 'finance'
  | 'payments'
  | 'banking'
  | 'crm'
  | 'data'
  | 'marketing'
  | 'reviews'
  | 'delivery'
  | 'reservations'
  | 'scheduling'
  | 'docs'
  | 'hr'
  | 'ecommerce';

export type IntegrationAuthType =
  | 'oauth2'
  | 'apikey'
  | 'credentials'
  | 'partner'           // requires off-platform approval before connection is possible
  | 'agent';            // rev-4: integration is owned by a LangGraph agent (stripe-agent, etc.) — see ADR 0001

export type OnboardingComplexity =
  | 'instant'           // user clicks connect and is done (OAuth + personal account)
  | 'oauth-review'      // OAuth but the provider requires app review for production scopes
  | 'partner-approval'  // external approval/contract required (Glovo, WhatsApp BSP, Just Eat)
  | 'cert-install';     // certificate-based (AEAT SII / Verifactu)

export interface IntegrationMeta {
  id:          string;
  name:        string;
  icon:        string;
  description: string;
  authType:    IntegrationAuthType;
  category:    IntegrationCategory;
  comingSoon:  boolean;

  // Added metadata for richer UX + filtering
  onboardingComplexity?: OnboardingComplexity;
  countryHint?:          string;     // ISO-3166 alpha-2, e.g. 'ES' — flagged in UI for SMB relevance
  tags?:                 string[];   // searchable aliases: e.g. Stripe → ['payments','online','subscriptions']
  docsUrl?:              string;     // provider's developer documentation
  /**
   * For `partner` authType (or any integration with complex onboarding),
   * multi-line guidance shown to the user in place of a credential form.
   * Plaintext; the UI wraps each line in a paragraph.
   */
  guidance?:             string;
  /**
   * True for non-OAuth providers that ship an AgenticLoginExtractor
   * (src/core/agentic-login/<id>.ts). The wizard opens a popup → user
   * signs in to the provider directly → agent extracts API credentials.
   * The user never has to know what an API key is.
   */
  agenticLogin?:         boolean;
  /**
   * Manual escape hatch for an integration whose POST /connect route accepts
   * a single `{ apiKey }` body. Set it and the marketplace card renders a key
   * box directly under the Connect button, so a user who already holds a key
   * (or who cannot run the streamed browser login — popup blocked, provider
   * redesign, browserless down) can connect without the agentic flow.
   *
   * The label and helpText are declared per integration because the box is
   * rendered before any request is made, so there is no server response to
   * read them from. Only set this where /connect really does take an apiKey;
   * an integration needing two or more fields belongs in the credential form,
   * not here.
   */
  manualApiKey?: {
    label:     string;
    helpText?: string;
  };
  /**
   * Pin this integration to the top of the marketplace grid. Used for
   * geo/vertical-specific spotlights (e.g. Spanish hospitality POSes for
   * a Spain-focused tenant) without baking ordering into the catalog
   * array order itself.
   */
  featured?:             boolean;
}

export interface Tool {
  name: string;
  description: string;
  input_schema: {
    type: 'object';
    /**
     * Each property is loosely typed because tool schemas legitimately
     * vary — some need `enum` for finite choices (chart.type), some
     * need nested `items`, some only need {type, description}. Tightening
     * this would force casts at the call sites without buying real
     * safety since the schema is consumed by the Anthropic API which
     * validates it independently.
     */
    properties: Record<string, Record<string, any>>;
    required: string[];
  };
}
