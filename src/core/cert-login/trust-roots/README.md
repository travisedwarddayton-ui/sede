# Sede trust roots

Root CAs Sede accepts as issuers of user digital certificates.

| File | CA | Issues |
|---|---|---|
| `fnmt-raiz-rcm.pem` | AC RAIZ FNMT-RCM | FNMT personal certs (FNMT-Persona Física, FNMT-RCM). Universal Spanish gov cert. RSA. SHA-256 `EB:C5:57:0C:29:01:8C:4D:67:B1:AA:12:7B:AF:12:F7:03:B4:61:1E:BC:17:B7:DA:B5:57:38:94:17:9B:93:FA` |
| `ec-acc.pem` | EC-ACC (Agencia Catalana de Certificació) | idCAT (citizen) certs via the EC-Ciutadania intermediate. RSA. SHA-256 `88:49:7F:01:60:2F:31:54:24:6A:E2:8C:4D:5A:EF:10:F1:D8:7E:BB:76:62:6F:4A:E0:B7:F9:5B:A7:96:87:99` |

**Note on TLS server roots**: server-side cert chains for sede.* portals (DEHU, AEAT, Seg-Soc) are validated by Node's default OS trust store during live-ping mTLS, not by these roots. We deliberately do not include `AC RAIZ FNMT-RCM SERVIDORES SEGUROS` (the FNMT TLS-server root) here because (a) it's ECDSA, and node-forge — which we use to verify the *user's* RSA cert chain — does not support ECDSA, and (b) Node's TLS stack already trusts it via the OS bundle.

User certificates issued by FNMT or idCAT chain to these roots either directly or through a sub-CA. The sub-CA intermediate must be present in the user's P12 — Sede does not maintain an intermediate CA store. P12s exported from FNMT's official tools always bundle the chain.

Out of scope for v0: Camerfirma, ACCV (Valencia), Izenpe (Basque), AC Abogacía, DNIe. Re-evaluate when expat market expands beyond Catalonia.
