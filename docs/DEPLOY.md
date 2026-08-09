# Sede deployment — deathstar / sede.realtimedata.ai

Live: **https://sede.realtimedata.ai** (published 2026-08-09)

## Topology

```
  browser
     │  https
     ▼
  Cloudflare edge  (zone realtimedata.ai, 90811afaa28227d3b39bac04fdf5252e)
     │  proxied CNAME sede -> 2861720e-….cfargotunnel.com
     ▼
  named tunnel `apostles`  (2861720e-ca64-4cb8-8d2e-c67d5e9a4c5b)
     │  ingress rule  sede.realtimedata.ai -> http://localhost:3201
     │  run by systemd  cloudflared-apostles.service  (--protocol http2)
     ▼
  127.0.0.1:3201  ─►  sede-sede-1 :3200     (docker compose, this repo)
                     ├── sede-mongo-1        mongo:7          volume mongo_data
                     ├── sede-falkordb-1     falkordb:latest  volume falkordb_data
                     ├── sede-redis-1        redis:7-alpine   volume redis_data
                     └── sede-browserless-1  browserless/chrome

  external deps on the host, not in this compose project:
     vLLM  qwen3-30b            :8000    (host.docker.internal:8000/v1)
     Spain Tax KB FalkorDB      :6390    (container `spain-tax-falkor`,
                                          graph spain_tax_corpus, 39,733 nodes)
```

Sede rides the **shared `apostles` tunnel** rather than getting its own. That
tunnel already serves apostles / cao / invivo / bri / cigartime, its ingress is
managed on the Cloudflare control plane, and cloudflared picks up new routes
live. Consequence: adding this subdomain needed **no new systemd unit and no
`systemctl daemon-reload`** — which matters on this box, because daemon-reload
revokes `--gpus` from running containers.

## Reboot survival

Three halves, all covered:

| Half | Mechanism | Verified |
|------|-----------|----------|
| DNS + tunnel ingress | Lives on Cloudflare; nothing local to restart | inherent |
| Tunnel process | `cloudflared-apostles.service` — `enabled` + `boot-delay.conf` drop-in | `systemctl is-enabled` = enabled |
| Origin app | `restart: unless-stopped` on all 5 compose services; `docker.service` enabled | `docker inspect` = unless-stopped |
| Tax KB | `spain-tax-falkor` set to `unless-stopped` (was `no`) 2026-08-09 | `docker inspect` = unless-stopped |

`cf-tunnel-watchdog.timer` (enabled, every 2 min) heals the apostles tunnel if
it comes back from a reboot with zombie edge connections, so sede inherits that
protection for free.

## Republishing / repointing

`ops/add_subdomain.py` is idempotent — re-running is a no-op. Use `--dry-run`
first. It edits the tunnel ingress (inserting before the catch-all 404) and the
proxied CNAME. Credentials read from `~/.config/cloudflare/apostles.env`.

```
ops/add_subdomain.py --dry-run
ops/add_subdomain.py
```

## Redeploying a code change

```
cd /mnt/projects/dev/sede
sudo HOME=/home/deathstar docker compose build && sudo HOME=/home/deathstar docker compose up -d
```

Docker needs sudo on this box. Mongo / FalkorDB / Redis data lives in named
volumes and survives `up -d` recreates.

**Pass `HOME` explicitly.** Plain `sudo` resets `HOME` to `/root`, so the
`${HOME}/.config/sede/sede-app-sa.json` bind in `docker-compose.yml` renders as
`/root/.config/sede/sede-app-sa.json`. That path does not exist, and Docker's
response to a missing bind source is to silently create an empty **directory**
there and mount it. `GOOGLE_APPLICATION_CREDENTIALS` then points at a directory
instead of the service-account key, with no error at boot — the original
2026-08-09 deploy shipped this way and it went unnoticed only because `kms.ts`
is unwired. Verify after any recreate:

```
sudo docker exec sede-sede-1 ls -l /gcloud/sede-app-sa.json   # a ~2.3 KB file, not a dir
```

**A recreate ends the signed-in cert session.** The PKCS#12 lives only in
process memory (see below), so `up -d` on the `sede` service means re-uploading
the certificate and signing in again. Time recreates accordingly.

## Diagnosing "it authenticates then loops back"

Run the routine before forming a theory. It walks the chain in the order the
real client walks it and names the first broken link:

```
ops/diagnose-postauth.mjs                                  # stages 1-3, no cert needed
SEDE_DIAG_PASSPHRASE=… ops/diagnose-postauth.mjs --p12 <path>   # full 10 stages
ops/diagnose-postauth.mjs --base http://127.0.0.1:3201     # bypass the edge
```

Running it against the edge and again against `127.0.0.1:3201` is the fastest
way to split proxy problems from application problems: if localhost passes and
the edge fails at stage 2, the fault is the proxy-trust chain, not the app.

