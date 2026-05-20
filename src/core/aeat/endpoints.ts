/**
 * AEAT sede endpoint catalog.
 *
 * Every cert-auth-protected URL the download driver hits is declared here
 * with: the host + path, what data type it returns, and the parser
 * function. The graph orchestrator iterates this list; failed endpoints
 * don't block the rest — each becomes its own node-state row.
 *
 * Endpoint priority (in the order the graph runs them):
 *   1. identity_probe     — confirms the cert is recognised before we
 *                           spend latency on data endpoints
 *   2. censo              — fiscal address + IAE activity codes (Modelo 030)
 *   3. filings_history    — every modelo presented, with year + acuse ID
 *   4. notifications      — internal AEAT mailbox (separate from DEHú)
 *   5. datos_fiscales     — 3rd-party-reported income for Renta
 *
 * NOTE on URLs: AEAT's URL surface changes with their "sede 2.0" rollout.
 * The driver is conservative — if an endpoint returns HTML that doesn't
 * match the parser's expected shape, we capture the raw body in the
 * :AeatFetchAttempt node so we can iterate without redeploying.
 */

import type { AeatRawResponse } from './mtls-client.js';

export type EndpointId =
  | 'identity_probe'
  | 'personal_area'
  | 'censo'
  | 'filings_history'
  | 'notifications'
  | 'datos_fiscales'
  | 'deudas'
  | 'expedientes'
  | 'vies'
  | 'avales'
  | 'documentos_pendientes'
  | 'apoderamientos'
  | 'certificados_corriente'
  | 'aplazamientos'
  | 'alertas'
  | 'retenciones_terceros';

export type FetchMode = 'mtls' | 'headless';

export interface Endpoint {
  id:           EndpointId;
  title:        string;
  host:         string;
  path:         string;
  method?:      'GET' | 'POST';
  /** True if the data is essential — failing it should mark the run as degraded. */
  essential:    boolean;
  /**
   * 'mtls'     — raw mTLS HTTP GET, parse the server-rendered HTML.
   * 'headless' — launch a Playwright Chromium with cert injected,
   *              navigate, wait for JS to render, parse the live DOM.
   *
   * Use 'headless' for AEAT sede 2.0 pages that load content via XHR
   * (most personal-area surfaces). Use 'mtls' for static cert-protected
   * landing pages (cheaper, faster).
   */
  mode:         FetchMode;
  /** Optional Playwright selector to wait for before snapshotting the DOM. */
  waitForSelector?: string;
  /** What the parser will produce. The graph persists this shape to the tenant graph. */
  parse:        (res: AeatRawResponse) => ParsedEndpointResult;
}

export interface ParsedEndpointResult {
  /** True if the parser recognised the response and produced data. */
  ok:       boolean;
  /** Free-form structured data — shape depends on the endpoint. */
  data:     Record<string, unknown>;
  /** Plain-text summary for the dashboard card. */
  summary:  string;
  /** Raw response bytes (kept short — first 4 KB) for debugging when ok=false. */
  rawSnippet?: string;
}

// ---------------------------------------------------------------------------
// Parsers — conservative regex + DOM-free extraction. AEAT pages are mostly
// server-rendered HTML; we don't need a full HTML parser for the first read.
// ---------------------------------------------------------------------------

function snippet(res: AeatRawResponse): string {
  return res.text.slice(0, 4096);
}

function parseIdentityProbe(res: AeatRawResponse): ParsedEndpointResult {
  if (!res.certAccepted) {
    return {
      ok: false,
      data: { status: res.status, certAccepted: false },
      summary: 'AEAT did not accept the cert — request was redirected to a Cl@ve / login landing page.',
      rawSnippet: snippet(res),
    };
  }
  // The sede portal personal-area landing page contains the user's NIF + name
  // in the top-right header when cert auth succeeds.
  const nifMatch  = res.text.match(/\b([XYZ]?\d{7,8}[A-Z])\b/);
  const nameMatch = res.text.match(/<title[^>]*>([^<]+)<\/title>/i);
  return {
    ok: true,
    data: {
      status:        res.status,
      certAccepted:  true,
      detectedNif:   nifMatch ? nifMatch[1] : null,
      pageTitle:     nameMatch ? nameMatch[1].trim() : null,
    },
    summary: `Cert accepted by AEAT (HTTP ${res.status}). ${nifMatch ? `Detected NIF ${nifMatch[1]} on page.` : ''}`.trim(),
  };
}

