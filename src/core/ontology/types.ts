/**
 * Sede personal-tax ontology — single canonical entity model the entire
 * platform writes against. Travis 2026-05-18: prior architecture wrote
 * source-specific bag-of-evidence nodes per LangGraph (:BeckhamSignal,
 * :CalendarioItem, :Modelo303Run, etc.) with no shared semantics. This
 * file defines the unified ontology — every source maps onto these
 * entities + edges, every query traverses them.
 *
 * 14 domains, ~40 entity types, one shared :Source provenance pattern.
 *
 * Naming convention:
 *   • Entity labels: PascalCase singular (Person, IncomeLine, Obligation)
 *   • Edge types:    SCREAMING_SNAKE (HAS_REGIME, EARNED, IN_PERIOD)
 *   • Natural keys:  every entity has a deterministic `id` field used as
 *                    the MERGE key (no surrogate uuid; idempotent).
 *
 * Persistence rules:
 *   • Every persisted entity has (:_)-[:SOURCED_FROM]->(:Source).
 *   • :Person is the singleton root per tenant (id = tenantId).
 *   • Every entity reachable from the root via at least one edge — no
 *     orphan nodes.
 *   • Time-bounded entities (TaxRegime, ResidencePermit, …) use
 *     {fromDate, toDate?} — a null toDate means "currently active".
 */

// ===========================================================================
// 1. Identity, residency, family
// ===========================================================================

export interface PersonNode {
  id:           string;        // = tenantId
  tenantId:     string;
  nif?:         string;        // Spanish tax ID (DNI / NIE / CIF)
  fullName?:    string;
  primaryEmail?: string;
  createdAt:    string;        // ISO
  updatedAt:    string;
}

export interface NationalityNode {
  id:           string;        // = `${tenantId}:nationality:${country}`
  country:      string;        // ISO-3166-1 alpha-2
  primary:      boolean;       // citizenship vs second nationality
}

export interface CivilStatusNode {
  id:           string;        // = `${tenantId}:civil:${kind}:${fromDate}`
  kind:         'soltero' | 'casado' | 'pareja_de_hecho' | 'divorciado' | 'viudo';
  fromDate:     string;        // YYYY-MM-DD
  toDate?:      string;
}

export interface DependentNode {
  id:           string;        // = `${tenantId}:dep:${nifOrSlug}`
  kind:         'child' | 'spouse' | 'ascendant' | 'other';
  fullName?:    string;
  nif?:         string;
  birthDate?:   string;
  dependencyType?: 'fiscal' | 'caregiver' | 'cohabitant';
}

export interface TaxResidencyNode {
  id:           string;        // = `${tenantId}:residency:${country}:${fromDate}`
  country:      string;
  fromDate:     string;
  toDate?:      string;
}

export interface ResidencePermitNode {
  id:           string;        // = `${tenantId}:permit:${number}`
  kind:         'NIE' | 'TIE' | 'Visado-Trabajo' | 'Visado-NomadaDigital' | 'Visado-Estudios' | 'Visado-NoLucrativo' | 'Permanente' | 'Otro';
  number:       string;
  fromDate:     string;
  toDate?:      string;
}

export interface EmpadronamientoNode {
  id:           string;        // = `${tenantId}:empadron:${city}:${since}`
  city:         string;
  addressId?:   string;        // FK to Address.id
  since:        string;
  status:       'current' | 'historical';
}

export interface HealthCardNode {
  id:           string;        // = `${tenantId}:tsi`
  number?:      string;
  region:       string;        // CCAA code (ES-MD / ES-CT / …)
  expires?:     string;
}

// ===========================================================================
// 2. Authentications
// ===========================================================================

export interface CertNode {
  id:           string;        // = certSerial
  serial:       string;
  issuerCN:     string;        // 'AC FNMT Usuarios' etc.
  notBefore:    string;
  notAfter:     string;
}

export interface ClaveCredentialNode {
  id:           string;        // = `${tenantId}:clave:${kind}`
  kind:         'pin' | 'permanente';
  enrolledAt?:  string;
  expires?:     string;
}

export interface CredentialDelegationNode {
  id:           string;        // = `${tenantId}:delegation:${nifAuthorized}`
  authorizedNif: string;
  scope:        string;        // 'aeat-presenta-modelos' | 'dehu-leer-notificaciones' | …
  fromDate:     string;
  toDate?:      string;
}

