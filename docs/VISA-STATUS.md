# Getting visa status — what the evidence says

Measured 2026-08-09 with the real certificate against live systems.

## The key insight: it is two questions, not one

| Question | Where it lives | What it needs |
|---|---|---|
| What permit do I hold, and until when? | The TIE card. Digitally, only via the **resolution notification** | certificate (notifications) |
| What is happening to my application? | `sede.administracionespublicas.gob.es` (Mercurio / Infoext2) | **expediente number + NIE + date of birth** — NOT a certificate |

That second row is the finding that matters. The expediente consultation is
not certificate-gated at all. No amount of cert engineering opens it, because
the missing input is an **expediente number**, which only the user or a
resolution notification carries.

## Transport evidence

Browser path (`certBrowserFetch`, Alpine chromium) — four portals, all bounced
to login/public:

    carpeta    200 -> /carpeta/mcc/clave     (Cl@ve login)
    policia    200 -> public index
    mercurio   200 -> /login
    importass  200 -> public Inicio

mTLS path (Node https + pfx) — same hosts:

    policia    200  certAccepted TRUE  39,897 bytes
    carpeta    301  unfollowed redirect
    mercurio   302  unfollowed redirect
    importass  302  unfollowed redirect

So the certificate is good and Policia accepts it. The 3xx rows are NOT
rejections: mtls-client.ts deliberately does not follow redirects.

Two separate defects, do not conflate them:
1. mtls-client does not follow redirects -> blocks carpeta, mercurio, importass
2. the browser cert path authenticates nowhere -> suspect Alpine chromium vs
   Playwright clientCertificates, still unproven

## The process, as it should be built

1. Certificate -> notifications (DEHu + AEAT mailbox). A favourable resolution
   notification is the ONE digital artefact that states permit type and dates.
2. Expediente number: parse it out of that notification, or ask the user once.
   It is not derivable from the certificate.
3. Expediente number + NIE + DOB -> Infoext2 consulta. Plain form POST.
4. Rank everything through the existing authority ladder in
   agents/extranjeria/status/graph.ts: tie > resolution > self-reported.

Step 1 is already built and failing on the browser transport. Step 3 needs no
certificate at all and is the cheapest real win available.


## Iteration 4 — redirects followed, and why it still is not enough

Following Location manually on the mTLS path turns all four 3xx into 200s with
real content:

    policia    200  certAccepted true   39,897 b  signedIn false
    carpeta    200  certAccepted true    3,339 b  signedIn false
    mercurio   200  certAccepted FALSE  58,809 b  -> /login (mentions TIE, expediente)
    importass  200  certAccepted true   33,561 b  -> /Login/

None is AUTHENTICATED. Every one lands on a login page.

The reason is structural, and it explains AEAT being the odd one out: these
portals authenticate through **Cl@ve SAML** — an interactive redirect chain
between the portal, pasarela.clave.gob.es and AFIRMA. Plain mTLS cannot perform
that handshake. AEAT is the only one that accepts a direct mTLS handshake with
no Cl@ve in the path, which is exactly why it is the only one that works.

### Consequence for the expediente number

Mercurio's cert-authenticated "Mis expedientes" LISTS your files, so the number
comes out of it — the user never needs to supply it. But reaching it requires
the Cl@ve flow, therefore a browser, therefore defect 2.

Everything now converges on ONE question: does Alpine's chromium honour
Playwright `clientCertificates`? If not, the fix is swapping the Dockerfile to
Playwright's own chromium build. That single change would open Mercurio,
Carpeta, DEHu and Importass together.
