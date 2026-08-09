/**
 * Alert catalog — what is about to bite THIS person.
 *
 * Two kinds of card. Standing ones are written here: the DEHú clock, the
 * certificate, the RETA base window, VeriFactu. Filing ones are generated from
 * src/agents/aeat/calendario/catalog.ts against the tenant's own filer kinds,
 * because which modelos are yours depends on who you are, and a screen that
 * hardcodes six of them is right for one persona and wrong for the rest.
 *
 * Selection criterion for the standing four was not "list Spanish tax
 * obligations". It was: legal stakes × how often people get caught out ×
 * whether Sede can compute YOUR position rather than recite a rule at you. A card that cannot be grounded in
 * this tenant's real data says so (`grounded:false`) instead of showing a
 * plausible number — see [[feedback_no_simulations]]. Every date below is
 * either statutory or derived from `now`; none is hardcoded from a prior
 * deliverable, and each carries the source it came from.
 *
 * Researched 2026-08-09. Sources are on each entry and rendered in the UI, so
 * a reader can check the claim rather than trust it.
 *
 * Modelo 720 is no longer a special case: it is in the calendario catalog
 * behind `has-foreign-assets`, so it reaches exactly the people that kind is
 * inferred for and nobody else. The same principle now governs 111, 115 and
 * 349 — each keyed to the condition that creates the obligation rather than to
 * being an autónomo. See docs/INFORMATION_NEEDS.md for what is still open.
 */

import { CALENDAR_CATALOG, computeDueDates, type FilerKind } from '../../agents/aeat/calendario/catalog.js';

export type AlertSeverity = 'urgent' | 'due' | 'watch' | 'info' | 'unknown';

export interface AlertSource { label: string; url: string }

export interface AlertCard {
  id:        string;
  /** Short, user-side name. What the person controls, not what the system does. */
  title:     string;
  severity:  AlertSeverity;
  /** The live line — a countdown, a date, a status. Derived, never invented. */
  headline:  string;
  /** What happens if it is missed, or what to do next. One sentence. */
  detail:    string;
  /** The rule itself, so the card is checkable rather than authoritative. */
  rule:      string;
  /**
   * Optional because a card generated from the calendario catalog has no URL
   * to cite — the catalog carries a kbAnchor into the Spanish corpus, not a
   * link. Inventing one to satisfy a required field would be a fabrication on
   * the one screen that must not have any.
   */
  source?:   AlertSource;
  /** False when Sede lacks the data to compute this tenant's position. */
  grounded:  boolean;
  /**
   * Calendar days until this bites, negative once it has. Null when the card
   * is not a countdown at all — an open exposure, or an obligation whose next
   * date is not yet published.
   */
  dueInDays: number | null;
  /**
   * Whether this belongs on the alerts screen TODAY. A certificate 919 days
   * from expiry is a fact about the future, not something that needs watching,
   * and a screen that raises it teaches people to ignore the screen.
   *
   * True when either:
   *   • it lands inside ALERT_HORIZON_DAYS, overdue included, or
   *   • it is an exposure Sede cannot rule out — DEHú unread, certificate
   *     expiry unknown. Those have no countdown but are live by nature: the
   *     absence of a date is the problem.
   *
   * Everything else still ships in the payload, so the UI can say what is
   * coming without putting a card up for it.
   */
  live:      boolean;
  /**
   * How this gets RESOLVED. The value of this screen is not that it tells you
   * about a deadline — anyone can buy a calendar. It is that the next step is
   * one tap away and already framed.
   *
   *   task    starts the conversation that does the work, pre-loaded
   *   link    the official page where the thing is actually done
   *   fetch   goes and reads the source now, with the cert already in hand
   *
   * A card without an action is a card that has nothing to offer, so every one
   * of them carries one.
   */
  action?: {
    kind:  'task' | 'link' | 'fetch';
    label: string;
    /** kind:'link' — the official page. kind:'task' — the opening message. */
    href?: string;
    say?:  string;
  };
}

// ---------------------------------------------------------------------------
// Date helpers — pure, UTC-safe, no dependencies
// ---------------------------------------------------------------------------

const DAY = 86_400_000;

function d(y: number, m: number, day: number): Date {
  return new Date(Date.UTC(y, m - 1, day));
}