// ===========================================================================
// 3. Fiscal periods & regimes
// ===========================================================================

export interface FiscalYearNode {
  id:           string;        // = `${tenantId}:fy:${year}`
  year:         number;
}

export interface FiscalQuarterNode {
  id:           string;        // = `${tenantId}:fq:${year}Q${quarter}`
  year:         number;
  quarter:      1 | 2 | 3 | 4;
}

export type RegimeKind =
  | 'beckham'
  | 'standard-irpf'
  | 'autonomo-irpf-general'
  | 'autonomo-modulos'
  | 'sociedad'
  | 'irnr';

export interface TaxRegimeNode {
  id:           string;        // = `${tenantId}:regime:${kind}:${fromDate}`
  kind:         RegimeKind;
  fromDate:     string;
  toDate?:      string;
  /** Whether this regime is currently active for the person. */
  active:       boolean;
  /** Where the regime fact came from — drives display ("confirmed by AEAT" vs "user-confirmed"). */
  confirmation: 'aeat' | 'user' | 'inferred-pending-confirmation';
}

export interface CotizationRegimeNode {
  id:           string;        // = `${tenantId}:cotiz:${kind}:${fromDate}`
  kind:         'RETA' | 'GENERAL' | 'EMPLEADAS_HOGAR' | 'AGRARIO' | 'MAR' | 'ESPECIAL';
  fromDate:     string;
  toDate?:      string;
  baseEur?:     number;        // contribution base
  monthlyEur?:  number;        // current monthly cotization
}

export interface IaeActivityNode {
  id:           string;        // = `${tenantId}:iae:${epigrafe}:${alta}`
  epigrafe:     string;        // e.g. '849.9'
  description?: string;
  alta:         string;        // YYYY-MM-DD
  baja?:        string;
}

export interface VerifactuObligationStateNode {
  id:           string;        // = `${tenantId}:verifactu`
  mandatoryFrom: string;       // YYYY-MM-DD (2026-07-01 for most autónomos)
  mode:         'voluntary' | 'mandatory';
  status:       'not-applicable' | 'pending-onboarding' | 'compliant';
}

// ===========================================================================
// 4. Locations & physical assets
// ===========================================================================

export interface AddressNode {
  id:           string;        // = sha256 short-hash of normalized street+city+country
  kind:         'residential' | 'business' | 'property' | 'mailing';
  street:       string;
  city:         string;
  province?:    string;
  postal?:      string;
  country:      string;        // ISO-3166-1 alpha-2
}

export interface PropertyNode {
  id:           string;        // = catastralRef
  catastralRef: string;
  city:         string;
  kind:         'vivienda_habitual' | 'alquiler' | 'segunda_residencia' | 'local' | 'rural';
  valueEur?:    number;
  acquiredDate?: string;
  disposedDate?: string;
}

export interface VehicleNode {
  id:           string;        // = matrícula
  matricula:    string;
  make?:        string;
  model?:       string;
  year?:        number;
  fuelType?:    string;
  itvExpires?:  string;
  insuranceExpires?: string;
}

export interface DrivingLicenseNode {
  id:           string;        // = `${tenantId}:license`
  type:         string;        // 'B', 'A1', 'C+E' …
  expires:      string;
  points:       number;        // current saldo
}

// ===========================================================================
// 5. Counterparties
// ===========================================================================

export interface CounterpartyNode {
  id:           string;        // = `${tenantId}:cp:${nif | slug}`
  kind:         'client' | 'supplier' | 'employer' | 'bank' | 'insurer' | 'gov_agency' | 'landlord' | 'tenant' | 'broker' | 'family' | 'other';
  nif?:         string;
  name:         string;
  country?:     string;
  vatId?:       string;        // EU VAT for intracom
}

// ===========================================================================
// 6. Economic activity
// ===========================================================================

export type IncomeCategory =
  | 'labor_es'           // Spanish payroll
  | 'labor_foreign'
  | 'autonomo_es'        // Spanish self-employment
  | 'capital_gains_es'
  | 'capital_gains_foreign'
  | 'dividends_es'
  | 'dividends_foreign'
  | 'interest_es'
  | 'interest_foreign'
  | 'rental_es'
  | 'rental_foreign'
  | 'other';