The symptom "I log in and land back on the sign-in page" has **four** distinct
causes that look identical in a browser, which is the whole reason this exists:

| Stage | Cause | How it presents |
|-------|-------|-----------------|
| 2 | `trust proxy` misconfigured, cookie never issued | server logs a clean login, browser has no session |
| 4 | a cert-login graph node errors | SSE stream carries the real reason, UI may swallow it |
| 6 | `requireAuth` finds no `session.user` | a visible 302 to `/` |
| 8 | `/api/me` 401s, and `apiFetch` does `location.href='/'` | **no 302 anywhere** — the invisible bounce |
| 9 | `onboardingStatus !== 'active'` | authenticated, but the modal covers the dashboard |

Stage 8 is the one that wastes time, because nothing in the network log looks
like a redirect.

## Proxy trust — the cert-login redirect loop

**Fixed 2026-08-09.** Symptom: certificate auth succeeded, then the browser
bounced straight back to the sign-in page. It was not an auth failure. The
session was written to `contra_system.sessions` complete with the user object;
the browser simply never received the cookie.

Cause: `cookie.secure` is `true` (correct, the site is HTTPS-only), but
cloudflared forwards plain HTTP to the origin. Without `trust proxy`, Express
ignores `X-Forwarded-Proto: https`, so `req.secure` is `false`, and
express-session **silently skips `Set-Cookie`** rather than sending a Secure
cookie over what it believes is a plaintext connection. No cookie, no session,
every subsequent request anonymous, `requireAuth` redirects to `/`.

Fix, both halves required:

- `app.set('trust proxy', ['loopback', 'uniquelocal'])` in `src/server.ts`,
  before the session middleware.
- `"127.0.0.1:3201:3200"` in `docker-compose.yml`, so nothing on the LAN can
  reach the origin directly and forge those headers. Same posture as
  `bri.realtimedata.ai`.

⚠️ **`'loopback'` on its own is not enough, and looks like it should be.** The
app runs in a container, and Docker's userland proxy rewrites the source address
when publishing on a loopback host address. Measured on this box:

```
# /proc/net/tcp6 inside sede-sede-1, inbound on :3200
local 172.30.0.6:3200   peer 172.30.0.1:53750   ESTABLISHED
```

The peer is the `sede_default` bridge gateway, never `127.0.0.1`, so `'loopback'`
declines to trust the headers and the redirect loop survives. `'uniquelocal'`
adds the RFC1918 ranges, which keeps working if the compose network is recreated
with a different subnet. Deliberately not `true` — a public peer still gets no
say over `X-Forwarded-*`.

Do not "fix" this by setting `COOKIE_SECURE=false`. That drops the `Secure`
flag on a session cookie that authenticates a Spanish digital certificate.

Regression check, runnable any time without a certificate — `POST /auth/cert`
stamps and saves the session before it validates the upload, so a bodyless POST
exercises the whole cookie path and then fails cleanly on `no-file`:

```
curl -si -X POST https://sede.realtimedata.ai/auth/cert | grep -i '^set-cookie'
# expect: connect.sid=…; Path=/; Expires=…; HttpOnly; Secure
# nothing back  =>  the proxy-trust chain is broken again
```

## Runtime configuration

`.env` (chmod 600, gitignored) holds `SESSION_SECRET`, `ENCRYPTION_KEY`,
`BASE_URL=https://sede.realtimedata.ai`, `COOKIE_SECURE=true`, and the `SEDE_*`
block. `docker-compose.yml` supplies the in-network Mongo/Falkor/Redis URLs and
forwards the `SEDE_*` vars.

Corrections applied at deploy time versus what the source comments still say:

- **vLLM is `qwen3-30b` on `:8000`**, not the `192.168.1.50:8200` instance the
  comments in `llm-extractor.ts`, `kb-resolver.ts`, `provisioner.ts` and
  `agents/aeat/download/graph.ts` reference. That instance no longer exists.
  Only the comments are stale; the code reads `SEDE_VLLM_URL`.
- `SEDE_AEAT_DRIVER_ENABLED` stays `false` until the mTLS handshake against
  `sede.agenciatributaria.gob.es` is validated with a real cert.

## Agentic-login browser source — hosted sede must use browserless

**Fixed 2026-08-09.** Every agentic login (Holded, Toast, TurboTax) failed at
session-create with:

```
local-cdp: could not discover WebSocket endpoint from http://host.docker.internal:9222.
Launch your browser with --remote-debugging-port=9222 first. Underlying error: fetch failed
```

`docker-compose.yml` had pinned `BROWSER_SOURCE=local-cdp`. That source attaches
Playwright to a Chromium running on the **host** with `--remote-debugging-port=9222`
— an affordance for a developer on their own laptop, so provider "Sign in with
Google" reuses their real session. `scripts/launch-browser-cdp.sh` is macOS-only
(`/Applications/Brave Browser.app/…`) and nothing on deathstar listens on 9222, so
the popup died before the provider's login page ever loaded. Holded had therefore
never connected: `connected_integrations` empty, zero transactions.

