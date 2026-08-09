#!/usr/bin/env node
/**
 * Post-authentication load path — diagnostic routine.
 *
 * WHY THIS EXISTS
 * ---------------
 * "I authenticate and it loops back to the login page" has at least four
 * distinct causes that present identically in a browser. Guessing between them
 * costs a rebuild per guess. This walks the chain in the order the real client
 * walks it and names the first broken link.
 *
 * THE AS-BUILT CHAIN, and where each link can break it
 * ----------------------------------------------------
 *   1  DNS + Cloudflare edge + tunnel ingress + origin alive
 *   2  POST /auth/cert stamps session.certLoginAt and saves BEFORE writing SSE
 *      headers, so Set-Cookie ships with the stream. If `trust proxy` does not
 *      cover the real peer, express-session withholds the cookie here and
 *      EVERYTHING downstream looks like an auth failure while the server logs
 *      a perfectly good login.  <-- the classic
 *   3  The browser returns the cookie and the server resolves the same session
 *   4  The cert-login LangGraph runs 8 nodes; any error node aborts the login
 *   5  establish_session puts `user` on the session
 *   6  GET /dashboard.html — requireAuth redirects to / when session.user is
 *      absent (server-side bounce, visible as a 302)
 *   7  /app.js and /style.css load
 *   8  app.js immediately calls /api/me. requireAuthApi answers 401, and
 *      apiFetch does `location.href = '/'` on 401 — a SECOND bounce that looks
 *      exactly like the first but happens in the client with no 302 anywhere
 *   9  me.onboardingStatus must be 'active', else the onboarding modal covers
 *      the dashboard and the user reports "it didn't load"
 *  10  /api/agents populates the sidebar
 *
 * USAGE
 * -----
 *   ops/diagnose-postauth.mjs                        # stages 1-3 only (no cert)
 *   ops/diagnose-postauth.mjs --p12 <path>           # full run, prompts nothing
 *   SEDE_DIAG_PASSPHRASE=… ops/diagnose-postauth.mjs --p12 <path>
 *   ops/diagnose-postauth.mjs --base http://127.0.0.1:3201   # bypass the edge
 *
 * Comparing an edge run against a --base http://127.0.0.1:3201 run isolates
 * proxy/TLS problems from application problems: if localhost passes and the
 * edge fails at stage 2, it is the proxy-trust chain, not the app.
 *
 * SECRETS: the passphrase is read from argv/env and never printed. Cookie
 * values are truncated. Certificate bytes are never written anywhere.
 */

import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';

// ---------------------------------------------------------------------------
// Args
// ---------------------------------------------------------------------------

function arg(name) {
  const i = process.argv.indexOf(name);
  return i > -1 ? process.argv[i + 1] : undefined;
}

const BASE = (arg('--base') ?? 'https://sede.realtimedata.ai').replace(/\/$/, '');
const P12_PATH = arg('--p12') ?? process.env.SEDE_DIAG_P12 ?? null;
const PASSPHRASE = arg('--passphrase') ?? process.env.SEDE_DIAG_PASSPHRASE ?? '';

// ---------------------------------------------------------------------------
// Minimal cookie jar — behaves like the browser for this one cookie
// ---------------------------------------------------------------------------

const jar = new Map();
let lastSetCookieRaw = null;

function storeSetCookie(res) {
  const raw = res.headers.getSetCookie?.() ?? [];
  if (!raw.length) { lastSetCookieRaw = null; return false; }
  lastSetCookieRaw = raw[0];
  for (const line of raw) {
    const [pair] = line.split(';');
    const idx = pair.indexOf('=');
    if (idx > 0) jar.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim());
  }
  return true;
}