export interface IncomeLineNode {
  id:           string;        // = source-stable id (e.g. holded transactionId)
  date:         string;        // YYYY-MM-DD
  amount:       number;        // in `currency`
  currency:     string;
  baseEur:      number;        // amount converted to EUR at line date
  category:     IncomeCategory;
  ivaRate?:     0 | 4 | 10 | 21;
  ivaEur?:      number;
  retentionEur?: number;
  description?: string;
}

export type ExpenseCategory =
  | 'operating'
  | 'supplies'
  | 'professional_services'
  | 'rent_business'
  | 'utilities'
  | 'telephone'
  | 'travel'
  | 'meals'
  | 'medical'
  | 'education'
  | 'donations'
  | 'pension_contributions'
  | 'mortgage_interest_vivienda_habitual'
  | 'other';

export interface ExpenseLineNode {
  id:           string;
  date:         string;
  amount:       number;
  currency:     string;
  baseEur:      number;
  category:     ExpenseCategory;
  ivaRate?:     0 | 4 | 10 | 21;
  ivaEur?:      number;
  /** Whether the expense is IRPF-deductible. */
  irpfDeductible: boolean;
  /** Whether the IVA is reclaimable on Modelo 303. */
  ivaDeductible:  boolean;
  description?: string;
}

export interface PayrollEntryNode {
  id:           string;        // = `${tenantId}:payroll:${employerNif}:${period}`
  period:       string;        // 'YYYY-MM'
  grossEur:     number;
  retentionsEur: number;
  ssEur:        number;
  netEur:       number;
}

export interface CapitalGainEventNode {
  id:           string;
  assetKind:    'stock' | 'fund' | 'crypto' | 'real_estate' | 'other';
  acquiredDate: string;
  disposedDate: string;
  gainEur:      number;
  taxableEur:   number;
  country:      string;
}

export interface RentalIncomeNode {
  id:           string;        // = `${tenantId}:rental:${propertyId}:${year}`
  year:         number;
  grossEur:     number;
  deductibleExpensesEur: number;
  netEur:       number;
}

// ===========================================================================
// 7. Assets
// ===========================================================================

export interface BankAccountNode {
  id:           string;        // = IBAN
  iban:         string;
  country:      string;
  currency:     string;
  balanceEur?:  number;
  jointHolders?: number;
}

export interface BrokerageAccountNode {
  id:           string;        // = `${provider}:${accountNumberHash}`
  provider:     string;
  country:      string;
  totalValueEur?: number;
}

export interface CryptoHoldingNode {
  id:           string;        // = `${exchange}:${symbol}` or wallet address
  exchange?:    string;
  walletAddress?: string;
  symbol:       string;
  units:        number;
  valueEur?:    number;
}

export interface PensionPlanNode {
  id:           string;
  provider:     string;
  accumulatedEur: number;
  annualContributionEur?: number;
}

export interface LifeInsuranceNode {
  id:           string;
  provider:     string;
  savingsValueEur?: number;
}

export interface ForeignAssetNode {
  id:           string;        // = `${tenantId}:foreignasset:${kind}:${assetRef}`
  kind:         'bank' | 'securities' | 'real_estate' | 'insurance';
  country:      string;
  valueEur:     number;
  /** True if the asset crossed the €50k Modelo 720 threshold in any year. */
  modelo720Flagged: boolean;
}

// ===========================================================================
// 8. Liabilities & debts
// ===========================================================================

export interface MortgageNode {
  id:           string;        // = `${tenantId}:mortgage:${bankNif}:${propertyId}`
  bankNif:      string;
  propertyId:   string;
  balanceEur:   number;
  monthlyEur:   number;
}

export interface LoanNode {
  id:           string;
  bankNif?:     string;
  balanceEur:   number;
  monthlyEur:   number;
  kind?:        'personal' | 'auto' | 'student' | 'other';
}

export interface TaxDebtNode {
  id:           string;        // = `${tenantId}:taxdebt:${modeloCode}:${period}`
  modeloCode:   string;
  period:       string;
  amountEur:    number;
  recargoEur:   number;
  dueDate?:     string;
  status:       'pending' | 'paid' | 'aplazada' | 'apremio';
}

export interface MultaNode {
  id:           string;        // = `${tenantId}:multa:${source}:${expediente}`
  source:       'dgt' | 'ajuntament' | 'policia' | 'otro';
  amountEur:    number;
  date:         string;
  dueDate?:     string;
  status:       'pending' | 'paid' | 'recurrida';
  description?: string;
}

