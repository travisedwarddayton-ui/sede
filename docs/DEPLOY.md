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
  host :3201  ──►  sede-sede-1 :3200        (docker compose, this repo)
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
sudo docker compose build && sudo docker compose up -d
```

Docker needs sudo on this box. Mongo / FalkorDB / Redis data lives in named
volumes and survives `up -d` recreates.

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

## Known blocker — cert login cannot complete

`src/core/kms.ts` is deliberately fail-closed: no in-memory fallback, every
`seal()` / `unseal()` throws unless all four `SEDE_KMS_*` vars are set and GCP
KMS answers. As of 2026-08-09:

- **Billing is disabled on `sede-prod-40e578` AND on `spring-iris-316216`**, so
  no keyring or key can be created or used. `SEDE_KMS_KEYRING` / `SEDE_KMS_KEY`
  are left empty on purpose so the failure is a clear config error rather than a
  confusing API error.
- The service account `sede-app@sede-prod-40e578.iam.gserviceaccount.com` does
  exist, and a fresh JSON key is mounted at `~/.config/sede/sede-app-sa.json`
  (read-only into the container at `/gcloud/sede-app-sa.json`). IAM is free, so
  that half is done and waiting.

Effect: the server boots fine and every page renders, because `readConfig()` is
lazy and only runs on the first seal. The cert-login LangGraph runs
`parse_p12 → verify_chain → extract_identity → check_validity → ocsp_check →
sede_ping` normally and then **fails at `persist`**, where it seals the
re-exported P12. No tenant is created.

To unblock:

```
gcloud beta billing projects link sede-prod-40e578 --billing-account=<ACCOUNT>
gcloud kms keyrings create sede --location=europe-southwest1 --project=sede-prod-40e578
gcloud kms keys create cert-envelope --location=europe-southwest1 \
    --keyring=sede --purpose=encryption --project=sede-prod-40e578
gcloud kms keys add-iam-policy-binding cert-envelope \
    --location=europe-southwest1 --keyring=sede --project=sede-prod-40e578 \
    --member=serviceAccount:sede-app@sede-prod-40e578.iam.gserviceaccount.com \
    --role=roles/cloudkms.cryptoKeyEncrypterDecrypter
# then set in .env:  SEDE_KMS_KEYRING=sede   SEDE_KMS_KEY=cert-envelope
sudo docker compose up -d
```

## Security posture — read before sharing the URL

The hostname is public and **unauthenticated at the edge**. `/` serves the
cert-upload login page to anyone who finds it. The graph does verify the chain
against the bundled Spanish CA roots and runs OCSP, so a random visitor cannot
mint a session without a valid Spanish certificate — but the upload endpoint
itself is open, and any valid cert holder would provision a tenant.

Recommended before the link is shared anywhere: put **Cloudflare Access** in
front of `sede.realtimedata.ai` (email OTP to Travis's address is enough), the
same gap already flagged for `cao` and `bri` in the tunnel notes.
