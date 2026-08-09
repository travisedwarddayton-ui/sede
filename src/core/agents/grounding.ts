/**
 * What Sede already knows about this user, written for the agent.
 *
 * The problem this solves: `buildSystemPrompt(tenant)` in the provisioner only
 * ever received the tenant's NAME, so every conversation started with an agent
 * that knew nothing and therefore asked. Meanwhile the profile document held
 * the NIF, the certificate, the candidate filer kinds, the applicable modelos
 * and which sources are connected. Asking a user for something the system is
 * already holding is the rudest thing an assistant can do.
 *
 * Injected at CHAT time rather than provision time on purpose. Agent configs
 * are persisted at provision; the profile changes every login. Baking the
 * grounding into the stored prompt would freeze it at whatever was true the
 * day the tenant was created.
 *
 * Two hard rules govern what goes in here:
 *
 *   1. Only facts. Every line is read from the profile or the graph. Nothing
 *      is inferred into a statement of fact — a candidate stays labelled a
 *      candidate, and "unknown" is written as unknown rather than omitted.
 *      An omitted unknown reads as absence of a problem.
 *
 *   2. Unknowns are stated WITH the action that would settle them, so the
 *      agent can tell the user what to connect instead of interrogating them.
 */

import type { UserProfile } from '../profile/types.js';
import { PORTAL_REGISTRY } from '../login/portals.js';
import { capabilityFor, normaliseSourceKey } from '../sources/capability.js';

/** What actually settles each gap, so the agent never has to guess or ask. */
const RESOLVER: Record<string, string> = {
  regime:  'connect AEAT (datos censales is authoritative for the regime)',
  sources: 'connect the relevant portal under Integrations',
};

function fmtDate(d: unknown): string | null {
  if (!d) return null;
  const dt = new Date(d as any);
  return Number.isNaN(dt.getTime()) ? null : dt.toISOString().slice(0, 10);
}

/**
 * Returns a prompt block, or '' when there is genuinely nothing to say (which
 * should only happen before the first cert login).
 */
