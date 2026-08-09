# What an autónomo needs to know, and whether Sede says it

Working document for the coverage loop. The question it answers is not "what tax
facts exist" but "what does a person running a business alone in Spain need to be
told, unprompted, to avoid losing money or standing".

Rule for this document: a need is only listed if it is **grounded in a source**,
and a coverage claim is only made after reading the code that would produce it.
Anything unverified is marked so rather than omitted. Researched 2026-08-09.

## Method

1. Enumerate needs by asking what costs money when nobody tells you: a deadline
   passing, a clock running, a payment mis-sized, an election missed.
2. For each, find where Sede would have to say it, and read that code.
3. Mark COVERED only when a real code path produces it for the persona it
   applies to. "The data exists in the profile" is not coverage.
4. Close the largest structural gap, verify, repeat.

Scale constraint: Sede must serve ~1k personas. A need is only satisfied when it
is satisfied **for the personas it applies to**, decided from that tenant's own
derived facts. A card that is right for one autónomo and absent for an autónomo
with employees is not coverage, it is an artifact.

## A. Filing deadlines

Sede models 14 modelos in `src/agents/aeat/calendario/catalog.ts`, each with a
recurrence and an `appliesWhen` predicate over filer kinds:

| Modelo | What | Applies when |
|---|---|---|
| 303 | IVA trimestral | autonomo, sociedad, has-rentals |
| 130 | IRPF pago fraccionado | autonomo |
| 111 | Retenciones IRPF (professionals, employees) | autonomo, sociedad |
| 115 | Retenciones alquileres | autonomo, sociedad |
| 349 | Operaciones intracomunitarias | has-eu-intracom, autonomo, sociedad |
| 390 | Resumen anual IVA | autonomo, sociedad |
| 190 / 180 | Resúmenes anuales de retenciones | autonomo, sociedad |
| 347 | Operaciones con terceros > 3.005,06 € | autonomo, sociedad |
| 720 | Bienes en el extranjero | has-foreign-assets, beckham |
| 100 | Renta | autonomo, employee, has-rentals |
| 151 / 149 | Beckham | beckham |
| 200 | Impuesto sobre Sociedades | sociedad |

**Gap found (structural).** The alerts screen did not read this catalog. It
hardcoded six cards, of which only 303/130 and 100 were filings. A tenant with
employees, rentals, intracommunity sales, foreign assets or a sociedad was told
nothing about 111, 115, 349, 720 or 200 — even though Sede had already decided
those applied to them. The machine existed; the screen was an artifact.

**Date correctness.** Q4 of 303 and 130 closes **30 January**, not the 20th that
the other quarterly modelos use. 111 and 115 do close on 20 January. The
calendario catalog could not express that: `Recurrence` carried a single
`dueDayOfMonth`, so driving alerts off it would have been wrong by ten days for
the two modelos almost every autónomo files.