function parsePersonalArea(res: AeatRawResponse): ParsedEndpointResult {
  const ok = res.certAccepted && res.status >= 200 && res.status < 300;
  if (!ok) {
    return {
      ok: false,
      data: { status: res.status, certAccepted: res.certAccepted },
      summary: `Personal area unreachable (HTTP ${res.status}).`,
      rawSnippet: snippet(res),
    };
  }
  // Pull links visible in the menu — gives us a sanity check on what
  // sections AEAT exposes for this user (autonomo / Beckham / etc all
  // get different menu trees).
  const linkRx = /<a\s+[^>]*href="([^"]+)"[^>]*>([^<]{2,120})<\/a>/gi;
  const sections: Array<{ href: string; label: string }> = [];
  for (const m of res.text.matchAll(linkRx)) {
    const href = m[1];
    const label = m[2].replace(/\s+/g, ' ').trim();
    if (!label) continue;
    if (/declarac|modelo|notific|expedient|censo|datos\s+fiscales|certificad|borrador|renta/i.test(label)) {
      sections.push({ href, label });
    }
    if (sections.length >= 40) break;
  }
  return {
    ok: true,
    data: { status: res.status, sectionsCount: sections.length, sections: sections.slice(0, 40) },
    summary: `Personal area loaded with ${sections.length} relevant section links.`,
  };
}

function parseCenso(res: AeatRawResponse): ParsedEndpointResult {
  if (!res.certAccepted) return {
    ok: false, data: { status: res.status }, summary: 'Censo: cert not accepted.', rawSnippet: snippet(res),
  };
  // Modelo 030 / Censo extracts: fiscal address, IAE epígrafes, alta date.
  // First-pass regex extraction — gets refined as we see real pages.
  const addressMatch  = res.text.match(/Domicilio\s+fiscal\s*[:\-]?\s*<[^>]+>\s*([^<]{5,200})</i);
  const epigrafeMatch = res.text.match(/Ep[íi]grafe[s]?\s+IAE\s*[:\-]?\s*([0-9A-Z, .\-/]{2,100})/i);
  const altaMatch     = res.text.match(/Fecha\s+de?\s+alta\s*[:\-]?\s*([0-3]?\d[\/\.\-][01]?\d[\/\.\-]\d{4})/i);
  const epigrafes = epigrafeMatch
    ? epigrafeMatch[1].split(/[,;]\s*/).map((s) => s.trim()).filter(Boolean)
    : [];
  const ok = !!(addressMatch || epigrafes.length > 0 || altaMatch);
  return {
    ok,
    data: {
      status:       res.status,
      fiscalAddress: addressMatch ? addressMatch[1].trim() : null,
      iaeEpigrafes: epigrafes,
      altaDate:     altaMatch ? altaMatch[1] : null,
    },
    summary: ok
      ? `Censo: ${epigrafes.length} IAE epígrafe(s)${altaMatch ? `, alta ${altaMatch[1]}` : ''}.`
      : 'Censo page reached but parser found no recognisable fields — capture saved for review.',
    rawSnippet: ok ? undefined : snippet(res),
  };
}

function parseFilingsHistory(res: AeatRawResponse): ParsedEndpointResult {
  if (!res.certAccepted) return {
    ok: false, data: { status: res.status }, summary: 'Filings: cert not accepted.', rawSnippet: snippet(res),
  };
  // Look for table rows of the form "<td>2024</td><td>Modelo 303 ...</td>"
  const filingRx = /<tr[^>]*>[\s\S]{0,400}?(\d{4})[\s\S]{0,80}?Modelo\s*0?(\d{2,3})[\s\S]{0,400}?<\/tr>/gi;
  const filings: Array<{ year: string; modelo: string }> = [];
  for (const m of res.text.matchAll(filingRx)) {
    filings.push({ year: m[1], modelo: m[2] });
    if (filings.length >= 200) break;
  }
  return {
    ok:    filings.length > 0,
    data:  { status: res.status, filingsCount: filings.length, filings: filings.slice(0, 200) },
    summary: filings.length > 0
      ? `Filings history: ${filings.length} entries detected.`
      : 'Filings page reached but parser found 0 entries — capture saved for review.',
    rawSnippet: filings.length === 0 ? snippet(res) : undefined,
  };
}