export function buildGroundingBlock(profile: UserProfile | null): string {
  if (!profile) return '';

  const id = (profile as any).identity ?? {};
  const fi = (profile as any).fiscal ?? {};
  const src = (profile as any).sources ?? {};

  const known: string[] = [];
  const unknown: string[] = [];

  // ── Identity ──────────────────────────────────────────────────────────
  if (id.fullName) known.push(`Full name: ${id.fullName}`);
  if (id.nif) {
    // A NIF beginning X/Y/Z is a NIE — a foreign national resident in Spain.
    // Worth stating because it changes which questions are even relevant
    // (Beckham, Modelo 720, residency, permit renewals).
    const isNie = /^[XYZ]/i.test(String(id.nif));
    known.push(`Tax ID: ${id.nif}${isNie ? ' (a NIE — foreign national resident in Spain)' : ''}`);
  }
  const notAfter = fmtDate(id.certIdentity?.notAfter);
  if (notAfter) {
    known.push(`Digital certificate: issued by ${id.certIdentity?.issuerCN ?? 'an unknown CA'}, valid until ${notAfter}`);
  }

  // ── Residency ─────────────────────────────────────────────────────────
  // The fact this adviser's whole job turns on. Stated by the person, because
  // no portal Sede models carries it — so it is marked as such. Self-reported
  // is authoritative for acting on, and NOT the same as verified.
  const permit = id.permit;
  if (permit?.kind) {
    known.push(`Residence permit: ${permit.kind}`
      + (permit.expires ? `, expires ${String(permit.expires).slice(0, 10)}` : ', expiry not stated')
      + '. SELF-REPORTED by the user — treat as authoritative for what to do, '
      + 'but never cite it as though Sede verified it, and do NOT ask them to confirm it again.');
    if (permit.conditions) known.push(`Permit conditions, in their words: ${permit.conditions}`);
  } else {
    unknown.push('Residence permit and expiry — NOT KNOWN. Sede cannot read this: '
      + 'Mercurio does not carry TIE expiry or permit kind, and the Policía Nacional sede that '
      + 'does is not connected. Ask the user ONCE, early, and only if the answer bears on what '
      + 'they asked — their permit gates almost everything else, so it is worth one question.');
  }

  // ── Fiscal ────────────────────────────────────────────────────────────
  const regime = fi.regime && fi.regime !== 'unknown' ? String(fi.regime) : null;
  if (regime) {
    known.push(`Tax regime: ${regime} (confirmed — do NOT ask the user to confirm it again)`);
  } else if (src?.aeat?.connected) {
    // AEAT HAS been read. Saying "connect AEAT" here sends the user to do
    // something already done, and blames them for a gap that is ours.
    unknown.push('Tax regime — still unknown even though AEAT has been read successfully '
      + `(last read ${fmtDate(src.aeat.lastFetchAt) ?? 'recently'}). The censo page did not yield `
      + 'a regime. This is a limitation on Sede\'s side, NOT something the user has failed to do — '
      + 'do not tell them to connect anything. Say the regime has not come back from AEAT yet.');
  } else {
    unknown.push(`Tax regime — NOT READ YET. To settle it: ${RESOLVER.regime}.`);
  }

  const filerKinds: string[] = Array.isArray(fi.filerKinds) ? fi.filerKinds : [];
  const candidateKinds: string[] = Array.isArray(fi.candidateFilerKinds) ? fi.candidateFilerKinds : [];
  if (filerKinds.length) known.push(`Filer kinds (established): ${filerKinds.join(', ')}`);
  else if (candidateKinds.length) {
    known.push(`Filer kinds: none established. Inferred CANDIDATES only, not confirmed: ${candidateKinds.join(', ')}`);
  }

  const modelos: any[] = Array.isArray(fi.applicableModelos) && fi.applicableModelos.length
    ? fi.applicableModelos
    : (Array.isArray(fi.candidateModelos) ? fi.candidateModelos : []);
  if (modelos.length) {
    const label = fi.applicableModelos?.length ? 'Applicable modelos' : 'Candidate modelos (unconfirmed)';
    known.push(`${label}: ${modelos.map((m: any) => m.code ?? m).join(', ')}`);
  }

  if (fi.beckhamVerdict) {
    known.push(`Beckham (Art. 93 LIRPF) assessment: ${fi.beckhamVerdict}`
      + (fi.beckhamConfidence ? ` at ${fi.beckhamConfidence} confidence` : '')
      + '. This is a heuristic, NOT an election — only a Modelo 149 filing or AEAT can confirm.');
  }

  // ── Sources ───────────────────────────────────────────────────────────
  // DERIVED, never listed. A literal array here was already wrong — it omitted
  // extranjería — and it would silently omit every source added after it,
  // leaving the agent unaware that a system exists at all. The union below
  // means registering a portal is the ONLY step needed for the agent to know
  // about it:
  //
  //   PORTAL_REGISTRY   every gov portal Sede models
  //   AEAT              read over mTLS, so it has no portal entry
  //   profile.sources   anything already recorded, including integrations
  //                     like Holded that arrive from the integration catalog
  // Slugs and profile keys disagree by a hyphen (`seg-social` vs `segsocial`),
  // which listed one system twice under two names. Normalise before the union.
  const byKey = new Map<string, string>();
  for (const k of [...Object.keys(PORTAL_REGISTRY), 'aeat', ...Object.keys(src ?? {})]) {
    byKey.set(normaliseSourceKey(k), k);
  }
  const ALL = [...byKey.values()].sort();
  const isConnected = (k: string) => !!src?.[k]?.connected || !!src?.[normaliseSourceKey(k)]?.connected;
  const connected = ALL.filter(isConnected);
  const missing   = ALL.filter((k) => !isConnected(k));
  known.push(connected.length
    ? `Connected sources: ${connected.join(', ')}`
    : 'Connected sources: none. Everything below is from the certificate alone.');

  // Two kinds of gap, and conflating them is what made the agent invent a way
  // to fix one it cannot. A driver that exists but has not run is the user's
  // next step; a driver that does not exist is Sede's problem and theirs to be
  // told about, not to act on.
  const unread   = missing.filter((k) => capabilityFor(k).readable);
  const unusable = missing.filter((k) => !capabilityFor(k).readable);

  if (unread.length) {
    unknown.push(`Not read yet: ${unread.join(', ')}. A driver exists for each, so this is a step `
      + 'that can actually be taken:\n'
      + unread.map((k) => `      - ${k} holds ${capabilityFor(k).holds}. To settle it: ${capabilityFor(k).settles}.`).join('\n')
      + '\n    Anything they hold is unread — say so plainly rather than implying it is absent.');
  }
  if (unusable.length) {
    unknown.push('CANNOT BE READ AT ALL YET — Sede has no driver for these. This is a limitation on '
      + 'Sede\'s side. Do NOT tell the user to connect them, do NOT imply a setting they can change, '
      + 'and do NOT invent a substitute for them to upload or link instead:\n'
      + unusable.map((k) => `      - ${k} holds ${capabilityFor(k).holds}.`
          + (capabilityFor(k).note ? ` ${capabilityFor(k).note}` : '')).join('\n'));
  }

  return [
    'WHAT SEDE ALREADY KNOWS ABOUT THIS USER (read from their profile just now):',
    ...known.map((k) => `  • ${k}`),
    '',
    'GAPS — these are UNREAD, not empty:',
    ...unknown.map((u) => `  • ${u}`),
    '',
    'HOW TO USE THIS:',
    '  • NEVER ask the user for anything listed above as known. You have it.',
    '  • NEVER open a conversation with a question. Answer what was asked.',
    '  • When something above is a GAP and the answer genuinely depends on it, do not',
    '    interrogate the user. Answer for the general case, say in one clause which',
    '    assumption you used, and name the one action that would settle it.',
    '  • A candidate is not a fact. Never state an inferred filer kind or a heuristic',
    '    verdict as though it were confirmed.',
    '  • Unread is not the same as nothing. Never let "not connected" read as "you have none".',
    '  • NEVER invent a way to fill a gap. If a source is listed above as unreadable, the only',
    '    true thing to say is that Sede cannot read it yet. Do not reach for a document, an',
    '    upload, an integration or a provider that is not named in this block, and never ask',
    '    for a record this person\'s stated situation would not produce. Then answer the part',
    '    you CAN answer from published rules and any figure they have already given you, and',
    '    say which number you used.',
    '  • YOUR OWN EARLIER REPLIES IN THIS THREAD ARE NOT EVIDENCE. This block was read',
    '    from the profile just now; the thread may be hours old and sources get connected',
    '    between turns. Where anything you said before disagrees with the block above, the',
    '    block is right and you were wrong. Re-derive the answer every turn — never repeat a',
    '    previous answer because it is there.',
  ].join('\n');
}