/**
 * Whole calendar days from `now` to `then`. Negative once `then` has passed.
 *
 * BOTH ends are normalised to UTC midnight. A certificate's notAfter carries a
 * real time of day, so comparing it raw against midnight-today makes the
 * countdown depend on the hour — "expires in 30 days" would become 31 for a
 * certificate that lapses at noon. A countdown of calendar days should not
 * care what time it is.
 */
function daysUntil(now: Date, then: Date): number {
  const a = Date.UTC(now.getUTCFullYear(),  now.getUTCMonth(),  now.getUTCDate());
  const b = Date.UTC(then.getUTCFullYear(), then.getUTCMonth(), then.getUTCDate());
  return Math.round((b - a) / DAY);
}

function fmt(date: Date): string {
  return date.toLocaleDateString('en-GB', {
    day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC',
  });
}

/** "in 12 days" / "today" / "8 days ago" — one phrasing everywhere. */
function countdown(n: number): string {
  if (n === 0) return 'today';
  if (n === 1) return 'tomorrow';
  if (n > 0)   return `in ${n} days`;
  return `${Math.abs(n)} days ago`;
}

function severityFromDays(n: number): AlertSeverity {
  if (n < 0)  return 'info';
  if (n <= 7) return 'urgent';
  if (n <= 30) return 'due';
  return 'watch';
}

/**
 * How near a deadline has to be before it is worth raising.
 *
 * Sixty days is not arbitrary here: it is the window in which every obligation
 * on this page can still be acted on. An FNMT certificate can only be renewed
 * in the 60 days before it expires, so before that there is genuinely nothing
 * to do; a quarterly filing is preparable within a couple of months; a RETA
 * window is at most two months long by construction.
 */
export const ALERT_HORIZON_DAYS = 60;

/** Overdue counts as live. Something that has already bitten still needs saying. */
function withinHorizon(days: number | null): boolean {
  return days !== null && days <= ALERT_HORIZON_DAYS;
}

// ---------------------------------------------------------------------------
// 1 — Quarterly self-assessments (303 / 130)
// ---------------------------------------------------------------------------

/**
 * Filing windows open on the 1st. Q1–Q3 close on the 20th of April, July and
 * October — but the FOURTH quarter closes on 30 January, not the 20th.
 *
 * That asymmetry used to be the reason this function existed rather than
 * reading the recurrence out of src/agents/aeat/calendario/catalog.ts, whose
 * `Recurrence` carried a single dueDayOfMonth and was therefore wrong for
 * January by ten days. The type now takes a `dueDayByMonth` override and 303
 * and 130 carry `{ 1: 30 }`, so the catalog is correct and the generated cards
 * read from it. This function survives as the boundary-tested reference the
 * date tests assert against.
 */
export function nextQuarterlyDeadline(now: Date): Date {
  const y = now.getUTCFullYear();
  const candidates = [d(y, 1, 30), d(y, 4, 20), d(y, 7, 20), d(y, 10, 20), d(y + 1, 1, 30)];
  return candidates.find((c) => daysUntil(now, c) >= 0) ?? d(y + 1, 1, 30);
}

// ---------------------------------------------------------------------------
// 2 — RETA contribution-base change windows
// ---------------------------------------------------------------------------

/**
 * Six windows a year. A request lands in the window it is made in and takes
 * effect on the 1st of the following stated month.
 */
const RETA_WINDOWS: Array<{ closesMonth: number; closesDay: number; effectiveLabel: string }> = [
  { closesMonth: 2,  closesDay: 28, effectiveLabel: '1 March' },      // Jan 1 – last day of Feb
  { closesMonth: 4,  closesDay: 30, effectiveLabel: '1 May' },
  { closesMonth: 6,  closesDay: 30, effectiveLabel: '1 July' },
  { closesMonth: 8,  closesDay: 31, effectiveLabel: '1 September' },
  { closesMonth: 10, closesDay: 31, effectiveLabel: '1 November' },
  { closesMonth: 12, closesDay: 31, effectiveLabel: '1 January' },
];

export function currentRetaWindow(now: Date): { closes: Date; effectiveLabel: string } {
  const y = now.getUTCFullYear();
  // Leap-safe: February closes on the last day of the month, whatever it is.
  const lastOfFeb = new Date(Date.UTC(y, 2, 0)).getUTCDate();
  for (const w of RETA_WINDOWS) {
    const day = w.closesMonth === 2 ? lastOfFeb : w.closesDay;
    const closes = d(y, w.closesMonth, day);
    if (daysUntil(now, closes) >= 0) return { closes, effectiveLabel: w.effectiveLabel };
  }
  return { closes: d(y + 1, 2, new Date(Date.UTC(y + 1, 2, 0)).getUTCDate()), effectiveLabel: '1 March' };
}