function parseNotifications(res: AeatRawResponse): ParsedEndpointResult {
  if (!res.certAccepted) return {
    ok: false, data: { status: res.status }, summary: 'Notifications: cert not accepted.', rawSnippet: snippet(res),
  };
  // Notifications table — rows with date, subject, read/unread indicator.
  const notifRx = /<tr[^>]*>[\s\S]{0,200}?([0-3]?\d[\/\.\-][01]?\d[\/\.\-]\d{4})[\s\S]{0,400}?<\/tr>/gi;
  const rows: Array<{ date: string; raw: string }> = [];
  for (const m of res.text.matchAll(notifRx)) {
    rows.push({ date: m[1], raw: m[0].slice(0, 200) });
    if (rows.length >= 50) break;
  }
  return {
    ok: rows.length > 0,
    data: { status: res.status, count: rows.length, rows: rows.slice(0, 50) },
    summary: rows.length > 0
      ? `Notifications inbox: ${rows.length} entries detected.`
      : 'Notifications page reached but parser found 0 entries — capture saved for review.',
    rawSnippet: rows.length === 0 ? snippet(res) : undefined,
  };
}

function parseDeudas(res: AeatRawResponse): ParsedEndpointResult {
  if (!res.certAccepted) return {
    ok: false, data: { status: res.status }, summary: 'Deudas: cert not accepted.', rawSnippet: snippet(res),
  };
  // Plain-text view (Playwright renders innerText so we don't have to dance
  // through HTML tags). AEAT's deudas page either says "no tiene deuda
  // pendiente / no existen deudas / no consta deuda" (clean) or lists
  // rows with importe €.
  const t = stripTags(res.text);
  const cleanRx = /no\s+(?:tiene|existe|figura|consta)n?\s+deud|sin\s+deudas?\s+pendientes?|no\s+hay\s+deudas?/i;
  const debtLineRx = /([\d]{1,3}(?:\.[\d]{3})*,[\d]{2})\s*€/g;
  const aplazaRx = /aplazamiento|fraccionamiento|moratoria/i;

  const isClean = cleanRx.test(t);
  const importes: string[] = [];
  for (const m of t.matchAll(debtLineRx)) {
    importes.push(m[1]);
    if (importes.length >= 30) break;
  }
  const totalEur = importes.length > 0 ? importes.reduce((s, v) => s + parseSpanishEuros(v), 0) : 0;
  const hasAplaza = aplazaRx.test(t);

  return {
    ok: true,
    data: {
      status:          res.status,
      clean:           isClean && totalEur === 0,
      totalDebtEur:    totalEur > 0 ? totalEur.toFixed(2) : null,
      debtLineCount:   importes.length,
      hasAplazamiento: hasAplaza,
    },
    summary: isClean && totalEur === 0
      ? 'Estar al corriente — sin deudas con AEAT.'
      : totalEur > 0
        ? `Deuda total observada: €${totalEur.toFixed(2)} en ${importes.length} línea(s)${hasAplaza ? ' (aplazamiento activo)' : ''}.`
        : 'Deudas: estado indeterminado — capture saved.',
    rawSnippet: (!isClean && totalEur === 0) ? snippet(res) : undefined,
  };
}

