/**
 * AEAT Calendario del Contribuyente — canonical catalog.
 *
 * Every Spanish tax form (modelo) the platform tracks, with:
 *   • title          — short display name
 *   • description    — what the form is, why it exists, who AEAT collects it from
 *   • requirements   — what the filer needs to gather to actually submit it
 *   • windows        — when in a year it must be filed (recurrence + dates)
 *   • appliesWhen    — deterministic predicate against the tenant's inferred
 *                      profile (employed / autonomo / beckham / has-rentals /
 *                      etc.) — keep this in code, NOT in the LLM prompt, so
 *                      every user gets the same applicability decision.
 *   • penaltyNote    — one-line tip about what happens if missed.
 *   • kbAnchor       — search term to fetch the canonical Spanish corpus
 *                      record (e.g. the BOE Orden establishing the form).
 *
 * Sources: AEAT "Calendario del Contribuyente 2025" + the BOE Orden HFP/115/2023
 * for Modelo 151. Dates use the standard windows; AEAT shifts some by a day
 * when the deadline falls on a weekend — the front-end shifts accordingly.
 */

export type Recurrence =
  /**
   * `dueDayByMonth` overrides `dueDayOfMonth` for named months. It exists for
   * one real asymmetry: Q4 of 303 and 130 closes on 30 January, ten days after
   * every other quarterly close, while 111 and 115 really do close on the 20th
   * of January. A single dueDayOfMonth could not express that, so anything
   * driven off this catalog was wrong by ten days for the two modelos almost
   * every autónomo files.
   */
  | { type: 'quarterly';   dueMonths: number[]; dueDayOfMonth: number; dueDayByMonth?: Record<number, number> }  // months are 1..12, day-of-month
  | { type: 'monthly';     dueDayOfMonth: number }
  | { type: 'annual';      dueMonth: number; dueDayOfMonth: number; windowStartMonth?: number; windowStartDay?: number }
  | { type: 'annual-range';windowStartMonth: number; windowStartDay: number; dueMonth: number; dueDayOfMonth: number };

/**
 * `withholds-irpf` and `pays-business-rent` are CONDITIONS, not identities.
 * They exist because 111/190 and 115/180 are not obligations of being an
 * autónomo: you file 111 only if you actually withhold IRPF on what you pay,
 * and 115 only if you pay rent on business premises. Keying them to
 * 'autonomo' told every solo trader with no employees and no office that they
 * had four filings they do not have, which is worse than saying nothing.
 *
 * Nothing infers these two yet, so those modelos currently surface for nobody.
 * That is the fail-closed direction and it is recorded as an open gap in
 * docs/INFORMATION_NEEDS.md rather than papered over.
 */
export type FilerKind = 'autonomo' | 'employee' | 'beckham' | 'sociedad' | 'has-rentals' | 'has-foreign-assets' | 'has-eu-intracom' | 'withholds-irpf' | 'pays-business-rent';

export interface CatalogEntry {
  code:        string;        // e.g. "303", "130", "100", "151"
  title:       string;
  description: string;
  requirements: string[];
  recurrence:  Recurrence;
  appliesWhen: FilerKind[];   // entry shows up if ANY of these is true for the tenant
  penaltyNote: string;
  kbAnchor:    string;
}