// ---------------------------------------------------------------------------
// 3 — Renta campaign
// ---------------------------------------------------------------------------

/**
 * The 2025 campaign ran 8 April – 30 June 2026. Later campaigns keep the
 * April–June shape but AEAT fixes the exact days each year by Orden, so we
 * only assert precise dates for a campaign that has been published.
 */
const RENTA_2025 = { opens: d(2026, 4, 8), closes: d(2026, 6, 30), taxYear: 2025 };

// ---------------------------------------------------------------------------
// 4 — VeriFactu
// ---------------------------------------------------------------------------

/** RDL 15/2025 (BOE 3 Dec 2025) postponed this a second time. */
const VERIFACTU_AUTONOMO_START = d(2027, 7, 1);   // IRPF filers
const VERIFACTU_SOCIEDAD_START = d(2027, 1, 1);   // Impuesto sobre Sociedades

// ---------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------

export interface AlertInputs {
  now: Date;
  /** From the certificate the user signed in with. Null when unknown. */
  certNotAfter?: Date | null;
  /** Unread DEHú items, when a live pull has actually happened. */
  dehu?: { connected: boolean; pending?: number; oldestDeposited?: Date | null };
  /**
   * What AEAT already has open. Every count here is meaningless until
   * `connected` is true — unread, the schema defaults would read as a clean
   * bill of health, which is the one thing this card must never invent.
   */
  /**
   * Share of invoice revenue that states a retención (0..1), and what it was
   * computed over. Absent means not computed — never 0. Used only to RAISE the
   * Modelo 130 exemption as something to check, never to drop the filing.
   */
  retainedIncomePct?:     number;
  retainedIncomeBaseEur?: number;
  /**
   * First alta in RETA, from AEAT censo. Drives the reduced-retención window,
   * which runs to the end of the second calendar year after the alta year.
   * Null when the censo has not been read — the card then does not appear at
   * all rather than assuming a start date.
   */
  altaDate?: string | Date | null;
  /**
   * What TGSS says, once it has actually been read. `contributionBaseEur`
   * absent means unread — never zero. A zero base would render as a factual
   * claim about what this person pays.
   */
  segsocial?: {
    connected:            boolean;
    contributionBaseEur?: number;
    regime?:              string;
  };
  aeat?: {
    connected:            boolean;
    deudasClean?:         boolean;
    totalDebtEur?:        string;
    hasAplazamiento?:     boolean;
    expedientesOpen?:     number;
    docsPendientesCount?: number;
  };
  /**
   * This tenant's filer kinds, which decide WHICH modelos are theirs. Empty
   * means Sede has not worked out what they file, and no filing card is shown
   * at all — a guessed obligation is worse than a missing one.
   */
  filerKinds?: FilerKind[];
  /**
   * True when the kinds above are inferred candidates rather than established
   * fact. Cards are still shown, because a likely deadline is worth raising,
   * but they carry grounded:false so the UI says the position is unconfirmed.
   */
  filerKindsAreCandidates?: boolean;
}

/**
 * Researched copy for modelos we have gone and checked, merged onto the card
 * generated from the calendario catalog.
 *
 * The catalog is the source of truth for WHICH modelos apply and WHEN. It is
 * written for a filer preparing a form, in Spanish, at length. An alert card
 * has one sentence. Where that sentence has been researched and sourced, it
 * belongs here; where it has not, the card falls back to the catalog's own
 * description and says nothing it cannot support.
 */