The hosted deployment uses `browserless`. The Chromium lives in
`sede-browserless-1`, is streamed to whoever is signing in over the remote-browser
WS, and depends on nothing outside the compose network. Verified from the app
container: `ws://browserless:3000` answers `/json/version`
(HeadlessChrome/121), and browserless egress reaches `app.holded.com` (200) and
`api.holded.com` (401, i.e. reachable and correctly rejecting an unauthenticated
call).

Both vars now read through `.env`, so local dev can flip back without editing
compose:

```
BROWSER_SOURCE=local-cdp
LOCAL_CDP_URL=http://host.docker.internal:9222
```

Note the cost of the switch: browserless starts from a cookieless profile, so a
provider that offers only Google SSO needs the sign-in done inside the streamed
popup. Holded accepts email + password there directly.

Escape hatch if the streamed login ever fails: Holded also has a pure API-key
path already wired server-side. `POST /api/integrations/holded/connect` with an
empty body returns the `apikey-required` field schema; re-POST with
`{"apiKey": "<key from Holded → Control Panel → Developers>"}` and the route
saves credentials, schedules the 15-minute refresh, and kicks off the full
backfill — same as the agentic path. The wizard does not surface it today
because the catalog marks Holded `agenticLogin: true`.

## The certificate is session-only — no KMS, nothing at rest

**Changed 2026-08-09.** The cert path no longer persists the PKCS#12 at all.

Why: `src/core/kms.ts` is deliberately fail-closed with no local fallback, and
GCP KMS is unreachable on this Google account — **all five billing accounts are
closed** (`OPEN=False`), so every project reports `billingEnabled: False` and no
CMK can be created anywhere. Rather than weaken the envelope by wrapping the DEK
with a key sitting on the same box as the ciphertext, the blob stopped being
stored.

Where it lives now: `src/core/cert-login/session-cert-store.ts`, a
process-local `Map` populated by the login graph's `persist` node. Read path is
a single choke point, `getCertPfxForTenant()` in `core/aeat/mtls-client.ts`,
which both the AEAT mTLS client and the cert-injected browser
(`core/login/cert-browser.ts`, `core/aeat/headless-fetch.ts`) go through.
Dropped on logout by both `/auth/logout` and `/auth/cert/logout`.

`contra_system.certs` keeps metadata only — NIF, tenantId, name, serial,
issuer, validity, trust root, OCSP status. A stolen dump yields no usable
certificate.

**What this costs, and it is not small:** cert-authenticated work only runs
while the user is signed in. No cron, no unattended refresh, nothing survives a
container recreate. `runFullProfileRefresh` fires from the login path precisely
because that is the only window where the cert exists. Any future scheduled
AEAT/DEHú/TGSS pull has to be re-thought, not just re-enabled.

`src/core/kms.ts` is left in the tree, correct but unwired, and marked as such
in its header. To go back to sealed-at-rest: reopen a billing account, then

```
gcloud beta billing projects link sede-prod-40e578 --billing-account=<ACCOUNT>
gcloud kms keyrings create sede --location=europe-southwest1 --project=sede-prod-40e578
gcloud kms keys create cert-envelope --location=europe-southwest1 \
    --keyring=sede --purpose=encryption --project=sede-prod-40e578
gcloud kms keys add-iam-policy-binding cert-envelope \
    --location=europe-southwest1 --keyring=sede --project=sede-prod-40e578 \
    --member=serviceAccount:sede-app@sede-prod-40e578.iam.gserviceaccount.com \
    --role=roles/cloudkms.cryptoKeyEncrypterDecrypter
```

and re-introduce `seal()` in the persist node plus `unseal()` in
`getCertPfxForTenant`. The SA already exists and its key is already mounted at
`~/.config/sede/sede-app-sa.json`, so only billing and the CMK are missing.

Coverage: `npm run test:cert-login` (33 tests) includes
`tests/session-cert-store.test.mjs`, which asserts the negative invariants —
expired certs are evicted rather than returned, drop is immediate, tenants are
isolated.

## Security posture — read before sharing the URL

The hostname is public and **unauthenticated at the edge**. `/` serves the
cert-upload login page to anyone who finds it. The graph does verify the chain
against the bundled Spanish CA roots and runs OCSP, so a random visitor cannot
mint a session without a valid Spanish certificate — but the upload endpoint
itself is open, and any valid cert holder would provision a tenant.

Recommended before the link is shared anywhere: put **Cloudflare Access** in
front of `sede.realtimedata.ai` (email OTP to Travis's address is enough), the
same gap already flagged for `cao` and `bri` in the tunnel notes.
