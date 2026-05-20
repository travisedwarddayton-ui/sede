/**
 * Per-concept Zod schemas for AEAT data extraction.
 *
 * Each schema declares the canonical shape of one AEAT concept (debts,
 * filings, notifications, etc.). The schema-driven LLM extractor uses
 * these to:
 *
 *   1. Tell Qwen what fields to extract from the rendered page text.
 *   2. Validate the LLM output structurally (Zod).
 *   3. Verify grounding — every leaf value must appear in the source.
 *
 * IMPORTANT: every field is `.nullish()` (accepts null OR undefined) so
 * the LLM has freedom to omit fields the page doesn't mention. The
 * grounding verifier downstream catches hallucinations on the present
 * fields. Missing data = null = "we don't know" — never invented.
 */

import { z } from '../extraction/llm-extractor.js';
import type { EndpointId } from './endpoints.js';

// Permissive primitives — accept missing AND null without rejecting the
// whole record. Arrays default to [] when missing.
const s = () => z.string().nullish();
const n = () => z.number().nullish();
const b = () => z.boolean().nullish();
const arrOf = <T extends z.ZodTypeAny>(item: T) => z.array(item).default([]).catch([]);

// ---------------------------------------------------------------------------
// Censo / Modelo 030
// ---------------------------------------------------------------------------

export const CensoSchema = z.object({
  // Identity fields — the Mis Datos Censales page is also the canonical
  // source for nationality, dob, place of birth, sex, civil status. These
  // override the cert-derived defaults in Mongo + the ontology.
  nif:                  s(),
  fullName:             s(),
  nacionalidad:         s(),
  paisNacimiento:       s(),
  lugarNacimiento:      s(),
  fechaNacimiento:      s(),
  sexo:                 s(),
  estadoCivil:          s(),
  obligadoNotifElectronica: b(),
  // Fiscal address (reassembled from table cells)
  domicilioFiscal:      s(),
  codigoPostal:         s(),
  municipio:            s(),
  provincia:            s(),
  adminOficina:         s(),
  // Activities + regimes
  iaeEpigrafes:         arrOf(z.object({
    codigo:      s(),
    descripcion: s(),
    fechaAlta:   s(),
    fechaBaja:   s(),
  })),
  altaCensalDate:       s(),
  regimenIva:           s(),
  regimenIrpf:          s(),
});

const CensoHints = {
  nif:                  'Spanish tax ID (8 digits + letter, or starts with X/Y/Z for foreign residents)',
  fullName:             'Surname + given name as shown on the page',
  nacionalidad:         '2-letter country code (e.g. "US", "ES", "GB")',
  paisNacimiento:       'Country of birth (full name as shown)',
  lugarNacimiento:      'City / state / region of birth',
  fechaNacimiento:      'Date of birth — copy as shown (DD/MM/YYYY)',
  sexo:                 'e.g. "Varón", "Mujer"',
  obligadoNotifElectronica: 'true if "Obligado a notif. electrónicas: Sí"',
  domicilioFiscal:      'Reassemble Tipo Vía + Nombre Vía + Número + Bloque + Planta + Puerta into one string',
  codigoPostal:         '5-digit Spanish postal code',
  municipio:            'Municipality (after the código municipal)',
  provincia:            'Province name (uppercase usually)',
  adminOficina:         'Administración de su domicilio fiscal — e.g. "08210 - SAN FELIU DE LLOBREGAT"',
  iaeEpigrafes:         'Each IAE epígrafe is a 3-4 digit code with a textual description',
  altaCensalDate:       'Fecha de alta en el censo (YYYY-MM-DD)',
  regimenIva:           'e.g. "Régimen general", "Recargo de equivalencia"',
  regimenIrpf:          'e.g. "Estimación directa simplificada", "Estimación objetiva"',
};

// ---------------------------------------------------------------------------
// Deudas — outstanding tax debt
// ---------------------------------------------------------------------------

export const DeudasSchema = z.object({
  estarAlCorriente:  b(),
  totalDeudaEur:     n(),
  numeroDeudas:      n(),
  hasAplazamiento:   b(),
  hasEmbargo:        b(),
  hasApremio:        b(),
  deudas: arrOf(z.object({
    expediente:      s(),
    concepto:        s(),
    importeEur:      n(),
    fechaLimite:     s(),
    estado:          s(),
  })),
});

const DeudasHints = {
  estarAlCorriente: 'true if page says "sin deudas", "al corriente", "no consta deuda"',
  totalDeudaEur:    'Sum of all outstanding debts in EUR (number with decimal point)',
  hasAplazamiento:  'true if page mentions "aplazamiento" or "fraccionamiento"',
  hasEmbargo:       'true if page mentions "embargo" as a current state',
  hasApremio:       'true if page mentions "apremio" as a current state',
  deudas:           'one entry per debt line — empty array if no debts',
};

