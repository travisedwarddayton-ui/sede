/**
 * Sede gov-portal config registry — source-of-truth for every gov-system
 * login flow. One PortalConfig per system, fed by the research agents
 * (2026-05-19) against official sede docs.
 *
 * The generic login graph (src/core/login/generic-graph.ts) reads these
 * configs and runs the matching auth flow. Adding a new portal = adding
 * a new entry here, not a new graph file.
 */

import type { SourceKind } from '../ontology/types.js';
import type { AuthFlowStep } from './cert-browser.js';

export type AuthStrategy =
  /** TLS client-cert handshake fires directly on entry URL. AEAT-style. */
  | 'cert-direct'
  /** Portal delegates to clave.gob.es; cert tile on Cl@ve triggers handshake; SAML POST back. DEHú-style. */
  | 'clave-saml'
  /** Either works; we attempt cert-direct first and fall through to Cl@ve on failure. */
  | 'hybrid';

export interface DataEndpoint {
  /** Slug describing what's at this URL — drives downstream entity creation. */
  kind: 'notifications' | 'vehicles' | 'license' | 'multas' | 'cotization' | 'vida-laboral' | 'permit' | 'empadronamiento' | 'expedientes' | 'multas-mun' | 'inicio';
  url:  string;
  /** Optional CSS selector to wait for after navigation, before parsing. */
  waitForSelector?: string;
}

export interface PortalConfig {
  system:        SourceKind;
  name:          string;
  /** Hosts to inject the client cert for. Include every subdomain that
   *  may be redirected through during auth (Cl@ve subdomains too). */
  certOrigins:   string[];
  entryUrl:      string;
  authStrategy:  AuthStrategy;
  /** For Cl@ve-SAML flows — selector for the "DNIe / Certificado electrónico" tile. */
  claveCertTileSelector?: string;
  /** URL we expect to land on after successful auth. Substring match. */
  postAuthLandingHint: RegExp;
  /** Positive markers that confirm auth. ALL must be true in the captured HTML or text. */
  landingMarkers: {
    /** Title <head> match (regex). */
    titleRx?:    RegExp;
    /** Text content match (regex). At least one of these must hit. */
    textRxAny:   RegExp[];
    /** Negative markers — if ANY of these match, auth was NOT successful. */
    textRxNone?: RegExp[];
  };
  /** Data endpoints to navigate to AFTER auth is established. */
  dataEndpoints?: DataEndpoint[];
  /** Multi-step click chain that drives the auth flow (homepage → Cl@ve →
   *  cert tile → SAML POST → post-auth landing). Cookies persist across
   *  steps on the same Playwright context. */
  authFlow?: AuthFlowStep[];
  /** Per-portal entity extractor. Receives captured pages, returns
   *  ontology-shaped entities ready for persistence by the generic graph.
   *  Each portal supplies its own parser tuned to its HTML structure. */
  extractEntities?: (pages: import('./types.js').CapturedPage[]) => ExtractedEntities;
  /** Free-form notes for future maintainers. */
  notes?: string;
}

export interface ExtractedEntities {
  notifications?: Array<{ id: string; date: string; subject: string; deadline?: string; emisor?: string; tipo?: string }>;
  vehicles?: Array<{ matricula: string; make?: string; model?: string; itvExpires?: string }>;
  drivingLicense?: { type: string; expires: string; points: number };
  multas?: Array<{ source: 'dgt' | 'ajuntament'; expediente: string; amountEur: number; date: string; description: string }>;
  cotization?: { kind: 'RETA' | 'GENERAL'; nuss?: string; baseEur?: number; monthlyEur?: number };
  permit?: { kind: string; number?: string; expires?: string };
  empadronamiento?: { city: string; address?: string };
}

// ===========================================================================
// DEHú — Cl@ve SAML, all auth methods funnel through clave.gob.es
// ===========================================================================

