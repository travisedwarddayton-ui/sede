/**
 * Headless cert-injected fetcher for AEAT sede 2.0 (and any other JS-rendered
 * cert-auth portal). Runs a real Chromium with the tenant's P12 loaded into
 * the Playwright context's clientCertificates list, navigates the URL, waits
 * for the SPA to render, returns the post-JS HTML + a structured DOM scrape.
 *
 * Invisible to the user — runs server-side in the existing browserless
 * container. The user never sees a browser window.
 *
 * Cert lifecycle:
 *   1. Unseal P12 from GCP KMS (in-memory cache reused across the session)
 *   2. Write to /tmp/aeat-<tenantId>-<randomId>.p12 with mode 0600
 *   3. Pass `pfxPath` + `passphrase` to Playwright newContext
 *   4. On finally, shred + unlink the tmp file
 *
 * The temp file lives in the sede container's filesystem, not exposed to
 * other tenants or to the browserless container. Playwright's
 * clientCertificates handling injects the cert via Playwright's own
 * network layer, so the remote browser doesn't see the raw key material.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { chromium, type Browser, type BrowserContext } from 'playwright-core';
import { getCertPfxForTenant } from './mtls-client.js';

const CHROMIUM_PATH = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ?? '/usr/bin/chromium-browser';
const SERVER_P12_PASSPHRASE = 'sede-internal';
const DEFAULT_NAV_TIMEOUT = 30_000;
const DEFAULT_NETWORK_IDLE_TIMEOUT = 4_000;

export interface HeadlessFetchInput {
  tenantId: string;
  /** List of URLs (full https://…) to navigate sequentially. */
  urls: string[];
  /** Custom selectors to wait for per-URL (optional, indexed by URL). */
  waitForSelector?: Record<string, string>;
  /** ms to wait for network-idle on each page. Default 4s. */
  networkIdleMs?: number;
}

export interface HeadlessFetchPage {
  url:         string;
  finalUrl:    string;    // after JS-driven redirects
  status:      number;
  ok:          boolean;
  /** Rendered HTML after JS executes. */
  html:        string;
  /** Title from the rendered DOM. */
  title:       string;
  /** Every <a> link with visible text — used to discover real data endpoints. */
  links:       Array<{ href: string; label: string }>;
  /** Plain visible text of <main> or <body>, truncated to 8 KB. */
  text:        string;
  /** True if the cert was consumed (no Cl@ve redirect / login landing). */
  certAccepted: boolean;
  durationMs:  number;
  error?:      string;
}