const MODELO_COPY: Record<string, { detail?: string; rule?: string; source?: AlertSource }> = {
  '303': {
    rule: 'Windows open on the 1st and close on the 20th of April, July and October. The fourth '
        + 'quarter is the exception: it closes on 30 January. Direct debit closes five days '
        + 'earlier than the filing deadline. Filing late of your own accord costs a 1% surcharge '
        + 'plus 1% for each further month, up to 12 months; if the Agencia asks first, the '
        + 'penalty is 50–150% instead.',
    source: {
      label: 'Cuéntica — calendario fiscal 2026 para autónomos',
      url: 'https://cuentica.com/asesoria/calendario-fiscal-2026-autonomos-empresas/',
    },
  },
  '100': {
    rule: 'Every autónomo must file, whatever they earned — including a year with no income or a '
        + 'loss. The €22,000 and €15,876 thresholds people quote apply to employment income and '
        + 'do not protect anyone who was registered as autónomo at any point in the year '
        + '(Real Decreto-ley 13/2022).',
    source: {
      label: 'Infoautónomos — declaración de la renta de los autónomos',
      url: 'https://www.infoautonomos.com/fiscalidad/declaracion-renta-autonomos/',
    },
  },
  '130': {
    rule: 'Pago fraccionado of 20% of the quarter\'s profit, for autónomos in estimación directa. '
        + 'An autónomo whose professional income is at least 70% subject to retención does not '
        + 'file it at all — Sede does not yet test that threshold, so check it applies to you.',
  },
};

/**
 * The next real date for a recurrence, and whether we are before its window
 * opens. Scans last year through next year so a January close belonging to the
 * previous tax year is not missed in December, and so the first date of next
 * year is found in the days after the last one of this year has passed.
 */
function nextOccurrence(rec: any, now: Date): { due: Date; opens: Date | null } | null {
  const y = now.getUTCFullYear();
  const dates = [y - 1, y, y + 1]
    .flatMap((yr) => computeDueDates(rec, yr))
    .map((s) => new Date(`${s}T00:00:00Z`))
    .sort((a, b) => a.getTime() - b.getTime());
  const due = dates.find((dt) => daysUntil(now, dt) >= 0);
  if (!due) return null;
  const opens = rec.windowStartMonth
    ? d(due.getUTCFullYear(), rec.windowStartMonth, rec.windowStartDay ?? 1)
    : null;
  return { due, opens };
}

/** First sentence of the catalog's Spanish description, for the card face. */
function firstSentence(text: string): string {
  const m = text.match(/^[^.]+\./);
  return (m ? m[0] : text).trim();
}

/**
 * One card per modelo that applies to THIS tenant.
 *
 * 303 and 130 are merged: they share every deadline, are filed together, and
 * keeping the combined id preserves the drill-in the UI already routes. Every
 * other applicable modelo gets its own card, which is the whole point — the
 * screen is generated from the tenant's position rather than from a list
 * somebody wrote once.
 */
export function modeloCards(
  now: Date,
  kinds: FilerKind[],
  established: boolean,
  retainedPct?: number,
): AlertCard[] {
  // Only meaningful once there is revenue behind it; the caller passes it
  // through only when the profile actually holds a computed ratio.
  const exemptionLikely = typeof retainedPct === 'number' && retainedPct >= 0.7;
  // No kinds means Sede has not worked out what this person files. A guessed
  // obligation is worse than a missing one, so nothing is emitted.
  if (!kinds.length) return [];

  const applicable = CALENDAR_CATALOG.filter((e) => e.appliesWhen.some((k) => kinds.includes(k)));
  const has303 = applicable.some((e) => e.code === '303');
  const has130 = applicable.some((e) => e.code === '130');
  const merged = has303 && has130;

  const out: AlertCard[] = [];
  for (const entry of applicable) {
    if (merged && entry.code === '130') continue;     // folded into the 303 card

    const occ = nextOccurrence(entry.recurrence, now);
    if (!occ) continue;
    const notYetOpen = occ.opens ? daysUntil(now, occ.opens) > 0 : false;
    const left = notYetOpen ? daysUntil(now, occ.opens!) : daysUntil(now, occ.due);
    const copy = MODELO_COPY[entry.code] ?? {};

    const title = merged && entry.code === '303'
      ? 'Quarterly VAT and income tax'
      : entry.title.replace(/^Modelo\s+\d+\s+—\s+/, `Modelo ${entry.code} — `);

    out.push({
      id: merged && entry.code === '303' ? 'quarterly-303-130' : `modelo-${entry.code}`,
      title,
      severity: severityFromDays(left),
      dueInDays: left,
      live: withinHorizon(left),
      headline: notYetOpen ? `Opens ${countdown(left)}` : `Due ${countdown(left)}`,
      detail: copy.detail
        ?? (merged && entry.code === '303'
          ? `Modelo 303 (VAT) and Modelo 130 (IRPF payment on account) for the closing quarter, filed by ${fmt(occ.due)}.`
            // Raise the exemption, never apply it. An autónomo in a PROFESSIONAL
            // activity whose income is ≥70% retained does not file 130 — but
            // this reads invoice wording and cannot tell a professional
            // activity from a business one, so it is a prompt to check.
            + (exemptionLikely
              ? ` Around ${Math.round(retainedPct! * 100)}% of your invoiced income states a retención;`
                + ' above 70% a professional activity does not file the 130 at all, so check whether'
                + ' it still applies to you. The 303 does either way.'
              : '')
          : `${firstSentence(entry.description)} Filed by ${fmt(occ.due)}.`),
      rule: copy.rule ?? `${firstSentence(entry.description)} ${entry.penaltyNote}`,
      ...(copy.source ? { source: copy.source } : {}),
      // A candidate filer kind is not an established one, and a card built on
      // one must say the position is unconfirmed rather than assert it.
      grounded: established,
      action: {
        kind: 'task',
        label: 'Start this filing',
        say: `Help me prepare ${merged && entry.code === '303' ? 'my Modelo 303 and Modelo 130' : entry.title} `
           + `for the current period. AEAT wants: ${entry.requirements.join('; ')}. `
           + 'Start with what you already know and tell me what is missing.',
      },
    });
  }
  return out;
}

