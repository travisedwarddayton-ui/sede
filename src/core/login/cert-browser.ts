/**
 * Generalized cert-injected browser primitive — generalisation of
 * src/core/aeat/headless-fetch.ts so any gov portal can be authenticated.
 *
 * Caller supplies a list of origins to authorise the cert for; we launch a
 * local Chromium with clientCertificates scoped to those origins and
 * navigate the supplied URLs in sequence. Fail-soft per-URL.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { chromium, type Browser, type BrowserContext } from 'playwright-core';
import { getCertPfxForTenant } from '../aeat/mtls-client.js';
import type { CapturedPage } from './types.js';

const CHROMIUM_PATH = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ?? '/usr/bin/chromium-browser';
const SERVER_P12_PASSPHRASE = 'sede-internal';
const DEFAULT_NAV_TIMEOUT = 30_000;
const DEFAULT_NETWORK_IDLE_TIMEOUT = 4_000;

export interface CertBrowserFetchInput {
  tenantId: string;
  /** Origins (e.g. 'https://dehu.redsara.es') to authorise the cert for. */
  certOrigins: string[];
  /** URLs (full https://…) to navigate sequentially. */
  urls: string[];
  /** Per-URL selector to wait for (optional). */
  waitForSelector?: Record<string, string>;
  /** Per-URL post-load actions (e.g. click cert-acceptance button). */
  postLoadAction?: Record<string, (page: any) => Promise<void>>;
  /** Multi-step click chain driving SAML / Cl@ve flows. After the initial
   *  navigation, the driver loops: when the current URL matches a step's
   *  matchUrl regex, it tries to click the step's selectors (in order)
   *  and waits for the URL to settle. Loop terminates when no step matches
   *  or maxSteps is hit. Cookies persist across all steps in the chain. */
  authFlow?: AuthFlowStep[];
  /** Max auth-flow iterations before bailing (default 6). */
  authFlowMaxSteps?: number;
  networkIdleMs?: number;
  /** Rules to detect cert-acceptance per URL — returns true when accepted. */
  certAcceptedDetector?: (finalUrl: string, html: string, status: number) => boolean;
}

export interface AuthFlowStep {
  /** Run this step only when the current page URL matches. */
  matchUrl: RegExp;
  /** Selector(s) to try clicking, in order. First one that finds a node wins. */
  clickSelectors: string[];
  /** After clicking, wait until the URL matches this. Optional — falls back
   *  to networkidle if absent. */
  waitForUrl?: RegExp;
  /** Optional descriptive label for logs. */
  label?: string;
}