export async function headlessFetch(input: HeadlessFetchInput): Promise<HeadlessFetchPage[]> {
  // 1) Unseal the cert (in-memory cached) and write to a tmp file we control.
  const pfxBuf = await getCertPfxForTenant(input.tenantId);
  const tmpId  = `${input.tenantId.replace(/[^a-z0-9]/gi, '')}-${randomBytes(6).toString('hex')}`;
  const pfxPath = path.join('/tmp', `aeat-${tmpId}.p12`);
  await fs.writeFile(pfxPath, pfxBuf, { mode: 0o600 });

  let browser: Browser | undefined;
  let context: BrowserContext | undefined;
  const results: HeadlessFetchPage[] = [];

  try {
    // 2) Launch a local Chromium inside the sede container. We can't use
    //    chromium.connectOverCDP() to the browserless container because
    //    Playwright's clientCertificates feature spins up a local HTTP
    //    proxy that the browser routes through — and a remote browser
    //    can't reach localhost:port on the sede container. Local launch
    //    means proxy + browser share the same network namespace.
    browser = await chromium.launch({
      executablePath: CHROMIUM_PATH,
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-blink-features=AutomationControlled',
      ],
    });

    // 3) New isolated context with the cert injected. AEAT is the only
    //    origin we authorise this cert for, to scope blast radius.
    context = await browser.newContext({
      ignoreHTTPSErrors: false,
      userAgent: 'Sede/0.1 (+https://sede-app) HeadlessFetch',
      locale: 'es-ES',
      timezoneId: 'Europe/Madrid',
      clientCertificates: [
        {
          origin:      'https://sede.agenciatributaria.gob.es',
          pfxPath,
          passphrase:  SERVER_P12_PASSPHRASE,
        },
        // AEAT splits authenticated endpoints across www1/www2 — the cert
        // tile redirects via /wlpl/OVCT-CXEW/DialogoRepresentacion on www1.
        // Verified empirically 2026-05-19.
        {
          origin:      'https://www1.agenciatributaria.gob.es',
          pfxPath,
          passphrase:  SERVER_P12_PASSPHRASE,
        },
        {
          origin:      'https://www2.agenciatributaria.gob.es',
          pfxPath,
          passphrase:  SERVER_P12_PASSPHRASE,
        },
      ],
    });

    // 4) Walk each URL sequentially. Failures don't abort the whole batch —
    //    each page becomes its own result with error captured.
    for (const url of input.urls) {
      const startedAt = Date.now();
      const page = await context.newPage();
      let status = 0;
      let finalUrl = url;
      let html = '';
      let title = '';
      let links: Array<{ href: string; label: string }> = [];
      let text = '';
      let certAccepted = true;
      let error: string | undefined;

      try {
        const response = await page.goto(url, { waitUntil: 'load', timeout: DEFAULT_NAV_TIMEOUT });
        status = response?.status() ?? 0;
        finalUrl = page.url();

        // Detect Cl@ve / cert-rejection redirect.
        if (/clave|signin|login|REQUEST_AUTH/i.test(finalUrl)) certAccepted = false;

        // Let the SPA settle.
        try {
          await page.waitForLoadState('networkidle', { timeout: input.networkIdleMs ?? DEFAULT_NETWORK_IDLE_TIMEOUT });
        } catch { /* network-idle is best-effort; continue with what we have */ }

        // SelectorAccesos intermediary — AEAT's "choose auth method" page.
        // With our cert pre-loaded in the Playwright context, the
        // "Acceder con certificado" path works in one click; we just
        // need to find and click that anchor, then wait for the redirect
        // to the protected /wlpl/ URL.
        if (/SelectorAccesos/i.test(page.url())) {
          const clicked = await tryClickCertificateOption(page);
          if (clicked) {
            try {
              await page.waitForLoadState('load', { timeout: 15_000 });
              await page.waitForLoadState('networkidle', { timeout: input.networkIdleMs ?? DEFAULT_NETWORK_IDLE_TIMEOUT });
            } catch { /* keep going with whatever rendered */ }
            status = 200;   // we followed through; the new URL's status replaces the selector's
            finalUrl = page.url();
          }
        }

        // Representation dialog interstitial — AEAT asks "act in own name or
        // as representative?". Default: own name. Click CONFIRMAR to proceed.
        // Discovered empirically 2026-05-19 on www1.agenciatributaria.gob.es/
        // wlpl/OVCT-CXEW/DialogoRepresentacion?ref=...
        if (/DialogoRepresentacion/i.test(page.url())) {
          await tryClickActuarEnNombrePropio(page);
          finalUrl = page.url();
        }

        // Optional URL-specific wait
        const sel = input.waitForSelector?.[url];
        if (sel) {
          try { await page.waitForSelector(sel, { timeout: 6_000 }); } catch { /* keep going */ }
        }

        // page.content() races with in-flight navigation triggered by the
        // dialog click (POST-redirect-GET on some AEAT endpoints). Retry up
        // to 3 times with a domcontentloaded gate between attempts. Empirical
        // fix 2026-05-19 — fixes filings/deudas/avales endpoints.
        html = await getContentWithRetry(page, 3);
        title = await page.title().catch(() => '');
        finalUrl = page.url();

        links = await page.$$eval('a[href]', (anchors) => anchors
          .map((a) => ({
            href:  (a as HTMLAnchorElement).getAttribute('href') ?? '',
            label: ((a as HTMLElement).innerText ?? (a as HTMLElement).textContent ?? '').replace(/\s+/g, ' ').trim(),
          }))
          .filter((l) => l.label.length >= 2 && l.href.length >= 1 && !l.href.startsWith('#') && !l.href.startsWith('javascript:'))
          .slice(0, 200));

        text = await page.evaluate(() => {
          const main = document.querySelector('main') as HTMLElement | null;
          const root = main ?? document.body;
          return (root.innerText ?? '').slice(0, 8192);
        });
      } catch (err: any) {
        error = String(err?.message ?? err).slice(0, 300);
      } finally {
        await page.close().catch(() => {});
      }

      results.push({
        url,
        finalUrl,
        status,
        ok: !error && status >= 200 && status < 400,
        html,
        title,
        links,
        text,
        certAccepted,
        durationMs: Date.now() - startedAt,
        error,
      });
    }
  } finally {
    // 5) Clean up — close context + browser, shred the temp cert file.
    try { await context?.close(); }   catch { /* ignore */ }
    try { await browser?.close(); }   catch { /* ignore */ }
    try {
      // Overwrite with random bytes before unlink (cheap shred).
      await fs.writeFile(pfxPath, randomBytes(Math.min(pfxBuf.length, 1024)), { mode: 0o600 });
      await fs.unlink(pfxPath);
    } catch { /* tmp will be cleaned anyway */ }
  }

  return results;
}

