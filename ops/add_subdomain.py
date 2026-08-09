#!/usr/bin/env python3
"""Publish sede.realtimedata.ai through the existing `apostles` named tunnel.

Idempotent: re-running is a no-op. Two halves, both living on Cloudflare's side
(so both are inherently reboot-proof):

  1. tunnel ingress  — append {hostname -> http://localhost:3201} BEFORE the
     catch-all 404 rule, via the tunnel *configurations* API. This tunnel is
     token/dashboard-managed: ingress lives on CF, NOT in a local config.yml.
     cloudflared picks the change up live; no service restart, and crucially
     no `systemctl daemon-reload` (which on this box revokes --gpus from
     running containers).
  2. DNS             — a PROXIED CNAME sede -> <tunnel-id>.cfargotunnel.com.
     Proxied (orange cloud) is REQUIRED for a tunnel hostname. Every other
     record in this zone is deliberately DNS-only for Proton/MailerLite email
     safety — never flip those, and never proxy a DKIM CNAME.

The third half — the ORIGIN app — is the only part that dies on reboot. That is
handled by `restart: unless-stopped` on every service in docker-compose.yml, so
the Docker daemon brings the stack back after a boot.

Credentials come from ~/.config/cloudflare/apostles.env (chmod 600). The token is
account-owned (`cfat_`): verify at /accounts/{id}/tokens/verify, not /user/.
HARD RULE: never print, log, or commit the token.

Usage: /mnt/projects/dev/sede/ops/add_subdomain.py [--dry-run]
"""
from __future__ import annotations

import json
import sys
import urllib.error
import urllib.request
from pathlib import Path

SUBDOMAIN = "sede"
ZONE_NAME = "realtimedata.ai"
ZONE_ID = "90811afaa28227d3b39bac04fdf5252e"
TUNNEL_ID = "2861720e-ca64-4cb8-8d2e-c67d5e9a4c5b"  # the shared `apostles` tunnel
ORIGIN = "http://localhost:3201"                     # compose maps sede 3201->3200

HOSTNAME = f"{SUBDOMAIN}.{ZONE_NAME}"
ENV_PATH = Path.home() / ".config" / "cloudflare" / "apostles.env"
API = "https://api.cloudflare.com/client/v4"
DRY = "--dry-run" in sys.argv


def creds() -> tuple[str, str]:
    env = {}
    for line in ENV_PATH.read_text().splitlines():
        if "=" in line and not line.lstrip().startswith("#"):
            k, _, v = line.partition("=")
            env[k.strip()] = v.strip()
    return env["CLOUDFLARE_ACCOUNT_ID"], env["CLOUDFLARE_API_TOKEN"]


ACCOUNT_ID, TOKEN = creds()


def cf(method: str, path: str, body: dict | None = None) -> dict:
    req = urllib.request.Request(
        API + path,
        data=json.dumps(body).encode() if body is not None else None,
        headers={"Authorization": f"Bearer {TOKEN}", "Content-Type": "application/json"},
        method=method,
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            out = json.loads(r.read())
    except urllib.error.HTTPError as e:
        detail = e.read().decode()[:400]
        raise SystemExit(f"CF API {method} {path} -> HTTP {e.code}: {detail}") from None
    if not out.get("success"):
        raise SystemExit(f"CF API {method} {path} failed: {out.get('errors')}")
    return out["result"]


def sync_ingress() -> bool:
    """Insert the hostname rule ahead of the catch-all. Returns True if changed."""
    cfg = cf("GET", f"/accounts/{ACCOUNT_ID}/cfd_tunnel/{TUNNEL_ID}/configurations")
    config = cfg.get("config") or {}
    ingress = list(config.get("ingress") or [])

    for rule in ingress:
        if rule.get("hostname") == HOSTNAME:
            if rule.get("service") == ORIGIN:
                print(f"ingress: {HOSTNAME} -> {ORIGIN} already present")
                return False
            print(f"ingress: repointing {HOSTNAME} {rule.get('service')} -> {ORIGIN}")
            rule["service"] = ORIGIN
            break
    else:
        # Catch-all is any rule without a hostname (conventionally the last one).
        insert_at = next(
            (i for i, r in enumerate(ingress) if not r.get("hostname")), len(ingress)
        )
        ingress.insert(insert_at, {"hostname": HOSTNAME, "service": ORIGIN})
        print(f"ingress: adding {HOSTNAME} -> {ORIGIN} at position {insert_at}")

    if not any(not r.get("hostname") for r in ingress):
        ingress.append({"service": "http_status:404"})

    if DRY:
        print("  [dry-run] would PUT:", json.dumps(ingress))
        return True
    config["ingress"] = ingress
    cf("PUT", f"/accounts/{ACCOUNT_ID}/cfd_tunnel/{TUNNEL_ID}/configurations", {"config": config})
    print("  ingress updated")
    return True


def sync_dns() -> bool:
    """Proxied CNAME -> <tunnel>.cfargotunnel.com. Returns True if changed."""
    target = f"{TUNNEL_ID}.cfargotunnel.com"
    found = cf("GET", f"/zones/{ZONE_ID}/dns_records?name={HOSTNAME}")
    if found:
        rec = found[0]
        if rec["type"] == "CNAME" and rec["content"] == target and rec.get("proxied"):
            print(f"dns: {HOSTNAME} CNAME -> {target} (proxied) already correct")
            return False
        print(f"dns: fixing {HOSTNAME} ({rec['type']} -> {rec['content']}, proxied={rec.get('proxied')})")
        if DRY:
            return True
        cf("PATCH", f"/zones/{ZONE_ID}/dns_records/{rec['id']}",
           {"type": "CNAME", "name": HOSTNAME, "content": target, "proxied": True})
    else:
        print(f"dns: creating {HOSTNAME} CNAME -> {target} (proxied)")
        if DRY:
            return True
        cf("POST", f"/zones/{ZONE_ID}/dns_records",
           {"type": "CNAME", "name": HOSTNAME, "content": target, "proxied": True,
            "comment": "Sede autonomo platform via the apostles tunnel -> localhost:3201"})
    print("  dns updated")
    return True


if __name__ == "__main__":
    print(f"Publishing https://{HOSTNAME} -> {ORIGIN} via tunnel {TUNNEL_ID}")
    changed = sync_ingress()
    changed |= sync_dns()
    print("DONE —", "changes applied" if changed else "already in desired state")
    if changed and not DRY:
        print("First-time DNS/edge propagation is usually seconds; retry the URL if it 404s.")
