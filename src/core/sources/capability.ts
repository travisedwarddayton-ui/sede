/**
 * What each source holds, and whether Sede can read it at all today.
 *
 * Why this exists
 * ---------------
 * The grounding block used to hand the agent a bare list — "Not connected:
 * ajuntament, dgt, seg-social" — together with the instruction to "name the one
 * action that would settle it". For a source with a working driver that is
 * exactly right. For one Sede cannot read at all it is a trap: there IS no
 * action, so the model invents a plausible one.
 *
 * It did. Asked whether a RETA contribution base was right, the agent replied:
 * "Connect your payroll system (e.g. Holded, payroll provider) or upload your
 * latest payslip." An autónomo has no payslip, no payroll system and no
 * employment contract, and the RETA base is self-declared against net income,
 * not read off a wage. Two failures in one sentence: a fabricated resolver, and
 * an employee's mental model applied to someone who is not an employee.
 *
 * The honest shape of the gap is three states, not two:
 *
 *   connected            we have read it, the data is in the profile
 *   readable, unread     a driver exists, so naming the action is legitimate
 *   not readable         no driver exists, so the only true thing to say is
 *                        that Sede cannot read it yet
 *
 * `readable: false` is a statement about SEDE, never about the user. Nothing in
 * that state is their fault and nothing they can do fixes it, which is why
 * those entries carry an explicit prohibition rather than a resolver.
 *
 * Keeping this beside the portal registry rather than inside the grounding
 * builder means the fact "there is no TGSS driver" is written once, in the
 * place a person looks when they add one.
 */

export interface SourceCapability {
  /** What this system holds, in the user's terms rather than ours. */
  holds:    string;
  /** Whether Sede has a working driver for it today. */
  readable: boolean;
  /** readable: the single action that settles it. Never a guess. */
  settles?: string;
  /** not readable: what the agent must not offer as a substitute. */
  note?:    string;
}

/**
 * Portal slugs and profile keys disagree by a hyphen (`seg-social` in
 * PORTAL_REGISTRY, `segsocial` in profile.sources), which would otherwise list
 * one system twice under two names. Everything is normalised through here.
 */
export function normaliseSourceKey(key: string): string {
  return key.toLowerCase().replace(/[-_\s]/g, '');
}

const CAPABILITY: Record<string, SourceCapability> = {
  aeat: {
    holds:    'the censo, datos fiscales, filed returns, debts and open expedientes',
    readable: true,
    settles:  'sign in with the certificate — AEAT is read over mTLS, there is nothing to connect',
  },
  dehu: {
    holds:    'official notifications and the ten-day clock running on each one',
    readable: true,
    settles:  'sign in with the certificate, then Check now on the Notices screen',
  },
  holded: {
    holds:    'issued and received invoices, expenses, VAT and the chart of accounts',
    readable: true,
    settles:  'connect Holded under Integrations, or paste a Holded API key on the card',
  },
  email: {
    holds:    'correspondence from the Agencia, gestores, banks and clients',
    readable: true,
    settles:  'add an inbox under Integrations',
  },

  // ── No driver exists. Say so; never send the user to fix it. ─────────────
  segsocial: {
    holds:    'the contribution base, the history of base changes, the NUSS and the regime',
    readable: false,
    // About the SOURCE, not about any one person. How a base is arrived at
    // differs by regime, and which regime applies is a derived fact stated
    // elsewhere in the grounding block — so this points at that rather than
    // assuming. Writing "this user is autónomo" here would bake one persona
    // into a map every persona reads.
    note:     'How a base is arrived at depends on the regime, which the filer kinds above speak '
            + 'to: a self-employed base is self-declared against net income (rendimientos netos), '
            + 'an employed one follows the employer\'s payroll. Do not assume which applies, and '
            + 'do not ask for a document the stated regime would not produce. Without TGSS you can '
            + 'still work from a base or an income figure the user gives you and compute what it '
            + 'costs or saves at the published rates.',
  },
  dgt: {
    holds:    'vehicles, licence points and outstanding fines',
    readable: false,
  },
  ajuntament: {
    holds:    'padrón registration, IBI and other local taxes',
    readable: false,
  },
  extranjeria: {
    holds:    'residence permit and TIE status',
    readable: false,
  },
};

/**
 * Unknown keys fall back to "we do not know what this holds", NOT to "readable".
 * A new portal that nobody described here must never cause the agent to invent
 * a way of connecting it — the conservative answer is that Sede has not read it
 * and cannot say more.
 */
export function capabilityFor(key: string): SourceCapability {
  return CAPABILITY[normaliseSourceKey(key)] ?? {
    holds:    'data Sede has not described yet',
    readable: false,
  };
}

export function isReadable(key: string): boolean {
  return capabilityFor(key).readable;
}