function stripTags(html: string): string {
  return html.replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseSpanishEuros(s: string): number {
  // "1.234,56" → 1234.56 ;  "789,00" → 789.00
  return parseFloat(s.replace(/\./g, '').replace(',', '.')) || 0;
}

function parseExpedientes(res: AeatRawResponse): ParsedEndpointResult {
  if (!res.certAccepted) return {
    ok: false, data: { status: res.status }, summary: 'Expedientes: cert not accepted.', rawSnippet: snippet(res),
  };
  // Each expediente row in the table has a procedure code + status + date.
  // Capture procedure codes (e.g. G123, A09, RC, REC) + state text.
  const rowRx = /<tr[^>]*>[\s\S]{0,150}?(En\s+tramitaci[óo]n|Finalizado|Cerrado|Pendiente|Iniciado|Resuelto)[\s\S]{0,400}?<\/tr>/gi;
  const rows: Array<{ status: string; raw: string }> = [];
  for (const m of res.text.matchAll(rowRx)) {
    rows.push({ status: m[1], raw: m[0].slice(0, 200) });
    if (rows.length >= 60) break;
  }
  const openCount = rows.filter((r) => /En\s+tramit|Pendient|Iniciado/i.test(r.status)).length;
  return {
    ok: rows.length > 0,
    data: { status: res.status, total: rows.length, open: openCount, rows: rows.slice(0, 30) },
    summary: rows.length > 0
      ? `Mis expedientes: ${rows.length} totales (${openCount} abiertos).`
      : 'Expedientes page reached but parser found 0 rows — capture saved.',
    rawSnippet: rows.length === 0 ? snippet(res) : undefined,
  };
}

function parseVies(res: AeatRawResponse): ParsedEndpointResult {
  if (!res.certAccepted) return {
    ok: false, data: { status: res.status }, summary: 'VIES: cert not accepted.', rawSnippet: snippet(res),
  };
  const altaRx  = /alta\s+en\s+VIES|operador\s+intracomunitario/i;
  const isActive = altaRx.test(res.text);
  return {
    ok: true,
    data: { status: res.status, viesActive: isActive },
    summary: isActive ? 'Censo VIES activo — operador intracomunitario.' : 'No consta alta en VIES.',
  };
}

function parseAvales(res: AeatRawResponse): ParsedEndpointResult {
  if (!res.certAccepted) return {
    ok: false, data: { status: res.status }, summary: 'Avales: cert not accepted.', rawSnippet: snippet(res),
  };
  const rowRx = /<tr[^>]*>[\s\S]{0,500}?aval[\s\S]{0,200}?<\/tr>/gi;
  let count = 0;
  for (const _ of res.text.matchAll(rowRx)) count += 1;
  return {
    ok: true,
    data: { status: res.status, count },
    summary: count > 0 ? `${count} aval(es) registrado(s) ante AEAT.` : 'No constan avales depositados.',
  };
}

function parseDocumentosPendientes(res: AeatRawResponse): ParsedEndpointResult {
  if (!res.certAccepted) return {
    ok: false, data: { status: res.status }, summary: 'Documentos pendientes: cert not accepted.', rawSnippet: snippet(res),
  };
  const rowRx = /<tr[^>]*>[\s\S]{0,200}?([0-3]?\d[\/\.\-][01]?\d[\/\.\-]\d{4})[\s\S]{0,400}?<\/tr>/gi;
  const rows: Array<{ date: string }> = [];
  for (const m of res.text.matchAll(rowRx)) {
    rows.push({ date: m[1] });
    if (rows.length >= 30) break;
  }
  return {
    ok: rows.length > 0,
    data: { status: res.status, count: rows.length, rows: rows.slice(0, 20) },
    summary: rows.length > 0
      ? `${rows.length} documento(s) pendiente(s) de firma.`
      : 'No hay documentos pendientes de firma (o parser no detectó la tabla).',
    rawSnippet: rows.length === 0 ? snippet(res) : undefined,
  };
}

function parseDatosFiscales(res: AeatRawResponse): ParsedEndpointResult {
  if (!res.certAccepted) return {
    ok: false, data: { status: res.status }, summary: 'Datos fiscales: cert not accepted.', rawSnippet: snippet(res),
  };
  // Datos fiscales for Renta — totals reported by third parties. Match the
  // Spanish-formatted euro pattern strictly (digits, optional thousands dot,
  // mandatory comma decimal) to avoid grabbing punctuation. The page shows
  // sections like "Rendimientos del trabajo personal", "Retenciones e
  // ingresos a cuenta", grouped by payer (Modelo 190 origin).
  const t = stripTags(res.text);
  const moneyRx = /([\d]{1,3}(?:\.[\d]{3})*,[\d]{2})\s*€/;
  const sectionMoney = (label: RegExp): string | null => {
    const block = t.match(new RegExp(label.source + '[\\s\\S]{0,400}', 'i'));
    if (!block) return null;
    const m = block[0].match(moneyRx);
    return m ? m[1] : null;
  };
  const income      = sectionMoney(/Rendimientos?\s+(?:íntegros?\s+)?del\s+trabajo/);
  const retentions  = sectionMoney(/Retencion(?:es)?(?:\s+e\s+ingresos\s+a\s+cuenta)?/);
  const capitalGains= sectionMoney(/Ganancias?\s+patrimonial/);
  const capitalIncome = sectionMoney(/Rendimientos?\s+del\s+capital/);
  const yearMatch   = t.match(/(?:Ejercicio|A[ñn]o)\s*[:#]?\s*(\d{4})/i);
  // Count distinct payers (Modelo 190 originators) — each row corresponds
  // to a NIF + razón social.
  const payerNifRx = /\b([A-Z]\d{8})\b/g;
  const payerNifs = new Set<string>();
  for (const m of t.matchAll(payerNifRx)) { payerNifs.add(m[1]); if (payerNifs.size >= 20) break; }

  const ok = !!(income || retentions || capitalGains || capitalIncome);
  return {
    ok,
    data: {
      status:        res.status,
      year:          yearMatch ? yearMatch[1] : null,
      incomeEur:     income      ? parseSpanishEuros(income).toFixed(2)      : null,
      retentionsEur: retentions  ? parseSpanishEuros(retentions).toFixed(2)  : null,
      capitalGainsEur: capitalGains ? parseSpanishEuros(capitalGains).toFixed(2) : null,
      capitalIncomeEur: capitalIncome ? parseSpanishEuros(capitalIncome).toFixed(2) : null,
      payerNifs:     Array.from(payerNifs),
      payerCount:    payerNifs.size,
      // Legacy fields retained for graph node compat
      income:        income ?? null,
      retentions:    retentions ?? null,
    },
    summary: ok
      ? `Datos fiscales ${yearMatch?.[1] ?? '?'}: ingresos ${income ?? '?'}€, retenciones ${retentions ?? '?'}€, ${payerNifs.size} pagador(es).`
      : 'Datos fiscales page reached but parser found no recognisable money fields.',
    rawSnippet: !ok ? snippet(res) : undefined,
  };
}

function parseApoderamientos(res: AeatRawResponse): ParsedEndpointResult {
  if (!res.certAccepted) return {
    ok: false, data: { status: res.status }, summary: 'Apoderamientos: cert not accepted.', rawSnippet: snippet(res),
  };
  const t = stripTags(res.text);
  // Two sections: "Poderes otorgados" (you granted) + "Poderes recibidos" (you received)
  const nifRx = /\b([XYZ]?\d{7,8}[A-Z]|[A-Z]\d{8})\b/g;
  const otorgados: string[] = [];
  const recibidos: string[] = [];
  const otorgadosBlock = t.match(/Poderes\s+otorgados[\s\S]{0,3000}?(?=Poderes\s+recibidos|$)/i);
  const recibidosBlock = t.match(/Poderes\s+recibidos[\s\S]{0,3000}/i);
  if (otorgadosBlock) {
    for (const m of otorgadosBlock[0].matchAll(nifRx)) {
      if (otorgados.length < 30) otorgados.push(m[1]);
    }
  }
  if (recibidosBlock) {
    for (const m of recibidosBlock[0].matchAll(nifRx)) {
      if (recibidos.length < 30) recibidos.push(m[1]);
    }
  }
  return {
    ok: true,
    data: { status: res.status, granted: otorgados, received: recibidos, grantedCount: otorgados.length, receivedCount: recibidos.length },
    summary: `Apoderamientos: ${otorgados.length} otorgado(s), ${recibidos.length} recibido(s).`,
  };
}

function parseCertificadosCorriente(res: AeatRawResponse): ParsedEndpointResult {
  if (!res.certAccepted) return {
    ok: false, data: { status: res.status }, summary: 'Certificados: cert not accepted.', rawSnippet: snippet(res),
  };
  const t = stripTags(res.text);
  // "Se encuentra al corriente" = clean; "No se encuentra al corriente" = NOT clean.
  const positiveRx = /se\s+encuentra\s+al\s+corriente|certificado\s+positivo|cumple\s+con\s+sus\s+obligaciones/i;
  const negativeRx = /no\s+se\s+encuentra\s+al\s+corriente|certificado\s+negativo|no\s+cumple\s+con/i;
  const positive = positiveRx.test(t);
  const negative = negativeRx.test(t);
  return {
    ok: positive || negative,
    data: {
      status: res.status,
      alCorriente: positive && !negative,
      hasNegative: negative,
    },
    summary: positive && !negative
      ? 'Al corriente con AEAT — certificado positivo disponible.'
      : negative
        ? '⚠ No se encuentra al corriente — certificado negativo.'
        : 'Certificados page reached; estado no determinado.',
    rawSnippet: !(positive || negative) ? snippet(res) : undefined,
  };
}

function parseAplazamientos(res: AeatRawResponse): ParsedEndpointResult {
  if (!res.certAccepted) return {
    ok: false, data: { status: res.status }, summary: 'Aplazamientos: cert not accepted.', rawSnippet: snippet(res),
  };
  const t = stripTags(res.text);
  const emptyRx = /no\s+(tiene|consta|existe)n?\s+aplazamiento|sin\s+aplazamientos?\s+activos?/i;
  const moneyRx = /([\d]{1,3}(?:\.[\d]{3})*,[\d]{2})\s*€/g;
  const isEmpty = emptyRx.test(t);
  const importes: number[] = [];
  for (const m of t.matchAll(moneyRx)) {
    importes.push(parseSpanishEuros(m[1]));
    if (importes.length >= 20) break;
  }
  const total = importes.reduce((s, v) => s + v, 0);
  return {
    ok: true,
    data: {
      status: res.status,
      empty: isEmpty && total === 0,
      lineCount: importes.length,
      totalEur: total > 0 ? total.toFixed(2) : null,
    },
    summary: isEmpty && total === 0
      ? 'Sin aplazamientos / fraccionamientos activos.'
      : total > 0
        ? `${importes.length} aplazamiento(s) por €${total.toFixed(2)}.`
        : 'Aplazamientos page reached; capture saved.',
    rawSnippet: !isEmpty && total === 0 ? snippet(res) : undefined,
  };
}

function parseAlertas(res: AeatRawResponse): ParsedEndpointResult {
  if (!res.certAccepted) return {
    ok: false, data: { status: res.status }, summary: 'Alertas: cert not accepted.', rawSnippet: snippet(res),
  };
  const t = stripTags(res.text);
  const emptyRx = /no\s+(tienes|hay|tiene)\s+alertas?|sin\s+alertas?\s+pendientes?/i;
  // Each alert row usually has a date + a short title.
  const dateRx = /([0-3]?\d\/[01]?\d\/\d{4})/g;
  const dates: string[] = [];
  for (const m of t.matchAll(dateRx)) {
    dates.push(m[1]);
    if (dates.length >= 30) break;
  }
  const isEmpty = emptyRx.test(t);
  return {
    ok: true,
    data: {
      status:    res.status,
      empty:     isEmpty && dates.length === 0,
      count:     dates.length,
      latestDate: dates[0] ?? null,
    },
    summary: isEmpty
      ? 'No tienes alertas pendientes.'
      : `${dates.length} alerta(s) detectada(s).`,
  };
}

function parseRetencionesTerceros(res: AeatRawResponse): ParsedEndpointResult {
  if (!res.certAccepted) return {
    ok: false, data: { status: res.status }, summary: 'Retenciones terceros: cert not accepted.', rawSnippet: snippet(res),
  };
  const t = stripTags(res.text);
  // Each row in Modelo 190 declarations has: pagador NIF, razón social,
  // claves de percepción, importe íntegro, retenciones.
  const payerNifRx = /\b([A-Z]\d{8})\b/g;
  const moneyRx = /([\d]{1,3}(?:\.[\d]{3})*,[\d]{2})\s*€/g;
  const payerNifs: string[] = [];
  for (const m of t.matchAll(payerNifRx)) {
    if (!payerNifs.includes(m[1])) payerNifs.push(m[1]);
    if (payerNifs.length >= 20) break;
  }
  const moneys: number[] = [];
  for (const m of t.matchAll(moneyRx)) {
    moneys.push(parseSpanishEuros(m[1]));
    if (moneys.length >= 30) break;
  }
  return {
    ok: payerNifs.length > 0 || moneys.length > 0,
    data: {
      status:        res.status,
      payerCount:    payerNifs.length,
      payerNifs,
      reportedCount: moneys.length,
      reportedTotal: moneys.reduce((s, v) => s + v, 0).toFixed(2),
    },
    summary: payerNifs.length > 0
      ? `${payerNifs.length} pagador(es) declararon retenciones por ti (Modelo 190).`
      : 'Retenciones de terceros: ningún pagador detectado en el último ejercicio.',
    rawSnippet: payerNifs.length === 0 ? snippet(res) : undefined,
  };
}

// ---------------------------------------------------------------------------
// Catalog — the order the driver iterates
// ---------------------------------------------------------------------------

export const AEAT_ENDPOINTS: Endpoint[] = [
  {
    id:       'identity_probe',
    title:    'Identity probe (cert recognised)',
    host:     'sede.agenciatributaria.gob.es',
    path:     '/Sede/area-personal.html',
    mode:     'mtls',          // landing page is static-enough for raw mTLS
    essential: true,
    parse:    parseIdentityProbe,
  },
  {
    id:       'personal_area',
    title:    'Mi área personal (hub)',
    host:     'sede.agenciatributaria.gob.es',
    // The actual user-data hub — distinct from the /area-personal.html topic
    // landing. Contains links to Mis datos censales / notifications /
    // expedientes / documents.
    path:     '/Sede/mi-area-personal.html',
    mode:     'headless',
    essential: false,
    parse:    parsePersonalArea,
  },
  {
    id:       'censo',
    title:    'Mis datos censales (Modelo 030)',
    host:     'www1.agenciatributaria.gob.es',
    // Real authenticated endpoint discovered from the expedientes resumen
    // page on 2026-05-19. The nifRepresentado query param is filled by the
    // DialogoRepresentacion step at runtime — we just navigate without it.
    path:     '/wlpl/BUGC-JDIT/MdcAcceso',
    mode:     'headless',
    essential: false,
    parse:    parseCenso,
  },
  {
    id:       'filings_history',
    title:    'Declaraciones presentadas (filings history)',
    host:     'www1.agenciatributaria.gob.es',
    // Real authenticated endpoint discovered 2026-05-19. The actual link
    // also passes NIFOBLIGADO + MODELO + EJERCICIO query params; passing
    // them empty returns the unfiltered "all your filings" view.
    path:     '/wlpl/SCEJ-MANT/CONSUL/index.zul?MODELO=&EJERCICIO=0',
    mode:     'headless',
    essential: false,
    parse:    parseFilingsHistory,
  },
  {
    id:       'notifications',
    title:    'Notificaciones y comunicaciones no leídas (resumen)',
    host:     'www1.agenciatributaria.gob.es',
    // Real authenticated inbox endpoint discovered 2026-05-19 — the public
    // /Sede/procedimientoini/ZN01.shtml shown earlier was the help page.
    path:     '/wlpl/GNNO-JDIT/ResumenInteresados',
    mode:     'headless',
    essential: false,
    parse:    parseNotifications,
  },
  {
    id:       'datos_fiscales',
    title:    'Datos fiscales para la Renta',
    host:     'sede.agenciatributaria.gob.es',
    path:     '/Sede/Renta.html',
    mode:     'headless',
    essential: false,
    parse:    parseDatosFiscales,
  },
  {
    id:       'deudas',
    title:    'Deudas, apremios, embargos, subastas y concursos',
    host:     'sede.agenciatributaria.gob.es',
    // Updated 2026-05-19 — AEAT sede 2.0 collapsed all debt services under
    // this single landing page. The legacy /wlpl/BKDM-PSGH/ConsultaDeudas
    // path now 404s. Verified empirically against this tenant's personal-
    // area menu.
    path:     '/Sede/deudas-apremios-embargos-subastas.html',
    mode:     'headless',
    essential: false,
    parse:    parseDeudas,
  },
  {
    id:       'expedientes',
    title:    'Mis expedientes (tramitaciones)',
    host:     'sede.agenciatributaria.gob.es',
    path:     '/static_files/common/html/selector_acceso/SelectorAccesos.html?rep=S&ref=%2Fwlpl%2FTEWV-CORE%2FResumenVlt&aut=CP',
    mode:     'headless',
    essential: false,
    parse:    parseExpedientes,
  },
  {
    id:       'vies',
    title:    'Censo VIES (operador intracomunitario)',
    host:     'sede.agenciatributaria.gob.es',
    // The old /wlpl/CENS-VIES/ConsultaVIES path returns 404. The current
    // sede 2.0 landing for VIES inscription is under censo / Modelo 036.
    // Until the schema-driven discovery node is wired, use the censo path
    // and let the LLM extractor detect VIES alta from Modelo 036/030 content.
    path:     '/Sede/iva/iva-comercio-exterior/registro-operadores-intracomunitarios-roi.html',
    mode:     'headless',
    essential: false,
    parse:    parseVies,
  },
  {
    id:       'avales',
    title:    'Avales y garantías depositadas',
    host:     'sede.agenciatributaria.gob.es',
    // Legacy /wlpl/AVAL-AVAL 404s. sede 2.0 absorbs into garantías section
    // under recaudación.
    path:     '/Sede/recaudacion/garantias.html',
    mode:     'headless',
    essential: false,
    parse:    parseAvales,
  },
  {
    id:       'documentos_pendientes',
    title:    'Documentos pendientes de firma',
    host:     'sede.agenciatributaria.gob.es',
    path:     '/Sede/procedimientoini/ZZ37.shtml',
    mode:     'headless',
    essential: false,
    parse:    parseDocumentosPendientes,
  },
  // ── Expanded catalog 2026-05-19 ──────────────────────────────────────────
  {
    id:       'apoderamientos',
    title:    'Apoderamientos · representantes y poderdantes',
    host:     'sede.agenciatributaria.gob.es',
    // sede 2.0 landing for apoderamientos. Legacy /wlpl/OVCT-APOD path 404s.
    path:     '/Sede/colaboradores-asesores-otros-profesionales/apoderamientos.html',
    mode:     'headless',
    essential: false,
    parse:    parseApoderamientos,
  },
  {
    id:       'certificados_corriente',
    title:    'Certificado de estar al corriente de obligaciones tributarias',
    host:     'sede.agenciatributaria.gob.es',
    // Legacy /wlpl/REDF-CALC path 404s. sede 2.0 surface lives under
    // certificados-tributarios — the actual issue/verify form is a JS app.
    path:     '/Sede/certificados-tributarios.html',
    mode:     'headless',
    essential: false,
    parse:    parseCertificadosCorriente,
  },
  {
    id:       'aplazamientos',
    title:    'Aplazamientos / fraccionamientos solicitados',
    host:     'sede.agenciatributaria.gob.es',
    // Legacy /wlpl/APCS-APLA path 404s. sede 2.0 absorbed aplazamientos into
    // the deudas landing — keep a distinct concept node but point at the
    // same landing page for now; LLM extractor disambiguates.
    path:     '/Sede/deudas-apremios-embargos-subastas/aplazamiento-fraccionamiento.html',
    mode:     'headless',
    essential: false,
    parse:    parseAplazamientos,
  },
  {
    id:       'alertas',
    title:    'Mis alertas (vencimientos + recordatorios)',
    host:     'www1.agenciatributaria.gob.es',
    path:     '/wlpl/IIIC-ALER/SvObtAlertas',
    mode:     'headless',
    essential: false,
    parse:    parseAlertas,
  },
  {
    id:       'retenciones_terceros',
    title:    'Retenciones e ingresos a cuenta declaradas por terceros (Modelo 190)',
    host:     'sede.agenciatributaria.gob.es',
    // Lives inside Datos fiscales — same backend, different anchor (Renta web)
    path:     '/Sede/Renta.html#retenciones',
    mode:     'headless',
    essential: false,
    parse:    parseRetencionesTerceros,
  },
];