// ===========================================================================
// 9. Obligations — unified across all systems
// ===========================================================================

export type ObligationKind =
  | 'tax_filing'        // Modelo 100, 303, 130, …
  | 'cotization_payment'
  | 'itv'
  | 'license_renewal'   // driving license
  | 'visa_renewal'
  | 'notification_open' // a DEHú notification within 10-day clock
  | 'ibi'
  | 'vado'
  | 'tasa_basuras'
  | 'other';

export interface ObligationNode {
  id:           string;        // = `${tenantId}:obl:${kind}:${code}:${period}`
  kind:         ObligationKind;
  code:         string;        // '303', '149', 'license', 'visa', 'ibi:catastralRef', …
  period?:      string;        // '2026Q2', '2026', or null for one-shot
  dueDate:      string;
  severity:     'soft' | 'warn' | 'bad';
  status:       'pending' | 'fulfilled' | 'overdue' | 'cancelled';
  /** Grounding grade — whether inclusion is confirmed or candidate-only. */
  inclusionGrade: 'confirmed' | 'candidate';
}

// ===========================================================================
// 10. Filings & records
// ===========================================================================

export interface FilingNode {
  id:           string;        // = `${tenantId}:filing:${modeloCode}:${period}`
  modeloCode:   string;
  period:       string;
  presentedAt:  string;
  csvAcuse:     string;
  amountEur?:   number;
  paidAt?:      string;
}

export interface CotizationPaymentNode {
  id:           string;
  period:       string;        // YYYY-MM
  amountEur:    number;
  paidAt?:      string;
}

export interface VidaLaboralEntryNode {
  id:           string;
  employerNif:  string;
  regime:       string;
  fromDate:     string;
  toDate?:      string;
}

export interface ItvRecordNode {
  id:           string;
  vehicleId:    string;
  date:         string;
  result:       'favorable' | 'desfavorable' | 'negativa';
  expires?:     string;
}

export interface VisaRenewalNode {
  id:           string;
  permitId:     string;
  filedAt:      string;
  granted:      boolean;
  newToDate?:   string;
}

// ===========================================================================
// 11. Notifications — unified inbox
// ===========================================================================

export interface NotificationNode {
  id:           string;        // = `${tenantId}:notif:${source}:${externalId}`
  source:       'dehu' | 'aeat' | 'segsocial' | 'dgt' | 'ajuntament' | 'extranjeria' | 'email';
  date:         string;
  subject:      string;
  status:       'unread' | 'read' | 'expired';
  deadline?:    string;        // legal-clock end (DEHú 10-day, etc.)
  bodySnippet?: string;
}

// ===========================================================================
// 12. Mobility (residency tests)
// ===========================================================================

export interface TravelLogNode {
  id:           string;
  country:      string;
  enteredAt:    string;
  leftAt?:      string;
  source:       'cert_stamp' | 'flight_email' | 'user';
}

// ===========================================================================
// 13. Inference & decisions
// ===========================================================================

export interface EligibilitySignalNode {
  id:           string;        // = `${tenantId}:elig:${regime}:${signalCode}`
  regime:       RegimeKind;
  signalCode:   string;
  status:       'eligible-strong' | 'eligible-likely' | 'mixed' | 'incompatible' | 'unknown';
  confidence:   'high' | 'medium' | 'low' | 'unknown';
  finding:      string;
}

export interface ScenarioNode {
  id:           string;        // = `${tenantId}:scn:${modeloCode}:${period}:${slug}`
  modeloCode:   string;
  period:       string;
  name:         string;
  netTaxEur:    number;
  feasible:     boolean;
}

export interface PlanNode {
  id:           string;        // = `${tenantId}:plan:${slug}`
  kind:         'file_modelo' | 'pay_debt' | 'renew_permit' | 'gather_evidence' | 'confirm_regime' | 'other';
  action:       string;
  deadline?:    string;
  status:       'surfaced' | 'done' | 'dismissed' | 'snoozed';
}

// ===========================================================================
// 13b. Spain Tax KB shadow refs — bridge from per-tenant graph to the
//      shared corpus on 192.168.1.50:6390. Each KbRuleRef is a thin shadow
//      node in the per-tenant graph that captures (corpus, kbId, label,
//      title) so the user's facts can cite their canonical rule basis.
//      The full content stays in the shared corpus; the ref is the link.
// ===========================================================================

