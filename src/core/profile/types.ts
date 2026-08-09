/**
 * Consolidated user profile — single MongoDB document per tenant that
 * aggregates every dimension Sede knows about the user.
 *
 * The FalkorDB tenant graph (db_<tenantId>) stores the relational graph
 * with provenance edges (who knows what, from where, when). This profile
 * doc stores the denormalised snapshot that any agent can read in one
 * `findOne()` to get the user's full situation. Each LangGraph that runs
 * an inference or download has a `persist_to_profile` step that updates
 * its dimension via $set on a specific path.
 *
 * Collection: `user_profiles` in the system DB (one doc per tenant — keyed
 * by tenantId, not per-tenant DB). Lives alongside `persons`.
 */

export interface UserProfileIdentity {
  nif?:          string;
  fullName?:     string;
  primaryEmail?: string;
  certIdentity?: {
    issuerCN?:   string;
    notBefore?:  Date;
    notAfter?:   Date;
    certSerial?: string;
  };
}

export interface UserProfileFiscal {
  /**
   * Active regime — only ever set by:
   *   1. AEAT datos censales (authoritative — set via AEAT download graph)
   *   2. confirm_tax_regime tool (user-confirmed)
   * Never inferred from heuristics. Absence means "unconfirmed" — surface
   * the regime-confirmation prompt to the user.
   */
  regime?:           'beckham' | 'standard-irpf' | 'autonomo-irpf-general' | 'sociedad' | 'irnr' | 'unknown';
  /** Timestamp the regime was set by an authoritative source or the user. */
  regimeConfirmedAt?: Date;
  /** Whether the regime came from AEAT (authoritative) vs user-confirmed. */
  regimeSource?:     'aeat' | 'user' | 'unknown';
  /** Latest Beckham eligibility advisor verdict. */
  beckhamVerdict?:   'STRONG-CANDIDATE' | 'LIKELY-CANDIDATE' | 'WEAK-CANDIDATE' | 'NOT-A-CANDIDATE' | 'INSUFFICIENT-DATA';
  beckhamConfidence?:'high' | 'medium' | 'low' | 'unknown';
  sixYearClock?: {
    yearOfSix:    number;
    electionYear: number;
    finalYear:    number;
    status:       'pre-election' | 'active' | 'final-year' | 'expired';
  };
  /** Confirmed filer kinds — authoritative or user-confirmed only. Never heuristic. */
  filerKinds?:       string[];
  /** Heuristic filer-kind candidates — eligibility shapes that need user confirmation. */
  candidateFilerKinds?: string[];
  /** Active modelo filings with their next due dates. */
  applicableModelos?: Array<{
    code:           string;
    title:          string;
    nextDue:        string | null;   // YYYY-MM-DD
    daysUntilNext:  number | null;
    recurrenceLabel: string;
  }>;
  /** Candidate modelos — surfaced as "consider electing/filing" suggestions. */
  candidateModelos?: Array<{
    code:           string;
    title:          string;
    nextDue:        string | null;
    daysUntilNext:  number | null;
    recurrenceLabel: string;
  }>;
  /** Share of revenue that is non-EUR/foreign-customer (0..1). */
  foreignSourcePct?: number;
  /**
   * Share of EUR invoice revenue whose description states a retención (0..1),
   * with the revenue it was computed over.
   *
   * This exists for one decision: an autónomo in a PROFESSIONAL activity whose
   * income is at least 70% subject to retención does not file Modelo 130 at
   * all. It is a heuristic read of invoice wording, not a determination — Sede
   * cannot tell a professional activity from a business one without the IAE
   * section — so consumers must present it as something to check, never as an
   * exemption granted. Absent means not computed, which is not the same as 0.
   */
  retainedIncomePct?:   number;
  retainedIncomeBaseEur?: number;
  /** One-line summary of the fiscal posture — what the user is, tax-wise. */
  summary?:          string;
  /** Most recent Modelo 303 what-if run summary. */
  lastModelo303?: {
    year:              number;
    quarter:           1 | 2 | 3 | 4;
    computedAt:        Date;
    baselineNet:       number | null;
    bestNet:           number | null;
    bestScenarioId:    string | null;
    savingsVsBaseline: number | null;
    scenarioCount:     number;
  };
}

export interface UserProfileSources {
  holded?: {
    connected:        boolean;
    txnCount:         number;
    eurRevenue:       number;
    foreignFxRevenue: Array<{ currency: string; total: number }>;
    customerCountries: Array<{ country: string; count: number; revenueEur: number }>;
    earliestActivity?: string;   // YYYY-MM-DD
    lastIngestAt?:     Date;
  };
  aeat?: {
    connected:           boolean;
    lastFetchAt?:        Date;
    filingsCount?:       number;
    notificationsCount?: number;
    datosFiscalesYears?: number[];
    // Identity + regime, from datos censales
    fiscalAddress?:      string;
    /** From censo datos identificativos. Residency-relevant, not just fiscal. */
    nationality?:        string;
    iaeEpigrafes?:       string[];
    altaDate?:           string;
    regime?:             string;        // IRPF general / Beckham / IRNR / IS
    // Debts
    deudasClean?:        boolean;
    totalDebtEur?:       string;
    hasAplazamiento?:    boolean;
    // Expedientes
    expedientesTotal?:   number;
    expedientesOpen?:    number;
    // VIES
    viesActive?:         boolean;
    // Docs pendientes firma
    docsPendientesCount?: number;
    // Avales
    avalesCount?:        number;
  };
  dehu?: {
    connected:    boolean;
    lastFetchAt?: Date;
    unreadCount?: number;
    totalCount?:  number;
  };
  segsocial?: {
    connected:    boolean;
    lastFetchAt?: Date;
    lastError?:   string;
    nuss?:        string;
    regime?:      string;
    /**
     * The base actually being paid on, in euros, as read from TGSS. ABSENT
     * means not read — never 0. The whole point of the field is to answer
     * "is my base right for what I earn", and a zero would answer it wrongly.
     */
    contributionBaseEur?:  number;
    contributionBaseAsOf?: Date;
  };
  dgt?: {
    connected:    boolean;
    lastFetchAt?: Date;
    vehiclesCount?: number;
    licenseStatus?: string;
  };
  ajuntament?: {
    connected:    boolean;
    lastFetchAt?: Date;
    empadronado?: boolean;
    propertiesCount?: number;
  };
  email?: {
    providers:    string[];
    accountCount: number;
  };
}

export interface UserProfileActivity {
  taxQueriesCount?:       number;
  lastTaxQueryAt?:        Date;
  lastBeckhamRefreshAt?:  Date;
  lastCalendarioRefreshAt?: Date;
  lastAeatFetchAt?:       Date;
}

export interface UserProfile {
  tenantId:  string;
  identity:  UserProfileIdentity;
  fiscal:    UserProfileFiscal;
  sources:   UserProfileSources;
  activity:  UserProfileActivity;
  createdAt: Date;
  updatedAt: Date;
}

/** Dimensions that an updater can target. Each maps 1:1 to a top-level field. */
export type ProfileDimension = 'identity' | 'fiscal' | 'sources' | 'activity';