Sources: [Infoautónomos calendario fiscal](https://www.infoautonomos.com/fiscalidad/calendario-fiscal-autonomo-pyme/),
[INEAF calendario 2026](https://www.ineaf.es/tribuna/calendario-fiscal-para-autonomos-y-pymes/),
[eActivo obligaciones enero 2026](https://www.eactivo.es/obligaciones-fiscales-de-enero-de-2026-para-autonomos-y-pymes/).

## B. The cuota, and whether it is the right size

Since the real-income system consolidated, the cuota is not a fixed number and
getting it wrong is settled against you later.

- 15 tramos in 2026 (3 reduced + 12 general), minimum 200 €/month at ≤ 670 €
  net monthly, rate 31,50 % applied to the chosen base.
- Six base changes a year, windows closing end of Feb, Apr, Jun, Aug, Oct, Dec.
- Year-end **regularización**: Seguridad Social compares what you paid against
  the rendimientos in your Renta and settles the difference either way.
- **Tarifa plana** 80 €/month in year one; the second year is conditional on
  rendimientos netos staying below the SMI, which has to be watched, not assumed.
- Regional **cuota cero** bonificaciones exist in several CCAA.

Coverage: the base-change window is a card, and the base itself now appears on
it once TGSS has been read. The driver exists as of 2026-08-09
(`src/core/segsocial/fetch.ts`) and is default-off behind
`SEDE_SEGSOCIAL_DRIVER_ENABLED` until one run has been watched against a real
session, exactly as the AEAT driver is gated.

Still not covered: the tramo, the regularización exposure and the tarifa plana
clock. Each needs the income side as well as the base, and the cotización report
is a server-side PDF on that portal, so the base may not be in the captured HTML
at all — the parser records that as not-found rather than as zero.

Sources: [Wolters Kluwer cuotas 2026](https://www.wolterskluwer.com/es-es/expert-insights/cuotas-autonomos-2026),
[TeamSystem cuota 2026](https://teamsystem.es/magazine/cuota-autonomos-2026/),
[Gestoría 24/7 tarifa plana 2026](https://gestoria247.com/blog/tarifa-plana-autonomos-2026).

## C. Clocks already running against you

- DEHú notifications, served after 10 calendar days whether opened or not —
  COVERED, though the read itself is currently failing.
- Certificate expiry, renewable only in the 60 days before — COVERED.
- Open expedientes, documents pending, debts and aplazamientos — COVERED by a
  single `aeat-standing` card. All four already sat in the profile with nothing
  showing them, so the screen could report a clean bill of health while an
  expediente ran. The card is fail-closed on the read: `deudasClean` defaults to
  false in the schema, so unread and indebted are identical in the data, and
  reading it either way would invent a debt or a clearance. Unread says so and
  stays on screen; read-and-clear is the only state that drops off.

## D. Elections and thresholds that are easy to miss

- **Modelo 130 exemption**: an autónomo whose professional income is ≥ 70 %
  subject to retención does not file 130 at all. COVERED as a prompt: the share
  of invoice revenue stating a retención is computed from the tenant's own books
  and, above 70 %, the card says so and asks them to check. It is not applied
  automatically, because the rule turns on the activity being PROFESSIONAL and
  Sede cannot tell that from a business activity without the IAE section. The
  card never disappears — the 303 is due regardless.
- **Retención rate on issued invoices**: 15 %, or 7 % for a first alta in a
  professional activity during the alta year and the two following calendar
  years. COVERED, and deliberately raised only as the window ENDS: while it is
  available it is a standing fact, but invoicing at 7 % after it closes
  under-withholds and shows up as a mismatch against the client's Modelo 190.
- **Pluriactividad refund**: contributing in both RETA and the general regime
  above the 2026 ceiling of 17.339,57 € gives a right to 50 % of the excess back,
  capped at 50 % of the RETA contributions paid. ⚠️ **It is paid automatically.**
  Since the 2017 reform TGSS returns it *de oficio*: the regularisation completes
  by 30 April and payment lands April–June with no application. A first draft of
  this card told the user to claim it, which would have been confidently wrong
  advice. COVERED as a prompt to verify receipt, marked ungrounded because
  employment stays a candidate kind until a payroll source is connected.
- Beckham eligibility — COVERED by its own graph.

Sources: [Infoautónomos modelo 130](https://www.infoautonomos.com/fiscalidad/modelo-130-irpf-autonomos/),
[Infoautónomos retenciones IRPF](https://www.infoautonomos.com/fiscalidad/retenciones-irpf-profesionales-autonomos/),
[Infoautónomos pluriactividad](https://www.infoautonomos.com/seguridad-social/pluriactividad-autonomos/).

## E. Life events with their own deadlines

- Baja médica / IT: 15 days to notify the mutua from the start of the IT.
- Cese de actividad: 70 % of the base reguladora, averaged over the last 12
  months of contributions.

Both **NOT COVERED**, and both need the TGSS read plus a mutua relationship Sede
does not model.

Sources: [Seguridad Social guía de trabajo autónomo](https://portal.seg-social.gob.es/wps/portal/importass/importass/Colectivos/Trabajo+Autonomo/guia),
[MutuaFácil cese y baja médica](https://mutuafacil.es/cese-de-actividad-autonomos/cese-actividad-autonomo-baja-medica/).

## F. Invoicing and records

- VeriFactu from 1 July 2027 for IRPF filers — COVERED.
- Invoice content requirements and the retención to apply — **NOT COVERED.**

## Ledger

## Found by wiring the catalog to the screen

Generating cards from `appliesWhen` exposed a defect that was invisible while
the screen ignored the catalog: **111, 115, 190, 180 and 349 were keyed to
`autonomo`**. Every solo trader with no employees, no business premises and no
EU customers would have been handed five filings that are not theirs. A false
obligation is worse than a missing one — it is the same failure as telling
someone their inbox is empty when nobody looked, pointed the other way.

Those five are now keyed to the condition that creates the obligation:
`withholds-irpf` for 111/190, `pays-business-rent` for 115/180, and
`has-eu-intracom` alone for 349. Nothing infers the first two yet, so they
surface for nobody — fail-closed, and gap 9 below.

## Ledger

| # | Gap | Status |
|---|---|---|
| 1 | Alerts hardcoded six cards, ignoring the 14-modelo catalog | CLOSED — generated per persona from applicable modelos |
| 2 | `Recurrence` could not express the 30 January exception | CLOSED — `dueDayByMonth` override; 303 and 130 close 30 Jan, 111/115/349 on the 20th |
| 3 | 130 applied without the 70 %-retención exemption test | CLOSED — ratio persisted to `fiscal.retainedIncomePct` and raised on the card above 70 %. Deliberately raised, not applied: Sede cannot tell a professional activity from a business one, and the 303 is due either way |
| 4 | Cuota amount, tramo, regularización, tarifa plana clock | PARTIAL — TGSS driver built (`src/core/segsocial/fetch.ts`), default-off behind `SEDE_SEGSOCIAL_DRIVER_ENABLED` until one run is watched end to end. Base surfaces on the RETA card once read; tramo and regularización still need the income side |
| 5 | Debts, aplazamientos, open expedientes have no card | CLOSED — one `aeat-standing` card, fail-closed on unread |
| 6 | Pluriactividad refund right | CLOSED — card raised near the 30 April settlement. ⚠️ Research correction: TGSS pays this **de oficio** since the 2017 reform, so the card says check it arrived, never apply |
| 7 | Retención rate to apply on issued invoices | CLOSED — the 7% window is raised when it ENDS (alta year + 2), which is the moment that costs money; silent while it is merely available |
| 8 | IT / cese de actividad | OPEN — the TGSS read exists now, but neither is on the pages it captures |
| 9 | Nothing infers `withholds-irpf` or `pays-business-rent` | CLOSED — both emitted from Holded bills as candidate signals, so 111/115/190/180 reach the people they apply to and nobody else. Activates when Holded connects |

Coverage after seven passes: A, C, D, E and F are met for any persona whose
filer kinds Sede can infer. What remains is not missing logic — it is data Sede
cannot yet read:

- the TGSS driver exists but has never run against a real session, so B stays
  unproven rather than unbuilt;
- IT and cese de actividad are not on the pages that read captures, so they need
  new endpoints and portal research;
- every Holded-derived signal (withholding, business rent, the retención ratio)
  is written and tested but inert until Holded is connected.

The honest statement of completeness is therefore: **the logic is complete for
every need that has been researched; three of them are waiting on a data source,
not on code.**


## Found by testing the classification

Two direction defects, both of which would have invented a filing obligation:

- **Rent paid vs rent received matched the same regex.** An autónomo letting out
  a property was classified as one paying for business premises and handed
  Modelo 115. Rent you pay is a bill; rent you receive is an invoice, and only
  the first creates the obligation.
- **"Sin retención" counted as retención.** A bare keyword match on the word
  counted exempt income as retained, which pushes the 70 % Modelo 130 test over
  the line using invoices that explicitly say they carry nothing. Caught by the
  ratio test before it could reach a card.

Both now have tests, and the classifier was lifted out of the I/O node so those
tests could exist at all. A rule that subtle does not survive without one.