export interface KbRuleRefNode {
  id:           string;        // = `${tenantId}:kbref:${corpus}:${kbId}`
  corpus:       'spain_tax_corpus' | string;
  kbId:         string;
  label:        string;        // 'Modelo' / 'Articulo' / 'Regime' / …
  title:        string;
  /** Short snippet captured for offline display when KB is unreachable. */
  snippet?:     string;
}

// ===========================================================================
// 14. Provenance — on every persisted entity
// ===========================================================================

export type SourceKind =
  | 'cert'
  | 'user-confirmation'
  | 'aeat-download'
  | 'aeat-census'
  | 'aeat-borrador'
  | 'holded-mcp'
  | 'dehu'
  | 'seg-social'
  | 'dgt'
  | 'ajuntament'
  | 'extranjeria'
  | 'email'
  | 'bank'
  | 'broker'
  | 'tax-kb'
  | 'inferred';

export interface SourceNode {
  id:           string;        // = `${tenantId}:src:${kind}:${snapshotId}`
  kind:         SourceKind;
  snapshotId:   string;        // sha256 short-hash of the source payload
  fetchedAt:    string;
  certUsed?:    string;
  ok:           boolean;
  error?:       string;
}

// ===========================================================================
// Edge type registry — every relationship we use
// ===========================================================================

export const EDGES = {
  // Identity
  HAS_NATIONALITY:        'HAS_NATIONALITY',
  HAS_CIVIL_STATUS:       'HAS_CIVIL_STATUS',
  HAS_DEPENDENT:          'HAS_DEPENDENT',
  HAS_RESIDENCY:          'HAS_RESIDENCY',
  HAS_PERMIT:             'HAS_PERMIT',
  EMPADRONADO_AT:         'EMPADRONADO_AT',
  HOLDS_HEALTH_CARD:      'HOLDS_HEALTH_CARD',

  // Auth
  HOLDS_CERT:             'HOLDS_CERT',
  HOLDS_CLAVE:            'HOLDS_CLAVE',
  DELEGATED_TO:           'DELEGATED_TO',

  // Time
  ACTIVE_IN:              'ACTIVE_IN',
  HAS_QUARTER:            'HAS_QUARTER',

  // Regime
  HAS_REGIME:             'HAS_REGIME',
  HAS_COTIZATION:         'HAS_COTIZATION',
  HAS_IAE_ACTIVITY:       'HAS_IAE_ACTIVITY',
  HAS_VERIFACTU_STATE:    'HAS_VERIFACTU_STATE',

  // Location
  RESIDES_AT:             'RESIDES_AT',
  WORKS_AT:               'WORKS_AT',
  OWNS_PROPERTY:          'OWNS_PROPERTY',
  OWNS_VEHICLE:           'OWNS_VEHICLE',
  HOLDS_LICENSE:          'HOLDS_LICENSE',
  AT_ADDRESS:             'AT_ADDRESS',

  // Counterparty
  TRANSACTS_WITH:         'TRANSACTS_WITH',
  EMPLOYED_BY:            'EMPLOYED_BY',

  // Economic flows
  EARNED:                 'EARNED',
  SPENT:                  'SPENT',
  RECEIVED_FROM:          'RECEIVED_FROM',
  PAID_TO:                'PAID_TO',
  IN_PERIOD:              'IN_PERIOD',
  PAYROLL_OF:             'PAYROLL_OF',
  GAIN_ON:                'GAIN_ON',
  RENTAL_OF:              'RENTAL_OF',

  // Assets
  HOLDS_ACCOUNT:          'HOLDS_ACCOUNT',
  HOLDS_BROKERAGE:        'HOLDS_BROKERAGE',
  HOLDS_CRYPTO:           'HOLDS_CRYPTO',
  HOLDS_PENSION:          'HOLDS_PENSION',
  HOLDS_INSURANCE:        'HOLDS_INSURANCE',
  HOLDS_FOREIGN_ASSET:    'HOLDS_FOREIGN_ASSET',

  // Liabilities
  OWES_MORTGAGE:          'OWES_MORTGAGE',
  OWES_LOAN:              'OWES_LOAN',
  OWES_TAX_DEBT:          'OWES_TAX_DEBT',
  OWES_MULTA:             'OWES_MULTA',

  // Obligations
  HAS_OBLIGATION:         'HAS_OBLIGATION',
  REQUIRES_DATA_FROM:     'REQUIRES_DATA_FROM',
  APPLIES_BECAUSE_OF:     'APPLIES_BECAUSE_OF',

  // Filings
  FULFILLS:               'FULFILLS',
  GENERATED_BY_SCENARIO:  'GENERATED_BY_SCENARIO',
  PAID_COTIZATION:        'PAID_COTIZATION',
  VIDA_LABORAL_OF:        'VIDA_LABORAL_OF',
  ITV_OF:                 'ITV_OF',
  RENEWS_PERMIT:          'RENEWS_PERMIT',

  // Notifications
  RECEIVED_NOTIFICATION:  'RECEIVED_NOTIFICATION',
  RELATES_TO:             'RELATES_TO',

  // Mobility
  TRAVELED:               'TRAVELED',

  // Inference
  CONCERNS_REGIME:        'CONCERNS_REGIME',
  VARIES_OBLIGATION:      'VARIES_OBLIGATION',
  PLAN_TARGETS:           'PLAN_TARGETS',

  // Spain Tax KB bridge — every load-bearing user fact links to its canonical rule
  DEFINED_BY:             'DEFINED_BY',
  CITED_BY:               'CITED_BY',
  GROUNDED_IN:            'GROUNDED_IN',

  // Provenance — on every node
  SOURCED_FROM:           'SOURCED_FROM',
} as const;