export const CALENDAR_CATALOG: CatalogEntry[] = [
  // ── Quarterly autónomo VAT ───────────────────────────────────────────────
  {
    code:        '303',
    title:       'Modelo 303 — IVA trimestral',
    description: 'Autoliquidación trimestral del IVA. Declara el IVA repercutido a clientes y el IVA soportado en gastos del trimestre. Aplica a todo autónomo o sociedad que realiza actividades sujetas a IVA en España.',
    requirements: [
      'Facturas emitidas del trimestre con IVA repercutido',
      'Facturas recibidas del trimestre con IVA soportado deducible',
      'Libros registro de facturas emitidas y recibidas',
      'Certificado digital o Cl@ve PIN para presentar telemáticamente',
    ],
    recurrence:  { type: 'quarterly', dueMonths: [4, 7, 10, 1], dueDayOfMonth: 20, dueDayByMonth: { 1: 30 } },
    appliesWhen: ['autonomo', 'sociedad', 'has-rentals'],
    penaltyNote: 'Recargo del 1% más 1% adicional por cada mes de retraso (hasta 12 meses) si presentas voluntariamente sin requerimiento. Con requerimiento, sanción del 50-150%.',
    kbAnchor:    'Modelo 303',
  },
  {
    code:        '130',
    title:       'Modelo 130 — IRPF fraccionado trimestral',
    description: 'Pago fraccionado del IRPF para autónomos en estimación directa. Adelanta el 20% del beneficio del trimestre. NO aplica a contribuyentes Beckham (que usan Modelo 151) ni a empleados por cuenta ajena (retenidos en nómina).',
    requirements: [
      'Ingresos del trimestre (cobrados/devengados según criterio)',
      'Gastos deducibles del trimestre',
      'Retenciones soportadas en facturas emitidas',
      'Pagos fraccionados anteriores del año en curso',
    ],
    recurrence:  { type: 'quarterly', dueMonths: [4, 7, 10, 1], dueDayOfMonth: 20, dueDayByMonth: { 1: 30 } },
    appliesWhen: ['autonomo'],
    penaltyNote: 'Mismo régimen de recargos que Modelo 303. Beckham filers que pagan 130 por error: se considera renuncia tácita al régimen especial.',
    kbAnchor:    'Modelo 130',
  },
  {
    code:        '111',
    title:       'Modelo 111 — Retenciones trabajo/profesionales',
    description: 'Ingreso de las retenciones de IRPF practicadas a trabajadores o profesionales por cuenta ajena. Solo aplica si el autónomo o empresa retiene IRPF en pagos (ej: contrata a otro profesional con factura con retención).',
    requirements: [
      'Lista de pagos del trimestre con retención de IRPF',
      'Importe total retenido',
    ],
    recurrence:  { type: 'quarterly', dueMonths: [4, 7, 10, 1], dueDayOfMonth: 20 },
    appliesWhen: ['withholds-irpf'],
    penaltyNote: 'Las retenciones son dinero de terceros — sanción agravada por no ingresarlas (75-150%).',
    kbAnchor:    'Modelo 111',
  },
  {
    code:        '115',
    title:       'Modelo 115 — Retenciones alquileres',
    description: 'Ingreso de las retenciones de IRPF practicadas en el pago de alquileres de locales/oficinas. Aplica si el autónomo paga renta por local de negocio.',
    requirements: [
      'Importe del alquiler del trimestre',
      'Retención del 19% practicada (o 24% si arrendador no residente)',
    ],
    recurrence:  { type: 'quarterly', dueMonths: [4, 7, 10, 1], dueDayOfMonth: 20 },
    appliesWhen: ['pays-business-rent'],
    penaltyNote: 'Igual que Modelo 111 — dinero retenido a terceros, sanción agravada.',
    kbAnchor:    'Modelo 115',
  },
  {
    code:        '349',
    title:       'Modelo 349 — Operaciones intracomunitarias',
    description: 'Declaración de operaciones intracomunitarias (ventas/compras a empresas de otros países UE con NIF-IVA). Inversión del sujeto pasivo — la factura va sin IVA.',
    requirements: [
      'Listado de clientes y proveedores UE con NIF-IVA validado en VIES',
      'Importes totales por contraparte y trimestre',
    ],
    recurrence:  { type: 'quarterly', dueMonths: [4, 7, 10, 1], dueDayOfMonth: 20 },
    appliesWhen: ['has-eu-intracom'],
    penaltyNote: 'Sanción fija de 20€ por cada dato omitido o erróneo, mínimo 300€.',
    kbAnchor:    'Modelo 349',
  },

  // ── Annual ───────────────────────────────────────────────────────────────
  {
    code:        '390',
    title:       'Modelo 390 — Resumen anual del IVA',
    description: 'Resumen agregado de todas las autoliquidaciones de IVA (Modelo 303) del año natural. NO supone pago — es declarativo. Algunos autónomos quedan exonerados si presentan los SII.',
    requirements: [
      'Los 4 trimestres del Modelo 303 ya presentados',
      'Totales anuales de IVA repercutido y soportado',
      'Volumen de operaciones por tipo (interior, intracomunitario, exportación)',
    ],
    recurrence:  { type: 'annual', dueMonth: 1, dueDayOfMonth: 30, windowStartMonth: 1, windowStartDay: 1 },
    appliesWhen: ['autonomo', 'sociedad'],
    penaltyNote: 'Sanción fija de 150-300€ por presentación fuera de plazo sin requerimiento.',
    kbAnchor:    'Modelo 390',
  },
  {
    code:        '190',
    title:       'Modelo 190 — Resumen anual retenciones trabajo/profesionales',
    description: 'Resumen anual agregado de las retenciones declaradas trimestralmente vía Modelo 111. Por trabajador/profesional, con NIF y total retenido en el año.',
    requirements: [
      'Datos identificativos completos de cada retenido (NIF, nombre, apellidos)',
      'Importes íntegros y retenciones del año',
      'Clave de percepción aplicable',
    ],
    recurrence:  { type: 'annual', dueMonth: 1, dueDayOfMonth: 31 },
    appliesWhen: ['withholds-irpf'],
    penaltyNote: 'Sanciones similares al Modelo 390 — 20€ por dato erróneo, mínimo 300€.',
    kbAnchor:    'Modelo 190',
  },
  {
    code:        '180',
    title:       'Modelo 180 — Resumen anual retenciones alquileres',
    description: 'Resumen anual agregado de las retenciones del Modelo 115 (alquiler de locales). Identifica al arrendador y los importes anuales.',
    requirements: [
      'NIF y datos del arrendador',
      'Referencia catastral del inmueble',
      'Importe anual del alquiler y retención total',
    ],
    recurrence:  { type: 'annual', dueMonth: 1, dueDayOfMonth: 31 },
    appliesWhen: ['pays-business-rent'],
    penaltyNote: 'Similar al 190 — sanciones por dato erróneo u omisión.',
    kbAnchor:    'Modelo 180',
  },
  {
    code:        '347',
    title:       'Modelo 347 — Operaciones con terceros > €3.005',
    description: 'Declaración informativa de operaciones con clientes/proveedores cuyo importe anual supera 3.005,06€. Aplica a autónomos y sociedades en operaciones internas españolas. NO incluye operaciones ya declaradas en Modelo 349 (intracomunitarias) ni Modelo 415 (Canarias).',
    requirements: [
      'Listado de contrapartes con NIF español',
      'Importes por trimestre y contraparte',
      'Distinguir operaciones a cobrar de operaciones a pagar',
    ],
    recurrence:  { type: 'annual', dueMonth: 2, dueDayOfMonth: 28 },
    appliesWhen: ['autonomo', 'sociedad'],
    penaltyNote: 'Sanciones por dato erróneo — 0,5% del importe omitido, mínimo 300€.',
    kbAnchor:    'Modelo 347',
  },
  {
    code:        '720',
    title:       'Modelo 720 — Bienes y derechos en el extranjero',
    description: 'Declaración informativa de bienes en el extranjero superiores a 50.000€ por categoría: (1) cuentas bancarias, (2) valores/seguros/depósitos, (3) inmuebles. Beckham NO exime de presentar el 720.',
    requirements: [
      'Saldos a 31-dic y saldo medio del último trimestre de cada cuenta bancaria > 50k€',
      'Valor de adquisición/cotización de cada activo financiero > 50k€',
      'Datos catastrales o equivalentes de cada inmueble > 50k€',
    ],
    recurrence:  { type: 'annual', dueMonth: 3, dueDayOfMonth: 31, windowStartMonth: 1, windowStartDay: 1 },
    appliesWhen: ['has-foreign-assets', 'beckham'],
    penaltyNote: 'Régimen sancionador endurecido — multas históricamente desproporcionadas, atemperadas tras sentencia TJUE 2022 pero siguen vigentes.',
    kbAnchor:    'Modelo 720',
  },
  {
    code:        '100',
    title:       'Modelo 100 — Renta (IRPF)',
    description: 'Declaración anual de IRPF para residentes fiscales en España bajo el régimen general. Engloba rendimientos del trabajo, actividades económicas, capital, ganancias patrimoniales. NO aplica a contribuyentes Beckham (que usan Modelo 151).',
    requirements: [
      'Borrador de Renta o datos fiscales descargados de AEAT',
      'Certificados de retenciones del empleador (Modelo 296) y bancos',
      'Justificantes de deducciones (donativos, alquiler vivienda habitual, etc.)',
      'Si autónomo: cuenta de pérdidas y ganancias del año',
    ],
    recurrence:  { type: 'annual-range', windowStartMonth: 4, windowStartDay: 8, dueMonth: 6, dueDayOfMonth: 30 },
    appliesWhen: ['autonomo', 'employee', 'has-rentals'],
    penaltyNote: 'Si resulta a devolver, no hay sanción pero se pierde la devolución hasta presentar. Si a pagar, recargo del 1% más 1% por mes de retraso voluntario.',
    kbAnchor:    'Modelo 100',
  },
  {
    code:        '151',
    title:       'Modelo 151 — IRPF Régimen Especial Beckham',
    description: 'Autoliquidación anual de IRPF bajo el régimen especial del Art. 93 LIRPF ("Beckham law") para trabajadores desplazados. Tributa renta del trabajo de fuente española al 24%/47%, excluye renta extranjera. Reemplaza al Modelo 100.',
    requirements: [
      'Acuse de Modelo 149 (election filing receipt)',
      'Certificados de retenciones de empleador español (Modelo 296)',
      'Detalle de renta de fuente española por tipo (laboral, dividendos ES, ganancias ES)',
      'Listado de renta extranjera (informativo, NO se tributa)',
    ],
    recurrence:  { type: 'annual-range', windowStartMonth: 4, windowStartDay: 8, dueMonth: 6, dueDayOfMonth: 30 },
    appliesWhen: ['beckham'],
    penaltyNote: 'Filing fuera del régimen Beckham (ej: usar 100 por error) puede interpretarse como renuncia tácita.',
    kbAnchor:    'Modelo 151',
  },
  {
    code:        '149',
    title:       'Modelo 149 — Opción Régimen Especial Beckham',
    description: 'Comunicación de OPCIÓN al régimen especial de trabajadores desplazados. Solo se presenta UNA vez al inicio del desplazamiento. Plazo: 6 meses desde el alta en Seguridad Social en España o desde el inicio de la actividad.',
    requirements: [
      'Acuerdo o carta de desplazamiento del empleador (si por contrato de trabajo)',
      'Documentación del visado de nómada digital, si aplica',
      'Fecha de inicio de actividad o alta en Seguridad Social',
      'Acreditación de no residencia fiscal en España los 5 años anteriores',
    ],
    recurrence:  { type: 'annual', dueMonth: 6, dueDayOfMonth: 30 },  // soft — actual deadline is 6 months from move, computed dynamically
    appliesWhen: ['beckham'],
    penaltyNote: 'Pasado el plazo de 6 meses, se pierde la opción Beckham para esa estancia — irreversible.',
    kbAnchor:    'Modelo 149',
  },
  {
    code:        '200',
    title:       'Modelo 200 — Impuesto sobre Sociedades',
    description: 'Declaración anual del Impuesto sobre Sociedades. Aplica a SL, SA, cooperativas y demás personas jurídicas. NO aplica a autónomos en estimación directa.',
    requirements: [
      'Cuentas anuales formuladas y aprobadas',
      'Contabilidad ajustada al PGC',
      'Pagos fraccionados (Modelo 202) ya realizados',
    ],
    recurrence:  { type: 'annual', dueMonth: 7, dueDayOfMonth: 25 },
    appliesWhen: ['sociedad'],
    penaltyNote: 'Sanciones graves — la sociedad puede incurrir en responsabilidad solidaria del administrador.',
    kbAnchor:    'Modelo 200',
  },
];

/**
 * Compute concrete due dates for a recurrence in a given year. Returns
 * 0-N ISO date strings (e.g. quarterly returns 4).
 */
export function computeDueDates(rec: Recurrence, year: number): string[] {
  if (rec.type === 'quarterly') {
    return rec.dueMonths.map((m) => {
      // Q4 (January due-month) → the *following* year's January
      const yr = m === 1 && rec.dueMonths.includes(10) ? year + 1 : year;
      return iso(yr, m, rec.dueDayByMonth?.[m] ?? rec.dueDayOfMonth);
    });
  }
  if (rec.type === 'monthly') {
    return Array.from({ length: 12 }, (_, i) => iso(year, i + 1, rec.dueDayOfMonth));
  }
  if (rec.type === 'annual') {
    return [iso(year, rec.dueMonth, rec.dueDayOfMonth)];
  }
  // annual-range
  return [iso(year, rec.dueMonth, rec.dueDayOfMonth)];
}

function iso(year: number, month: number, day: number): string {
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}