/**
 * SelectorAccesos has an anchor labelled "Acceder con certificado o DNIe"
 * (or close variations across AEAT redesigns). Click the first matching
 * anchor or button — falls back to the most likely visible one.
 *
 * Returns true if a click happened; false if nothing matched.
 */
/**
 * After cert acceptance, AEAT routes through an interstitial at
 * /wlpl/OVCT-CXEW/DialogoRepresentacion asking "act in own name or as
 * representative?". The "propio" radio is already checked by default; we
 * just submit. Verified empirically 2026-05-19.
 *
 * After CONFIRMAR, the page POSTs and is redirected to the protected
 * /wlpl/... endpoint. We wait for the URL to leave DialogoRepresentacion
 * so the caller sees the final page.
 */
async function tryClickActuarEnNombrePropio(page: import('playwright-core').Page): Promise<boolean> {
  try {
    await page.locator('input#propio[type="radio"]').check({ timeout: 2_000 }).catch(() => {});
    await page.locator('button[type="submit"]:has-text("CONFIRMAR")').first().click({ timeout: 4_000 });
    // Wait for the URL to leave the dialog — the actual ref= endpoint URL
    // is unknown at this layer, so we just confirm we navigated away.
    await page.waitForFunction(
      () => !/DialogoRepresentacion/i.test(location.href),
      undefined,
      { timeout: 15_000 },
    ).catch(() => {});
    await page.waitForLoadState('domcontentloaded', { timeout: 15_000 }).catch(() => {});
    await page.waitForLoadState('networkidle', { timeout: 8_000 }).catch(() => {});
    return true;
  } catch {
    return false;
  }
}

/**
 * Retry page.content() up to N times — Playwright throws "page is navigating
 * and changing content" when content() races with a redirect. The fix is to
 * wait for domcontentloaded between attempts.
 */
async function getContentWithRetry(page: import('playwright-core').Page, attempts: number): Promise<string> {
  let lastErr: any;
  for (let i = 0; i < attempts; i++) {
    try {
      return await page.content();
    } catch (e: any) {
      lastErr = e;
      await page.waitForLoadState('domcontentloaded', { timeout: 8_000 }).catch(() => {});
      await new Promise((r) => setTimeout(r, 400));
    }
  }
  throw lastErr;
}

async function tryClickCertificateOption(page: import('playwright-core').Page): Promise<boolean> {
  // AEAT's SelectorAccesos was redesigned mid-2026: `autoriza-C` is now a
  // DIV id wrapping the actual button (which has no id of its own, only
  // class `btn btn-outline-primary w-100`). The legacy `button#autoriza-C`
  // selector matches nothing. Verified empirically 2026-05-19.
  //
  // Page text on cert button:  "Certificado o DNI electrónico"
  // Help button (must skip):   "¿Qué es Certificado electrónico"
  const selectors = [
    // Most precise: the primary button inside the cert section div.
    'div#autoriza-C button.btn-outline-primary',
    'div#autoriza-C button:not(.btn-outline-secondary)',
    // Text-based fallback — uses Playwright locator (handles shadow DOM /
    // dynamic class names) and excludes the help button explicitly.
    'button.btn-outline-primary:has-text("Certificado o DNI electrónico")',
    'button:has-text("Certificado o DNI electrónico"):not(:has-text("¿Qué es"))',
    'a:has-text("Acceder con certificado")',
    'input[type="submit"][value*="ertificado"]',
  ];
  for (const sel of selectors) {
    try {
      await page.locator(sel).first().click({ timeout: 3_000 });
      return true;
    } catch { /* try next */ }
  }
  return false;
}