export const DEHU: PortalConfig = {
  system: 'dehu',
  name:   'DEHú · notificaciones',
  certOrigins: [
    'https://dehu.redsara.es',
    'https://clave.gob.es',
    'https://pasarela.clave.gob.es',
    'https://se-pasarela.clave.gob.es',
    // The actual AFIRMA cert-challenge IdP — not afirma.redsara.es as the
    // legacy docs claim. Observed empirically 2026-05-19: AFIRMA SAML POST
    // routes through pasarela.clave.gob.es → pasarela-ident.clave.gob.es
    // /IdP2/AuthenticateCitizen which is where mTLS happens.
    'https://pasarela-ident.clave.gob.es',
    'https://afirma.redsara.es',
  ],
  entryUrl:     'https://dehu.redsara.es/',
  authStrategy: 'clave-saml',
  claveCertTileSelector: 'a[href*="afirma"], button:has-text("Certificado"), a:has-text("DNIe / Certificado electrónico")',
  postAuthLandingHint: /\/notificaciones-pendientes/i,
  landingMarkers: {
    textRxAny: [
      /Cerrar sesión/i,
      /Notificaciones Pendientes/i,
      /Notificaciones Realizadas/i,
      /con NIF [A-Z]?\d{7,8}[A-Z]/i,        // "con NIF Z2565215F" sub-pattern
    ],
    textRxNone: [
      /Acceder a DEHú/i,                     // homepage button — means NOT logged in
      /Identifíquese con Cl@ve/i,
    ],
  },
  dataEndpoints: [
    { kind: 'notifications', url: 'https://dehu.redsara.es/notificaciones-pendientes' },
    { kind: 'notifications', url: 'https://dehu.redsara.es/notificaciones-realizadas' },
  ],
  extractEntities: (pages) => {
    // Per DEHú v1.8 manual (Ilustración 23): each notification row exposes
    //   Concepto, Id, Titular, Organismo Emisor, Disposición DD-MM-YYYY,
    //   Tipo (electrónica/postal), Caducidad DD-MM-YYYY.
    // We scan the captured HTML for these label substrings — stable across
    // versions per the v1.8 manual.
    const notifications: NonNullable<ExtractedEntities['notifications']> = [];
    for (const page of pages) {
      if (!/notificaciones-pendientes|notificaciones-realizadas/i.test(page.finalUrl)) continue;
      const html = page.htmlExcerpt;
      // Naive segmentation: split by "Id " label which always precedes the unique id.
      const segments = html.split(/(?=Id\s+[A-Z0-9])/g);
      for (const seg of segments) {
        const idMatch       = seg.match(/Id\s+([A-Z0-9-]{6,})/);
        if (!idMatch) continue;
        const dispMatch     = seg.match(/Disposición\s+(\d{2}-\d{2}-\d{4})/i);
        const caducidadMatch= seg.match(/Caducidad\s+(\d{2}-\d{2}-\d{4})/i);
        const titularMatch  = seg.match(/Titular\s+([A-Z]?\d{7,8}[A-Z])/i);
        const emisorMatch   = seg.match(/Organismo\s+Emisor[:\s]+([^\n<]{4,80})/i);
        const conceptoMatch = seg.match(/Concepto[:\s]+([^\n<]{6,140})/i);
        const tipoMatch     = seg.match(/Notificación\s+(electrónica|postal)/i);
        const subject = conceptoMatch?.[1].trim() ?? '(sin concepto)';
        const date = dispMatch ? dispMatch[1].split('-').reverse().join('-') : '';
        const deadline = caducidadMatch ? caducidadMatch[1].split('-').reverse().join('-') : undefined;
        if (!date) continue;
        notifications.push({
          id: idMatch[1],
          date,
          subject: subject.slice(0, 200),
          deadline,
          emisor: emisorMatch?.[1].trim().slice(0, 100),
          tipo: tipoMatch?.[1]?.toLowerCase(),
        });
        if (notifications.length >= 50) break;
      }
      if (notifications.length >= 50) break;
    }
    return { notifications };
  },
  authFlow: [
    {
      label: 'click-acceder-on-dehu-homepage',
      matchUrl: /^https:\/\/dehu\.redsara\.es\/(es\/public|$|#|$)/i,
      clickSelectors: [
        // DEHú renders a Stencil web component <dnt-button> with class
        // "access-btn"; :has-text pierces shadow DOM and the host click
        // dispatches a SAML AuthnRequest POST to pasarela.clave.gob.es.
        'dnt-button.access-btn',
        'dnt-button[aria-label="Acceder a DEHú"]',
        'dnt-button:has-text("Acceder a DEHú")',
        'dnt-button:has-text("Acceder")',
        'a:has-text("Acceder a DEHú")',
        'button:has-text("Acceder a DEHú")',
      ],
      waitForUrl: /clave\.gob\.es|pasarela|afirma\.redsara|dehu\.redsara\.es\/notificaciones/i,
    },
    {
      label: 'click-certificado-on-clave',
      // Match the Cl@ve gateway BEFORE we click — once we click AFIRMA the
      // browser is auto-navigating through pasarela-ident.clave.gob.es and
      // back to pasarela.clave.gob.es/Proxy2/ResponseRedirect, so this step
      // should only fire on the initial ServiceProvider page.
      matchUrl: /pasarela\.clave\.gob\.es\/Proxy2\/ServiceProvider/i,
      clickSelectors: [
        // The button has onclick="JAVASCRIPT:selectedIdP('AFIRMA');idpRedirect.submit();"
        'button[onclick*="AFIRMA"]',
        'button:has-text("DNIe / Certificado electrónico")',
        'button:has-text("Acceso DNIe")',
      ],
      waitForUrl: /pasarela-ident\.clave\.gob\.es|afirma\.redsara|dehu\.redsara\.es\/(notificaciones|api\/login)/i,
    },
    {
      label: 'wait-for-saml-back',
      matchUrl: /afirma\.redsara\.es/i,
      clickSelectors: [
        // Most afirma flows auto-POST; rare button case for "Continuar" / "Aceptar"
        'button:has-text("Continuar")',
        'button:has-text("Aceptar")',
        'input[type="submit"]',
      ],
      waitForUrl: /dehu\.redsara\.es\/notificaciones/i,
    },
  ],
  notes: 'Per DEHú v1.8 manual: cert tile on Cl@ve gateway triggers TLS handshake via afirma.redsara.es. Post-auth lands on /notificaciones-pendientes with up to 10 rows per page paginated.',
};

// ===========================================================================
// Seguridad Social — hybrid (cert OR Cl@ve), cert handshake on sede-tu host
// ===========================================================================

export const SEG_SOCIAL: PortalConfig = {
  system: 'seg-social',
  name:   'Importass · Seguridad Social',
  certOrigins: [
    'https://portal.seg-social.gob.es',
    'https://sede.seg-social.gob.es',
    'https://sede-tu.seg-social.gob.es',
    'https://w6.seg-social.gob.es',
    'https://pasarela.clave.gob.es',
    'https://se-pasarela.clave.gob.es',
    'https://se-pasarela-ident.clave.gob.es',
  ],
  // The TUSS-R login portlet is where cert handshake fires
  entryUrl:     'https://sede-tu.seg-social.gob.es/wps/portal/tussR/tuss/Login/',
  authStrategy: 'hybrid',
  postAuthLandingHint: /\/tussR\/tuss\/Inicio|\/Inicio|importass\/(personal|categorias)/i,
  landingMarkers: {
    textRxAny: [
      /Cerrar sesión/i,
      /Mi área personal/i,
      /Tu Seguridad Social/i,
      /Número de la Seguridad Social/i,
      /Régimen Especial de Trabajadores Autónomos|Régimen General/i,
    ],
    textRxNone: [
      /Entrar en tu área personal/i,         // unauthenticated CTA
      /Identifícate/i,
    ],
  },
  dataEndpoints: [
    { kind: 'inicio',        url: 'https://sede-tu.seg-social.gob.es/wps/portal/tussR/tuss/Inicio/' },
    { kind: 'cotization',    url: 'https://portal.seg-social.gob.es/wps/portal/importass/importass/Categorias/Vida+laboral+e+informes/Informes+de+tus+cotizaciones/Informe+datos_cotizacion_trabajo_autonomo' },
    { kind: 'vida-laboral',  url: 'https://portal.seg-social.gob.es/wps/portal/importass/importass/categorias/vida%20laboral%20e%20informes/informes%20sobre%20tu%20situacion%20laboral/acreditacion_nuss' },
  ],
  notes: 'WebSphere portlet app; URLs rotate per-session with !ut/p/z1/... tokens — match on path BEFORE !ut/p/. PDF reports trigger server-side download.',
};

// ===========================================================================
// DGT — cert handshake on sedeapl host:7443, per-service JSF apps
// ===========================================================================

export const DGT: PortalConfig = {
  system: 'dgt',
  name:   'DGT · miDGT',
  certOrigins: [
    'https://sede.dgt.gob.es',
    'https://midgt.dgt.gob.es',
    'https://sedeapl.dgt.gob.es',                 // port 443 + 7443
    'https://sedeapl.dgt.gob.es:7443',
    'https://sedeclave.dgt.gob.es',
    'https://pasarela.clave.gob.es',
  ],
  entryUrl:     'https://sede.dgt.gob.es/es/mi_dgt/index.html',
  authStrategy: 'cert-direct',
  postAuthLandingHint: /mi_dgt|sedeapl\.dgt\.gob\.es:7443/i,
  landingMarkers: {
    textRxAny: [
      /Cerrar sesión|Salir/i,
      /Mis vehículos|Mis Vehículos/i,
      /Saldo de puntos|Mi permiso/i,
      /enlaceSalir/i,
    ],
    textRxNone: [
      /Trámites más consultados/i,                 // public sede homepage
      /Consulta de notas de examen/i,              // public marketing
    ],
  },
  dataEndpoints: [
    { kind: 'license',  url: 'https://sedeapl.dgt.gob.es:7443/WEB_COPACI3/consultarPuntos.faces' },
    { kind: 'vehicles', url: 'https://sede.dgt.gob.es/es/mi_dgt/mis-vehiculos/' },
    { kind: 'multas',   url: 'https://sedeapl.dgt.gob.es:7443/WEB_IWPS5_INET/jsp/concertificado/index.jspx' },
  ],
  notes: 'Each service is its own JSF session — no unified dashboard. Cert challenge fires at sedeapl.dgt.gob.es:7443.',
};

// ===========================================================================
// Extranjería — Mercurio + Infoext migrated off sede; TIE expiry NOT here
// ===========================================================================

export const EXTRANJERIA: PortalConfig = {
  system: 'extranjeria',
  name:   'Extranjería · Mis Expedientes',
  certOrigins: [
    'https://sede.administracionespublicas.gob.es',
    'https://mercurio.delegaciondelgobierno.gob.es',
    'https://infoext2.delegaciondelgobierno.gob.es',
    'https://carpetaciudadana.gob.es',
    'https://pasarela.clave.gob.es',
  ],
  entryUrl:     'https://sede.administracionespublicas.gob.es/expedientes/',
  authStrategy: 'hybrid',
  postAuthLandingHint: /\/expedientes\/|\/mis-notificaciones|carpetaciudadana\.gob\.es|infoext2/i,
  landingMarkers: {
    textRxAny: [
      /Mis expedientes|Mis Expedientes/i,
      /Mis notificaciones/i,
      /Cerrar sesión|\/logout/i,
      /EN TRÁMITE|EN REQUERIMIENTO|RESUELTO FAVORABLE|ARCHIVADO/i,
    ],
    textRxNone: [
      /Cita previa de extranjería/i,                 // public landing
      /Identifíquese/i,
    ],
  },
  dataEndpoints: [
    { kind: 'expedientes', url: 'https://sede.administracionespublicas.gob.es/expedientes/' },
    { kind: 'expedientes', url: 'https://infoext2.delegaciondelgobierno.gob.es/infoext2/consulta.html' },
  ],
  notes: 'IMPORTANT: TIE expiry / permit kind NOT in Mercurio. Lives in Policía Nacional sede (sede.policia.gob.es) — would need a separate portal entry. Mercurio + Infoext are Akamai-WAFed and require real-browser TLS fingerprint.',
};

// ===========================================================================
// Madrid Ajuntament — cert handshake on servpub, NOT sede.madrid.es root
// ===========================================================================

export const AJUNTAMENT_MADRID: PortalConfig = {
  system: 'ajuntament',
  name:   'Madrid · Mi Carpeta Ciudadana',
  certOrigins: [
    'https://sede.madrid.es',
    'https://www-s.madrid.es',
    'https://servpub.madrid.es',
    'https://www.madrid.es',
    'https://pasarela.clave.gob.es',
  ],
  // Mi Carpeta gateway URL — Vignette CMS with vgnextoid token
  entryUrl:     'https://sede.madrid.es/sites/v/index.jsp?vgnextoid=45f45704a7758810VgnVCM1000008a4a900aRCRD&vgnextlocale=es&vgnextfmt=default&vgnextchannel=45f45704a7758810VgnVCM1000008a4a900aRCRD',
  authStrategy: 'hybrid',
  postAuthLandingHint: /micarpeta|MiCarpeta|servpub\.madrid\.es/i,
  landingMarkers: {
    textRxAny: [
      /Mi Carpeta/i,
      /Cerrar sesión|cerrarSesion/i,
      /Empadronamiento|Padrón/i,
      /Tributos|Multas/i,
    ],
    textRxNone: [
      /Acceso a Mi Carpeta/i,                       // pre-auth CTA
      /Identificación y firma electrónica/i,
    ],
  },
  dataEndpoints: [
    { kind: 'empadronamiento', url: 'https://servpub.madrid.es/SFPOB_FTPCONSULTAPADRON/' },
  ],
  notes: 'Cert IS supported. Earlier "cert rejected" was hitting wrong host (sede.madrid.es root has no client-cert handshake). Real handshake fires on servpub.madrid.es and www-s.madrid.es.',
};

// ===========================================================================
// Registry
// ===========================================================================

export const PORTAL_REGISTRY: Record<string, PortalConfig> = {
  dehu:        DEHU,
  'seg-social':SEG_SOCIAL,
  dgt:         DGT,
  extranjeria: EXTRANJERIA,
  ajuntament:  AJUNTAMENT_MADRID,
};

export function getPortalConfig(slug: string): PortalConfig | null {
  return PORTAL_REGISTRY[slug] ?? null;
}