// ---------------------------------------------------------------------------
// Filings history
// ---------------------------------------------------------------------------

export const FilingsSchema = z.object({
  totalFilings: n(),
  filings: arrOf(z.object({
    modelo:            s(),
    ejercicio:         s(),
    periodo:           s(),
    fechaPresentacion: s(),
    csv:               s(),
    importeEur:        n(),
    estado:            s(),
  })),
});

const FilingsHints = {
  modelo:    'Numeric form code: 303, 130, 100, 390, 347, 720, 349, 184, etc.',
  ejercicio: 'Tax year (4 digits)',
  periodo:   'e.g. "1T", "2T", "3T", "4T" for quarterly, "Anual" for yearly',
  csv:       'Código Seguro de Verificación — alphanumeric 16+ chars',
  importeEur: 'Resulting amount (positive = a pagar, negative = a devolver)',
};

// ---------------------------------------------------------------------------
// Notifications (AEAT inbox)
// ---------------------------------------------------------------------------

export const NotificationsSchema = z.object({
  totalCount:    n(),
  unreadCount:   n(),
  notifications: arrOf(z.object({
    fecha:           s(),
    asunto:          s(),
    organismoEmisor: s(),
    procedimiento:   s(),
    estado:          s(),
    referencia:      s(),
  })),
});

const NotificationsHints = {
  fecha:            'Notification date in YYYY-MM-DD',
  organismoEmisor:  'Issuing AEAT office or dependencia',
  procedimiento:    'Procedure code (e.g. ZN01, G123)',
  estado:           'Leído / No leído / Comparecido',
};

// ---------------------------------------------------------------------------
// Apoderamientos
// ---------------------------------------------------------------------------

export const ApoderamientosSchema = z.object({
  granted: arrOf(z.object({
    apoderadoNif:    s(),
    apoderadoNombre: s(),
    tramitesPath:    s(),
    fechaAlta:       s(),
    fechaBaja:       s(),
  })),
  received: arrOf(z.object({
    poderdanteNif:    s(),
    poderdanteNombre: s(),
    tramitesPath:     s(),
    fechaAlta:        s(),
  })),
});

const ApoderamientosHints = {
  granted:  'People YOU authorized to act on your behalf (poderes otorgados)',
  received: 'People WHO authorized YOU to act on their behalf (poderes recibidos)',
};

// ---------------------------------------------------------------------------
// Certificado al corriente
// ---------------------------------------------------------------------------

export const CertificadoCorrienteSchema = z.object({
  alCorriente:         b(),
  certificadoEmitible: b(),
  fechaConsulta:       s(),
  motivoNegativa:      s(),
});

const CertificadoCorrienteHints = {
  alCorriente:         'true = AEAT certifies the taxpayer is up to date',
  certificadoEmitible: 'true = AEAT can issue a positive certificate',
  motivoNegativa:      'If alCorriente=false, the stated reason',
};

// ---------------------------------------------------------------------------
// Aplazamientos
// ---------------------------------------------------------------------------

export const AplazamientosSchema = z.object({
  hasActivos:      b(),
  totalSolicitado: n(),
  totalPendiente:  n(),
  aplazamientos: arrOf(z.object({
    expediente:        s(),
    importeSolicitado: n(),
    importePendiente:  n(),
    fechaSolicitud:    s(),
    estado:            s(),
  })),
});

const AplazamientosHints = {
  hasActivos: 'true if any payment plan is currently active',
};

// ---------------------------------------------------------------------------
// Avales
// ---------------------------------------------------------------------------

export const AvalesSchema = z.object({
  count: n(),
  avales: arrOf(z.object({
    expediente:    s(),
    entidad:       s(),
    importeEur:    n(),
    fechaDeposito: s(),
  })),
});

const AvalesHints = {
  count:   'Number of guarantees on deposit with AEAT',
  entidad: 'Bank or financial institution providing the aval',
};

// ---------------------------------------------------------------------------
// VIES
// ---------------------------------------------------------------------------

export const ViesSchema = z.object({
  registered: b(),
  vatNumber:  s(),
  fechaAlta:  s(),
});

const ViesHints = {
  registered: 'true if NIF is registered as operador intracomunitario',
  vatNumber:  'ES + NIF format if registered',
};

// ---------------------------------------------------------------------------
// Expedientes
// ---------------------------------------------------------------------------

export const ExpedientesSchema = z.object({
  total:    n(),
  abiertos: n(),
  expedientes: arrOf(z.object({
    referencia:    s(),
    procedimiento: s(),
    fechaInicio:   s(),
    estado:        s(),
    importeEur:    n(),
  })),
});