export type EdgeType = (typeof EDGES)[keyof typeof EDGES];

// ===========================================================================
// Labels registry — every entity label we use (for index init + reader allow-list)
// ===========================================================================

export const LABELS = {
  // Identity
  Person:                  'Person',
  Nationality:             'Nationality',
  CivilStatus:             'CivilStatus',
  Dependent:               'Dependent',
  TaxResidency:            'TaxResidency',
  ResidencePermit:         'ResidencePermit',
  Empadronamiento:         'Empadronamiento',
  HealthCard:              'HealthCard',
  // Auth
  Cert:                    'Cert',
  ClaveCredential:         'ClaveCredential',
  CredentialDelegation:    'CredentialDelegation',
  // Time
  FiscalYear:              'FiscalYear',
  FiscalQuarter:           'FiscalQuarter',
  // Regime
  TaxRegime:               'TaxRegime',
  CotizationRegime:        'CotizationRegime',
  IaeActivity:             'IaeActivity',
  VerifactuObligationState:'VerifactuObligationState',
  // Location
  Address:                 'Address',
  Property:                'Property',
  Vehicle:                 'Vehicle',
  DrivingLicense:          'DrivingLicense',
  // Counterparty
  Counterparty:            'Counterparty',
  // Economic
  IncomeLine:              'IncomeLine',
  ExpenseLine:             'ExpenseLine',
  PayrollEntry:            'PayrollEntry',
  CapitalGainEvent:        'CapitalGainEvent',
  RentalIncome:            'RentalIncome',
  // Assets
  BankAccount:             'BankAccount',
  BrokerageAccount:        'BrokerageAccount',
  CryptoHolding:           'CryptoHolding',
  PensionPlan:             'PensionPlan',
  LifeInsurance:           'LifeInsurance',
  ForeignAsset:            'ForeignAsset',
  // Liabilities
  Mortgage:                'Mortgage',
  Loan:                    'Loan',
  TaxDebt:                 'TaxDebt',
  Multa:                   'Multa',
  // Obligations
  Obligation:              'Obligation',
  // Filings
  Filing:                  'Filing',
  CotizationPayment:       'CotizationPayment',
  VidaLaboralEntry:        'VidaLaboralEntry',
  ItvRecord:               'ItvRecord',
  VisaRenewal:             'VisaRenewal',
  // Notifications
  Notification:            'Notification',
  // Mobility
  TravelLog:               'TravelLog',
  // Inference
  EligibilitySignal:       'EligibilitySignal',
  Scenario:                'Scenario',
  Plan:                    'Plan',
  // Spain Tax KB bridge
  KbRuleRef:               'KbRuleRef',
  // Provenance
  Source:                  'Source',
} as const;

export type EntityLabel = (typeof LABELS)[keyof typeof LABELS];

/** All entities indexed by `id` for fast MERGE — the natural-key for every type. */
export const ENTITY_IDS: Record<EntityLabel, 'id'> = Object.fromEntries(
  Object.values(LABELS).map((l) => [l, 'id' as const]),
) as Record<EntityLabel, 'id'>;