export async function certBrowserFetch(input: CertBrowserFetchInput): Promise<CapturedPage[]> {
  const pfxBuf = await getCertPfxForTenant(input.tenantId);
  const tmpId  = `${input.tenantId.replace(/[^a-z0-9]/gi, '')}-${randomBytes(6).toString('hex')}`;
  const pfxPath = path.join('/tmp', `cert-login-${tmpId}.p12`);
  await fs.writeFile(pfxPath, pfxBuf, { mode: 0o600 });

  let browser: Browser | undefined;
  let context: BrowserContext | undefined;
  const results: CapturedPage[] = [];

  try {
    browser = await chromium.launch({
      executablePath: CHROMIUM_PATH,
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-blink-features=AutomationControlled'],
    });
    context = await browser.newContext({
      ignoreHTTPSErrors: false,
      userAgent: 'Sede/0.1 (+https://sede-app) CertLogin',
      locale: 'es-ES',
      timezoneId: 'Europe/Madrid',
      clientCertificates: input.certOrigins.map((origin) => ({
        origin,
        pfxPath,
        passphrase: SERVER_P12_PASSPHRASE,
      })),
    });

    const networkIdleMs = input.networkIdleMs ?? DEFAULT_NETWORK_IDLE_TIMEOUT;

    for (const url of input.urls) {
      const t0 = Date.now();
      const page = await context.newPage();
      page.setDefaultNavigationTimeout(DEFAULT_NAV_TIMEOUT);
      let status = 0;
      let finalUrl = url;
      let html = '';
      let title = '';
      let textContent = '';
      let links: Array<{ href: string; label: string }> = [];
      let error: string | undefined;

      try {
        const response = await page.goto(url, { waitUntil: 'domcontentloaded' });
        status = response?.status() ?? 0;
        // Optional wait-for-selector
        const sel = input.waitForSelector?.[url];
        if (sel) {
          await page.waitForSelector(sel, { timeout: networkIdleMs }).catch(() => {});
        }
        // Network idle settle
        await page.waitForLoadState('networkidle', { timeout: networkIdleMs }).catch(() => {});
        // Optional post-load action (e.g. click "Acceder con cert")
        const action = input.postLoadAction?.[url];
        if (action) {
          try { await action(page); } catch (e: any) { error = `post-load: ${e?.message ?? e}`; }
          await page.waitForLoadState('networkidle', { timeout: networkIdleMs }).catch(() => {});
        }

        // Multi-step auth flow — drive click chain (homepage → Cl@ve →
        // cert tile → SAML POST → post-auth landing). Cookies persist on
        // the same context so the SAML round-trip works.
        if (input.authFlow && input.authFlow.length > 0) {
          await driveAuthFlow(page, input.authFlow, input.authFlowMaxSteps ?? 6, networkIdleMs);
        }

        finalUrl = page.url();
        html = await page.content();
        title = await page.title();
        textContent = await page.evaluate(() => {
          const main = document.querySelector('main') ?? document.body;
          return (main?.textContent ?? '').replace(/\s+/g, ' ').trim();
        }).catch(() => '');
        links = await page.$$eval('a[href]', (els) =>
          els.slice(0, 200).map((a: any) => ({
            href: a.href, label: (a.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 120),
          })).filter((l: any) => l.href && !l.href.startsWith('javascript:')),
        ).catch(() => []);
      } catch (e: any) {
        error = e?.message ?? String(e);
      }

      const certAccepted = input.certAcceptedDetector
        ? input.certAcceptedDetector(finalUrl, html, status)
        : defaultCertAcceptedDetector(finalUrl, html, status);

      // A failed portal read used to leave no trace anywhere: the per-URL error
      // was captured on the CapturedPage, dropped by recordSource (which keeps
      // only kind/ok/error for the run as a whole), and never logged. All the
      // operator saw was "cert NOT accepted", which does not distinguish a
      // portal that refused the certificate from one that never answered.
      // Status 0 means no HTTP response at all, so it is logged loudest.
      console.log(`[cert-browser] ${status === 0 ? 'NO RESPONSE' : status} ${url}`
        + (finalUrl !== url ? ` -> ${finalUrl}` : '')
        + ` certAccepted=${certAccepted} in ${Date.now() - t0}ms`
        + (error ? ` :: ${String(error).split('\n')[0].slice(0, 300)}` : ''));

      results.push({
        url,
        finalUrl,
        status,
        ok: status >= 200 && status < 400,
        title,
        certAccepted,
        htmlExcerpt: html.slice(0, 12_000),
        links,
        text: textContent.slice(0, 8_000),
        durationMs: Date.now() - t0,
        ...(error ? { error } : {}),
      });
      await page.close().catch(() => {});
    }
  } finally {
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});
    // Shred the tmp p12.
    try { await fs.unlink(pfxPath); } catch { /* ignore */ }
  }

  return results;
}

/**
 * Drive a multi-step auth click chain on a single Playwright page. Loops
 * up to maxSteps: at each iteration, finds the first step whose matchUrl
 * regex matches the CURRENT page url, tries each click selector in order
 * (first one that finds a node wins), then waits for the next URL.
 *
 * Terminates when no step matches the current URL (we've reached the
 * final post-auth page) OR maxSteps is exceeded.
 */