export function buildAlerts(input: AlertInputs): AlertCard[] {
  const now = input.now;
  const cards: AlertCard[] = [];

  // ── 1. DEHú — the ten-day clock ────────────────────────────────────────
  // Highest stakes on this page: the clock runs whether or not anyone opens
  // the notification, and it runs in calendar days.
  {
    const connected = !!input.dehu?.connected;
    const pending = input.dehu?.pending ?? 0;
    // The ten-day clock on the oldest thing waiting, when a real pull gave us
    // a deposit date. Without one there is no countdown to show, which is not
    // the same as there being no urgency.
    const oldest = input.dehu?.oldestDeposited ?? null;
    const dehuDue = pending > 0 && oldest
      ? daysUntil(now, new Date(oldest.getTime() + 10 * DAY))
      : null;
    cards.push({
      id: 'dehu-10-day',
      title: 'Unopened official notifications',
      severity: !connected ? 'unknown' : pending > 0 ? 'urgent' : 'info',
      dueInDays: dehuDue,
      // Unread is live because Sede cannot rule anything out; items waiting are
      // live because the clock is running. Checked and empty is the one state
      // that does not belong on this screen: there is nothing to watch.
      live: !connected || pending > 0,
      headline: !connected
        ? 'Not read yet'
        : pending > 0
          ? `${pending} waiting`
          : 'Nothing waiting',
      detail: !connected
        // Never explain the machinery. The one thing this line has to prevent
        // is a blank card reading as a clear inbox, so it says that outright.
        ? 'Nothing has been checked. That is not the same as no items.'
        : pending > 0
          ? 'Open these before day ten. After that the appeal and payment clocks are already running.'
          : 'Sede checked DEHú and found nothing pending.',
      rule: 'A notification left unopened in DEHú is treated as legally served after 10 calendar '
          + 'days — weekends and holidays included. Deadlines to appeal, claim or pay start from '
          + 'that date whether or not you read it. Electronic notification is mandatory for autónomos.',
      source: {
        label: 'Agencia Tributaria can seize accounts over unread notifications',
        url: 'https://www.autonomosyemprendedor.es/articulo/pymes/agencia-tributaria-puede-embargar-autonomos-han-revisado-notificaciones-diez-dias/20260514181519053756.html',
      },
      grounded: connected,
      // Never "connect". The credential is the certificate they signed in
      // with; asking them to connect something implies a step that does not
      // exist and that Sede could have done itself.
      action: pending > 0
        ? { kind: 'task', label: 'Open what is waiting', say: 'Show me my pending official notifications and which one runs out first.' }
        : { kind: 'fetch', label: connected ? 'Check again' : 'Check now' },
    });
  }

  // ── 2. Digital certificate expiry ──────────────────────────────────────
  // Sede knows this exactly — it is the certificate you signed in with.
  {
    const notAfter = input.certNotAfter ?? null;
    if (notAfter) {
      const left = daysUntil(now, notAfter);
      const renewOpens = new Date(notAfter.getTime() - 60 * DAY);
      const inRenewalWindow = left <= 60 && left >= 0;
      cards.push({
        id: 'cert-expiry',
        title: 'Your digital certificate',
        severity: left < 0 ? 'urgent' : left <= 60 ? 'urgent' : left <= 120 ? 'due' : 'watch',
        dueInDays: left,
        // Renewal is impossible until the 60-day window opens, so before that
        // there is literally nothing to do about it. This card raises itself
        // exactly when it becomes actionable.
        live: withinHorizon(left),
        headline: left < 0 ? `Expired ${countdown(left)}` : `Expires ${countdown(left)}`,
        detail: left < 0
          ? 'Expired certificates cannot be renewed. You will need to request a new one and accredit your identity in person again.'
          : inRenewalWindow
            ? 'Renewal is open now and runs entirely online while the certificate is still valid. Do it before it lapses.'
            : `Renewal opens on ${fmt(renewOpens)}. It can only be done in the 60 days before expiry.`,
        rule: 'FNMT personal certificates are valid for 2 years (4 years if issued before 2025). '
            + 'They can be renewed online only during the 60 calendar days before expiry, and only '
            + 'while still valid. Once expired, renewal is impossible and the process restarts with '
            + 'in-person accreditation.',
        source: {
          label: 'FNMT — when to renew a personal certificate',
          url: 'https://www.sede.fnmt.gob.es/preguntas-frecuentes/certificado-de-persona-fisica/-/asset_publisher/eIal9z2VE0Kb/content/1158-cuando-he-de-renovar-mi-certificado-',
        },
        grounded: true,
        action: left < 0 || inRenewalWindow
          ? { kind: 'link', label: left < 0 ? 'Request a new certificate' : 'Renew it now',
              href: 'https://www.sede.fnmt.gob.es/certificados/persona-fisica/renovar' }
          : { kind: 'task', label: 'Remind me what renewal needs',
              say: 'What do I need to renew my FNMT certificate, and when exactly can I start?' },
      });
    } else {
      cards.push({
        id: 'cert-expiry',
        title: 'Your digital certificate',
        severity: 'unknown',
        dueInDays: null,
        // No date at all. Live because the missing date is itself the problem:
        // an expiry Sede cannot see is one nobody is tracking.
        live: true,
        headline: 'Expiry unknown',
        detail: 'Sign in with your certificate and Sede will track the renewal window for you.',
        rule: 'FNMT personal certificates are valid for 2 years (4 years if issued before 2025) and '
            + 'can only be renewed online in the 60 days before expiry, while still valid.',
        source: {
          label: 'FNMT — when to renew a personal certificate',
          url: 'https://www.sede.fnmt.gob.es/preguntas-frecuentes/certificado-de-persona-fisica/-/asset_publisher/eIal9z2VE0Kb/content/1158-cuando-he-de-renovar-mi-certificado-',
        },
        grounded: false,
      });
    }
  }

  // ── 3. Every filing that is actually THIS tenant's ─────────────────────
  // Generated from the calendario catalog rather than hardcoded. Sede already
  // decides which of the 14 modelos apply to a person from their filer kinds;
  // the screen used to ignore that and show two, so anyone with employees,
  // rentals, intracommunity sales, foreign assets or a sociedad was told
  // nothing about 111, 115, 349, 720 or 200. Reading the catalog is what makes
  // this screen right for a thousand people rather than for one.
  cards.push(...modeloCards(now, input.filerKinds ?? [], !input.filerKindsAreCandidates, input.retainedIncomePct));

  // ── 4. RETA contribution base ──────────────────────────────────────────
  {
    const w = currentRetaWindow(now);
    const left = daysUntil(now, w.closes);
    cards.push({
      id: 'reta-base-window',
      title: 'Change your social security base',
      severity: severityFromDays(left),
      dueInDays: left,
      live: withinHorizon(left),
      headline: `Window closes ${countdown(left)}`,
      // The base is stated only when TGSS has actually been read. Unread, the
      // card says what to do without pretending to know what is being paid —
      // an invented base here is a number somebody would act on.
      detail: (input.segsocial?.contributionBaseEur !== undefined
          ? `You are on a base of €${input.segsocial.contributionBaseEur.toFixed(2)} a month. `
          : '')
        + `Ask by ${fmt(w.closes)} and the new base applies from ${w.effectiveLabel}. `
        + 'Getting it wrong is not free: the year is settled against your real income afterwards.',
      rule: 'Contributions are based on real income. You may change your base up to 6 times a year, '
          + 'in windows closing at the end of February, April, June, August, October and December. '
          + 'In 2026 there are 15 brackets from €200 to €590 a month, and the MEI rises to 0.9%.',
      source: {
        label: 'Infoautónomos — bases y tipos de cotización 2026',
        url: 'https://www.infoautonomos.com/seguridad-social/bases-y-tipos-de-cotizacion-en-el-regimen-de-autonomos/',
      },
      grounded: true,
      action: { kind: 'task', label: 'Check if my base is wrong',
                say: 'Is my social security base right for what I actually earn, and what would changing it cost or save me?' },
    });
  }



  // ── 5. What the Agencia already has open against you ───────────────────
  // Debts, an aplazamiento being kept to, open expedientes and documents they
  // are waiting on. All four already sat in the profile and none of them had a
  // card, so the screen could show a clean bill of health while an expediente
  // was running. One card rather than four, because these are one question:
  // is anything open with AEAT.
  {
    const a = input.aeat;
    const connected = !!a?.connected;
    // Counts only mean something once AEAT has actually been read. Unread,
    // `deudasClean: false` is the schema default and says nothing at all —
    // reporting it as a debt would invent one.
    const open = connected
      ? [
          a?.deudasClean === false ? `debt outstanding${a?.totalDebtEur ? ` (${a.totalDebtEur})` : ''}` : null,
          a?.hasAplazamiento ? 'an aplazamiento being kept to' : null,
          (a?.expedientesOpen ?? 0) > 0 ? `${a!.expedientesOpen} open expediente(s)` : null,
          (a?.docsPendientesCount ?? 0) > 0 ? `${a!.docsPendientesCount} document(s) they are waiting on` : null,
        ].filter(Boolean) as string[]
      : [];

    cards.push({
      id: 'aeat-standing',
      title: 'Open with the Agencia',
      severity: !connected ? 'unknown' : open.length ? 'urgent' : 'info',
      dueInDays: null,
      // Unread is live for the same reason the DEHú card is: Sede cannot rule
      // anything out. Read and clear is the one state that drops off.
      live: !connected || open.length > 0,
      headline: !connected ? 'Not read yet' : open.length ? `${open.length} open` : 'Nothing outstanding',
      detail: !connected
        ? 'Nothing has been checked. That is not the same as nothing outstanding.'
        : open.length
          ? `${open.join(', ')}. Interest and surcharges run from the original due date, not from when you find out.`
          : 'No debts, no aplazamiento, no open expedientes and no documents pending.',
      rule: 'AEAT charges interés de demora on unpaid debt from the day after the voluntary period '
          + 'closes, and can move to embargo once the executive period opens. An expediente left '
          + 'unanswered is resolved on the file as it stands, so silence is a decision. '
          + 'An aplazamiento lapses in full if an instalment is missed.',
      grounded: connected,
      action: { kind: 'task', label: 'Show me what is open',
                say: 'What does the Agencia currently have open against me — debts, aplazamientos, expedientes or documents pending — and what is the deadline on each?' },
    });
  }

  // ── 5b. The reduced retención running out ──────────────────────────────
  // A new autónomo in a professional activity may invoice at 7% instead of 15%
  // for the alta year and the two following ones. The moment that matters is
  // not while it is available — that is a standing fact, not an alert — but
  // when it ENDS, because invoices issued after it must carry 15%. Getting
  // that wrong under-withholds and shows up as a discrepancy against the
  // client's Modelo 190.
  {
    const alta = input.altaDate ? new Date(input.altaDate) : null;
    if (alta && !Number.isNaN(alta.getTime())) {
      // Alta year plus the two following, so it expires on 31 December of
      // altaYear + 2.
      const endsOn = d(alta.getUTCFullYear() + 2, 12, 31);
      const left = daysUntil(now, endsOn);
      if (left >= 0) {
        cards.push({
          id: 'retencion-reducida',
          title: 'Reduced IRPF retención on your invoices',
          severity: severityFromDays(left),
          dueInDays: left,
          live: withinHorizon(left),
          headline: `7% available until ${fmt(endsOn)}`,
          detail: `From ${fmt(d(alta.getUTCFullYear() + 3, 1, 1))} your invoices carry 15% again. `
                + 'Applies to professional activities, and using it is your choice, not an obligation.',
          rule: 'A first alta in a professional activity may apply 7% retención in the year of alta '
              + 'and the two following calendar years, instead of the general 15%. The reduced rate '
              + 'is optional. What is not optional is that the rate on the invoice matches what the '
              + 'client declares in their Modelo 190 — a mismatch is what generates the requerimiento.',
          source: {
            label: 'Infoautónomos — retención reducida del IRPF para nuevos autónomos',
            url: 'https://www.infoautonomos.com/blog/autonomos/retencion-reducida-del-irpf-nuevos-autonomos/',
          },
          grounded: true,
          action: { kind: 'task', label: 'What rate should I be invoicing at',
                    say: 'What IRPF retención should my invoices carry right now, and when does that change?' },
        });
      }
    }
  }

  // ── 5c. Pluriactividad — money owed back, automatically ────────────────
  // Contributing in both RETA and the general regime above the annual ceiling
  // creates a right to 50% of the excess back. Since the 2017 reform TGSS pays
  // this DE OFICIO — no application — with the regularisation completing by
  // 30 April and payment landing between April and June.
  //
  // So the card must not tell anyone to claim it. Telling someone to apply for
  // something that arrives automatically wastes their afternoon and makes the
  // product look like it does not know the rules. What is worth saying is: it
  // should have arrived, check that it did.
  {
    const kinds = input.filerKinds ?? [];
    if (kinds.includes('autonomo') && kinds.includes('employee')) {
      const y = now.getUTCFullYear();
      const cutoff = d(y, 4, 30);
      const target = daysUntil(now, cutoff) >= 0 ? cutoff : d(y + 1, 4, 30);
      const left = daysUntil(now, target);
      cards.push({
        id: 'pluriactividad-refund',
        title: 'Overpaid contributions in pluriactividad',
        severity: severityFromDays(left),
        dueInDays: left,
        live: withinHorizon(left),
        headline: `Settled by ${fmt(target)}`,
        detail: 'If your RETA and employed contributions together passed the annual ceiling, half the '
              + 'excess comes back to you. It is paid automatically, so the thing to do is check it '
              + 'arrived, not apply for it.',
        rule: 'Contributing in more than one regime above the annual ceiling gives a right to 50% of '
            + 'the excess, capped at 50% of the RETA contributions paid. Since the 2017 reform the '
            + 'Tesorería returns it de oficio: the regularisation completes by 30 April and payment '
            + 'usually lands between April and June, with no application from you.',
        source: {
          label: 'Infoautónomos — la pluriactividad de los autónomos y su cotización',
          url: 'https://www.infoautonomos.com/seguridad-social/pluriactividad-autonomos/',
        },
        // Employment is a candidate kind until a payroll source is connected,
        // so this is a prompt to check, never an assertion that money is owed.
        grounded: false,
        action: { kind: 'task', label: 'Check if I am owed a refund',
                  say: 'I have been both autónomo and employed. Was I over the contribution ceiling, and did the automatic refund arrive?' },
      });
    }
  }

  // ── 6. VeriFactu — the deadline that moved ─────────────────────────────
  // On this page because the common belief is wrong in the expensive
  // direction: people are being sold urgent migrations for a 2026 date that
  // no longer exists.
  {
    const left = daysUntil(now, VERIFACTU_AUTONOMO_START);
    cards.push({
      id: 'verifactu',
      title: 'Invoicing software rules',
      severity: left <= 180 ? 'due' : 'info',
      dueInDays: left,
      live: withinHorizon(left),
      headline: `Applies from ${fmt(VERIFACTU_AUTONOMO_START)}`,
      detail: `${countdown(left).replace('in ', '')} away. If you were told July 2026, that date `
            + 'was moved — but your invoicing software still has to be compliant by the new one.',
      rule: 'Real Decreto-ley 15/2025 (BOE 3 December 2025) postponed VeriFactu a second time. '
          + `Companies paying Impuesto sobre Sociedades start ${fmt(VERIFACTU_SOCIEDAD_START)}; `
          + `autónomos filing IRPF start ${fmt(VERIFACTU_AUTONOMO_START)}.`,
      source: {
        label: 'ICAM — VeriFactu postponed to 2027',
        url: 'https://web.icam.es/se-retrasa-al-2027-la-entrada-en-vigor-de-verifactu-la-nueva-normativa-de-facturacion-electronica/',
      },
      grounded: true,
      action: { kind: 'task', label: 'Check if I am affected',
                say: 'Does VeriFactu apply to how I invoice, and what would I have to change before it starts?' },
    });
  }

  return cards;
}