function cookieHeader() {
  return [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
}

function short(v, n = 14) {
  if (!v) return '(none)';
  return v.length > n ? `${v.slice(0, n)}…` : v;
}

async function req(path, opts = {}) {
  const headers = { ...(opts.headers ?? {}) };
  if (jar.size) headers.Cookie = cookieHeader();
  const res = await fetch(BASE + path, { redirect: 'manual', ...opts, headers });
  storeSetCookie(res);
  return res;
}

// ---------------------------------------------------------------------------
// Stage runner
// ---------------------------------------------------------------------------

const results = [];
let ctx = {};          // carries state between stages (nif, sessionId, me, …)

async function stage(id, name, proves, fn) {
  const skipReason = ctx.__skip;
  if (skipReason) {
    results.push({ id, name, status: 'SKIP', detail: skipReason });
    return;
  }
  let out;
  try {
    out = await fn();
  } catch (err) {
    out = { ok: false, detail: String(err?.message ?? err), diagnosis: 'Stage threw — see detail.' };
  }
  results.push({ id, name, proves, status: out.ok ? 'PASS' : 'FAIL', detail: out.detail, diagnosis: out.diagnosis });
  if (!out.ok) ctx.__skip = `blocked by ${id}`;
}

// ---------------------------------------------------------------------------
// Stages
// ---------------------------------------------------------------------------

await stage(
  '1-reachable', 'Edge → tunnel → origin',
  'DNS, Cloudflare, cloudflared ingress and the app are all alive',
  async () => {
    const res = await fetch(`${BASE}/health`, { redirect: 'manual' });
    const body = await res.text();
    const ok = res.status === 200 && body.includes('"product":"sede"');
    return {
      ok,
      detail: `GET /health -> ${res.status} ${body.slice(0, 60)}`,
      diagnosis: ok ? undefined
        : 'Origin not reachable. Check `docker compose ps`, then the tunnel ingress '
        + '(ops/add_subdomain.py --dry-run) and that cloudflared-apostles.service is active.',
    };
  },
);

await stage(
  '2-cookie-issued', 'Set-Cookie survives the proxy',
  'trust proxy covers the real peer, so express-session emits the Secure cookie',
  async () => {
    // Bodyless POST: the route stamps + saves the session before it validates
    // the upload, so this exercises the whole cookie path then fails cleanly.
    const res = await req('/auth/cert', { method: 'POST' });
    const got = !!lastSetCookieRaw;
    const isHttps = BASE.startsWith('https://');
    const secure = /;\s*Secure/i.test(lastSetCookieRaw ?? '');
    const httpOnly = /;\s*HttpOnly/i.test(lastSetCookieRaw ?? '');
    const ok = got && httpOnly && (!isHttps || secure);
    ctx.sessionId = jar.get('connect.sid') ?? null;
    return {
      ok,
      detail: got
        ? `Set-Cookie connect.sid=${short(ctx.sessionId)} HttpOnly=${httpOnly} Secure=${secure}`
        : 'no Set-Cookie header',
      diagnosis: ok ? undefined
        : !got
          ? 'express-session withheld the cookie. Almost always `cookie.secure=true` while '
          + 'req.secure is false. The app is containerised, so the peer is the docker bridge '
          + 'gateway, NOT 127.0.0.1 — `trust proxy` must be [\'loopback\',\'uniquelocal\'], not '
          + '\'loopback\'. Verify the real peer with: docker exec sede-sede-1 sh -c '
          + '"grep 0C80 /proc/net/tcp6". Do NOT set COOKIE_SECURE=false.'
          : 'Cookie issued but missing HttpOnly/Secure — check the session cookie options.',
    };
  },
);

await stage(
  '3-cookie-roundtrip', 'Server resolves the returned cookie',
  'the session store reads back the same session the cookie names',
  async () => {
    const before = ctx.sessionId;
    const res = await req('/auth/cert/status');
    const body = await res.json().catch(() => ({}));
    const after = jar.get('connect.sid') ?? null;
    const ok = res.status === 200 && after === before;
    return {
      ok,
      detail: `status ${res.status}, session ${after === before ? 'REUSED' : `ROTATED ${short(before)} -> ${short(after)}`}`,
      diagnosis: ok ? undefined
        : 'A new session id per request means the cookie is not coming back or the store '
        + 'cannot read it. Check MONGO_URI and contra_system.sessions.',
    };
  },
);

if (!P12_PATH) {
  results.push({
    id: '4-10', name: 'Certificate stages', status: 'SKIP',
    detail: 'no --p12 given — stages 1-3 are the infrastructure smoke test',
  });
} else {
  await stage(
    '4-cert-graph', 'Cert-login LangGraph',
    'all 8 nodes run and none reports error',
    async () => {
      const bytes = await readFile(P12_PATH);
      const form = new FormData();
      form.append('p12', new Blob([bytes]), basename(P12_PATH));
      form.append('passphrase', PASSPHRASE);
      const res = await req('/auth/cert', { method: 'POST', body: form });
      const text = await res.text();

      const events = [];
      let result = null;
      for (const frame of text.split('\n\n')) {
        const kind = frame.match(/^event: (\w+)/m)?.[1];
        const data = frame.match(/^data: (.*)$/m)?.[1];
        if (!kind || !data) continue;
        const parsed = JSON.parse(data);
        if (kind === 'event') events.push(parsed);
        else result = { kind, parsed };
      }

      const EXPECTED = ['parse_p12', 'verify_chain', 'extract_identity', 'check_validity',
                        'ocsp_check', 'sede_ping', 'persist', 'establish_session'];
      const seen = events.map((e) => e.node);
      const errored = events.filter((e) => e.status === 'error');
      const missing = EXPECTED.filter((n) => !seen.includes(n));
      const okResult = result?.kind === 'result' && result.parsed?.ok === true;

      ctx.nif = result?.parsed?.sessionUser?.nif ?? null;
      ctx.nodeLog = events.map((e) => `${e.node}:${e.status}`).join(' → ');
      // Warnings are soft-fails by design (OCSP unknown, live sede probe down).
      // They do not block login, but an unverified revocation status is worth
      // seeing rather than burying, so carry them into the report.
      ctx.warnings = events
        .filter((e) => e.status === 'warning')
        .map((e) => `${e.node}: ${e.message}`);

      const ok = okResult && errored.length === 0 && missing.length === 0;
      return {
        ok,
        detail: ctx.nodeLog || `no events; raw: ${text.slice(0, 120)}`,
        diagnosis: ok ? undefined
          : errored.length
            ? `Node ${errored[0].node} failed: ${errored[0].message}`
            : result?.kind === 'fatal'
              ? `Route rejected the upload: ${result.parsed?.message}`
              : `Graph did not complete. Missing nodes: ${missing.join(', ') || 'none'}`,
      };
    },
  );

  await stage(
    '5-session-user', 'Session carries the user',
    'establish_session persisted `user` onto THIS session',
    async () => {
      const res = await req('/auth/cert/status');
      const body = await res.json().catch(() => ({}));
      const ok = res.status === 200 && body.authenticated === true;
      return {
        ok,
        detail: `authenticated=${body.authenticated} nif=${body.nif ?? '(none)'} name=${body.fullName ?? '(none)'}`,
        diagnosis: ok ? undefined
          : 'The graph succeeded but the session this cookie names has no user. That means '
          + 'the login wrote to a DIFFERENT session than the one the cookie identifies — '
          + 'the cookie was issued after the session was saved. Re-check stage 2.',
      };
    },
  );

  await stage(
    '6-page-guard', 'GET /dashboard.html',
    'requireAuth lets the page through instead of 302-ing to /',
    async () => {
      const res = await req('/dashboard.html');
      const ok = res.status === 200;
      return {
        ok,
        detail: `-> ${res.status}${res.headers.get('location') ? ` Location: ${res.headers.get('location')}` : ''}`,
        diagnosis: ok ? undefined
          : 'requireAuth found no session.user. This is the SERVER-side bounce.',
      };
    },
  );

  await stage(
    '7-page-assets', 'Static assets',
    'the page can actually boot its JS and CSS',
    async () => {
      const [js, css] = await Promise.all([req('/app.js'), req('/style.css')]);
      const ok = js.status === 200 && css.status === 200;
      return { ok, detail: `/app.js -> ${js.status}, /style.css -> ${css.status}`,
               diagnosis: ok ? undefined : 'Static middleware or the image build is missing public/.' };
    },
  );

  await stage(
    '8-api-me', 'GET /api/me',
    'the FIRST call app.js makes; a 401 here silently redirects the browser to /',
    async () => {
      const res = await req('/api/me');
      const body = await res.json().catch(() => ({}));
      ctx.me = body;
      const ok = res.status === 200;
      return {
        ok,
        detail: `-> ${res.status} tenant=${body.tenantId ?? '(none)'} onboarding=${body.onboardingStatus ?? '(none)'}`,
        diagnosis: ok ? undefined
          : 'requireAuthApi returned 401, so apiFetch runs location.href="/" and the user sees '
          + 'the login page again with NO 302 in the network log. This is the CLIENT-side '
          + 'bounce and it is the one that looks like a mystery.',
      };
    },
  );

  await stage(
    '9-onboarding', 'onboardingStatus === active',
    'the dashboard renders instead of the onboarding modal',
    async () => {
      const status = ctx.me?.onboardingStatus;
      const ok = status === 'active';
      return {
        ok,
        detail: `onboardingStatus=${status}`,
        diagnosis: ok ? undefined
          : 'app.js calls showOnboarding() and returns before loadDashboard(). The user is '
          + 'authenticated but never sees the dashboard. cert-login persist sets this to '
          + '"active" — check setOnboardingStatus there.',
      };
    },
  );

  await stage(
    '10-api-agents', 'GET /api/agents',
    'the sidebar has agents to render',
    async () => {
      const res = await req('/api/agents');
      const body = await res.json().catch(() => []);
      const list = Array.isArray(body) ? body : (body.agents ?? []);
      const ok = res.status === 200 && list.length > 0;
      return {
        ok,
        detail: `-> ${res.status}, ${list.length} agent(s): ${list.map((a) => a.agentId ?? a.id).join(', ') || '(none)'}`,
        diagnosis: ok ? undefined
          : 'Dashboard loads but the sidebar stays on "Loading agents...". provisionAgents '
          + 'runs in cert-login persist — check that it did not throw.',
      };
    },
  );
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

const pad = (s, n) => String(s).padEnd(n);
console.log(`\nPost-auth load path — ${BASE}`);
console.log(`cert: ${P12_PATH ? basename(P12_PATH) : '(none supplied)'}\n`);
console.log(`${pad('STAGE', 20)} ${pad('RESULT', 7)} DETAIL`);
console.log('-'.repeat(100));
for (const r of results) {
  console.log(`${pad(r.id, 20)} ${pad(r.status, 7)} ${r.detail ?? ''}`);
}

if (ctx.warnings?.length) {
  console.log('\nSOFT WARNINGS (do not block login, by design):');
  for (const w of ctx.warnings) console.log(`  ! ${w}`);
}

const failed = results.filter((r) => r.status === 'FAIL');
console.log('');
if (failed.length === 0) {
  const ran = results.filter((r) => r.status === 'PASS').length;
  console.log(`ALL ${ran} STAGE(S) PASS — the post-auth path is intact end to end.`);
} else {
  const f = failed[0];
  console.log(`FIRST BROKEN LINK: ${f.id} — ${f.name}`);
  console.log(`  proves:    ${f.proves ?? ''}`);
  console.log(`  observed:  ${f.detail}`);
  console.log(`  diagnosis: ${f.diagnosis}`);
}
process.exit(failed.length ? 1 : 0);