async function driveAuthFlow(
  page: any,
  steps: AuthFlowStep[],
  maxSteps: number,
  networkIdleMs: number,
): Promise<void> {
  for (let i = 0; i < maxSteps; i++) {
    const currentUrl = page.url();
    const step = steps.find((s) => s.matchUrl.test(currentUrl));
    if (!step) {
      console.log(`[auth-flow] step ${i}: no matching step for url=${currentUrl.slice(0, 100)} — done`);
      return;
    }
    console.log(`[auth-flow] step ${i} (${step.label ?? 'unlabeled'}) on url=${currentUrl.slice(0, 100)}`);

    // Stencil/Angular SPAs hydrate after networkidle on .gob.es portals — wait
    // for the `hydrated` class or 3s, whichever first, so dnt-button web
    // components are actually in the DOM before we try selectors.
    await page.waitForFunction(
      () => document.documentElement.classList.contains('hydrated') || document.readyState === 'complete',
      undefined,
      { timeout: 3_000 },
    ).catch(() => {});

    let clicked = false;
    let clickedVia = '';

    // 1) Playwright locator strategies — `.click()` auto-waits for the element
    //    to be visible+enabled, so we use it directly instead of gating on a
    //    no-wait `count()` call (the previous bug — count() ignores timeout
    //    and returns 0 instantly when the SPA hasn't hydrated yet).
    for (const sel of step.clickSelectors) {
      try {
        await page.locator(sel).first().click({ timeout: 2_500 });
        clicked = true;
        clickedVia = `locator:${sel}`;
        break;
      } catch { /* try next */ }
    }

    // 2) Shadow-DOM-piercing text traversal fallback. Walks every shadow root
    //    and tries to find an element whose visible text matches a known
    //    auth-CTA phrase, then dispatches a synthetic click on it.
    if (!clicked) {
      const candidatePhrases = ['Acceder a DEHú', 'Acceder', 'Certificado electrónico', 'DNIe / Certificado electrónico', 'Continuar', 'Aceptar'];
      const result = await page.evaluate((phrases: string[]) => {
        const visit = (root: Document | ShadowRoot): HTMLElement | null => {
          const all = root.querySelectorAll('*');
          for (const el of Array.from(all)) {
            const txt = (el.textContent || '').trim();
            for (const phrase of phrases) {
              if (txt && txt.length < 100 && txt.includes(phrase)) {
                // Find the deepest clickable element
                let target: Element = el;
                while (target.children.length === 1 && target.firstElementChild) {
                  target = target.firstElementChild;
                }
                return target as HTMLElement;
              }
            }
            const sh = (el as any).shadowRoot as ShadowRoot | null;
            if (sh) {
              const inner = visit(sh);
              if (inner) return inner;
            }
          }
          return null;
        };
        const target = visit(document);
        if (target) {
          target.click();
          return target.tagName + ':' + (target.textContent || '').trim().slice(0, 40);
        }
        return null;
      }, candidatePhrases).catch(() => null);
      if (result) {
        clicked = true;
        clickedVia = `shadow-traversal:${result}`;
      }
    }

    if (!clicked) {
      console.warn(`[auth-flow] step ${i} (${step.label ?? 'unlabeled'}): no clickable element matched on ${currentUrl.slice(0, 100)}`);
      return;
    }
    console.log(`[auth-flow]   clicked via ${clickedVia}`);

    if (step.waitForUrl) {
      await page.waitForURL(step.waitForUrl, { timeout: networkIdleMs * 2 }).catch(() => {});
    }
    await page.waitForLoadState('networkidle', { timeout: networkIdleMs }).catch(() => {});
    const newUrl = page.url();
    if (newUrl === currentUrl) {
      console.warn(`[auth-flow] step ${i}: URL didn't change after click (still ${newUrl.slice(0, 100)})`);
    } else {
      console.log(`[auth-flow] step ${i}: navigated to ${newUrl.slice(0, 100)}`);
    }
  }
}

function defaultCertAcceptedDetector(finalUrl: string, html: string, status: number): boolean {
  if (status === 401 || status === 403) return false;
  // Common Cl@ve redirect signals — these mean cert was NOT accepted.
  if (/clave\.gob\.es/i.test(finalUrl)) return false;
  if (/\/clave\//i.test(finalUrl)) return false;
  if (/Identifíquese con Cl@ve|seleccione cómo identificarse/i.test(html)) return false;
  // 200 + no Cl@ve redirect = cert accepted (best-effort).
  return status >= 200 && status < 400;
}