const ExpedientesHints = {
  abiertos: 'count where estado contains "tramitación", "pendiente", "iniciado"',
};

// ---------------------------------------------------------------------------
// Documentos pendientes
// ---------------------------------------------------------------------------

export const DocumentosPendientesSchema = z.object({
  count: n(),
  documentos: arrOf(z.object({
    referencia: s(),
    asunto:     s(),
    fecha:      s(),
  })),
});

// ---------------------------------------------------------------------------
// Alertas
// ---------------------------------------------------------------------------

export const AlertasSchema = z.object({
  count: n(),
  alertas: arrOf(z.object({
    fecha:       s(),
    titulo:      s(),
    categoria:   s(),
    vencimiento: s(),
  })),
});

// ---------------------------------------------------------------------------
// Datos fiscales (Renta — terceros)
// ---------------------------------------------------------------------------

export const DatosFiscalesSchema = z.object({
  ejercicio:               s(),
  rendimientosTrabajoEur:  n(),
  retencionesTrabajoEur:   n(),
  rendimientosCapitalEur:  n(),
  gananciasPatrimonialEur: n(),
  imputacionesEur:         n(),
  pagadores: arrOf(z.object({
    nif:            s(),
    razonSocial:    s(),
    importeIntegro: n(),
    retenciones:    n(),
  })),
});

const DatosFiscalesHints = {
  pagadores:              'One row per declaring entity (Modelo 190 originator)',
  rendimientosTrabajoEur: 'Total rendimientos íntegros del trabajo personal',
  retencionesTrabajoEur:  'Total retenciones e ingresos a cuenta del trabajo',
};

// ---------------------------------------------------------------------------
// Retenciones declaradas por terceros
// ---------------------------------------------------------------------------

export const RetencionesTercerosSchema = z.object({
  payerCount: n(),
  payers: arrOf(z.object({
    nif:            s(),
    razonSocial:    s(),
    importeIntegro: n(),
    retenciones:    n(),
    claves:         s(),
  })),
});

// ---------------------------------------------------------------------------
// Index
// ---------------------------------------------------------------------------

export interface AeatExtractionMapping {
  schema:      z.ZodType<any>;
  fieldHints:  Record<string, string>;
  conceptName: string;
}

export const AEAT_EXTRACTION_MAP: Partial<Record<EndpointId, AeatExtractionMapping>> = {
  censo:                  { schema: CensoSchema,                fieldHints: CensoHints,                conceptName: 'AEAT censo / Modelo 030 (fiscal address, IAE, regime)' },
  deudas:                 { schema: DeudasSchema,               fieldHints: DeudasHints,               conceptName: 'AEAT outstanding tax debts' },
  filings_history:        { schema: FilingsSchema,              fieldHints: FilingsHints,              conceptName: 'AEAT historical tax filings (Modelos presentados)' },
  notifications:          { schema: NotificationsSchema,        fieldHints: NotificationsHints,        conceptName: 'AEAT internal notifications inbox' },
  apoderamientos:         { schema: ApoderamientosSchema,       fieldHints: ApoderamientosHints,       conceptName: 'AEAT apoderamientos (granted + received powers)' },
  certificados_corriente: { schema: CertificadoCorrienteSchema, fieldHints: CertificadoCorrienteHints, conceptName: 'AEAT certificate of estar al corriente' },
  aplazamientos:          { schema: AplazamientosSchema,        fieldHints: AplazamientosHints,        conceptName: 'AEAT aplazamientos / fraccionamientos' },
  avales:                 { schema: AvalesSchema,               fieldHints: AvalesHints,               conceptName: 'AEAT avales y garantías depositadas' },
  vies:                   { schema: ViesSchema,                 fieldHints: ViesHints,                 conceptName: 'AEAT VIES (intra-EU VAT operator)' },
  expedientes:            { schema: ExpedientesSchema,          fieldHints: ExpedientesHints,          conceptName: 'AEAT expedientes / tramitaciones' },
  documentos_pendientes:  { schema: DocumentosPendientesSchema, fieldHints: {},                        conceptName: 'AEAT documentos pendientes de firma' },
  alertas:                { schema: AlertasSchema,              fieldHints: {},                        conceptName: 'AEAT alertas y vencimientos' },
  datos_fiscales:         { schema: DatosFiscalesSchema,        fieldHints: DatosFiscalesHints,        conceptName: 'AEAT datos fiscales (Renta — terceros)' },
  retenciones_terceros:   { schema: RetencionesTercerosSchema,  fieldHints: {},                        conceptName: 'AEAT retenciones declaradas por terceros (Modelo 190)' },
};
