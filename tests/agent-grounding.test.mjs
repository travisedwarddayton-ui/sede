/**
 * Agent grounding block.
 *
 * The point of these tests is N>1. The block must work for people whose
 * situations have nothing in common — a Spanish national employee, a NIE-holding
 * autónomo with EU clients, a Beckham filer, someone who registered last week
 * with nothing connected — so the assertions deliberately run several distinct
 * personas rather than the one profile that happened to be on the box.
 *
 * The invariants that matter are the negative ones: a candidate must never be
 * stated as a fact, and "unread" must never be phrased as "none".
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { buildGroundingBlock } from '../src/core/agents/grounding.ts';

const PERSONAS = {
  // Spanish national, employed, one rental. Regime known from AEAT.
  employee: {
    identity: { fullName: 'MARÍA LÓPEZ GARCÍA', nif: '12345678Z',
                certIdentity: { issuerCN: 'AC FNMT Usuarios', notAfter: '2027-05-01T00:00:00Z' } },
    fiscal:   { regime: 'IRPF general', filerKinds: ['employee', 'has-rentals'],
                applicableModelos: [{ code: '100' }, { code: '115' }] },
    sources:  { aeat: { connected: true }, dehu: { connected: true } },
  },
  // Foreign national trading as autónomo with EU clients, only Holded wired.
  autonomoEu: {
    identity: { fullName: 'JAN KOWALSKI', nif: 'Y1234567X',
                certIdentity: { issuerCN: 'AC FNMT Usuarios', notAfter: '2026-11-30T00:00:00Z' } },
    fiscal:   { regime: 'autonomo IRPF general', filerKinds: ['autonomo', 'has-eu-intracom'],
                applicableModelos: [{ code: '303' }, { code: '130' }, { code: '349' }] },
    sources:  { holded: { connected: true } },
  },
  // Beckham heuristic fired but no Modelo 149 on file. The dangerous case.
  beckhamMaybe: {
    identity: { fullName: 'ELENA ROSSI', nif: 'X9876543B' },
    fiscal:   { regime: 'unknown', filerKinds: [], candidateFilerKinds: ['beckham', 'employee'],
                beckhamVerdict: 'LIKELY-ELIGIBLE', beckhamConfidence: 'medium',
                candidateModelos: [{ code: '151' }] },
    sources:  {},
  },
  // Registered last week. Nothing known but the certificate.
  brandNew: {
    identity: { fullName: 'AHMED BENALI', nif: 'Z1111111J' },
    fiscal:   { regime: 'unknown' },
    sources:  {},
  },
};

const block = (p) => buildGroundingBlock(p);

describe('grounding — generalises across situations', () => {
  test('a null profile yields nothing rather than an empty scaffold', () => {
    assert.equal(buildGroundingBlock(null), '');
  });

  test('every persona produces a block naming that person', () => {
    for (const [name, p] of Object.entries(PERSONAS)) {
      const b = block(p);
      assert.ok(b.includes(p.identity.fullName), `${name} not named`);
      assert.ok(b.includes(p.identity.nif), `${name} tax id missing`);
    }
  });

  test('a NIE is flagged as a foreign national; a DNI is not', () => {
    assert.match(block(PERSONAS.autonomoEu), /Y1234567X \(a NIE/);
    assert.match(block(PERSONAS.beckhamMaybe), /X9876543B \(a NIE/);
    assert.match(block(PERSONAS.brandNew), /Z1111111J \(a NIE/);
    // A Spanish DNI must NOT be described as a NIE.
    const b = block(PERSONAS.employee);
    assert.ok(b.includes('12345678Z'));
    assert.ok(!/12345678Z \(a NIE/.test(b), 'a DNI was mislabelled as a NIE');
  });

  test('a confirmed regime is stated AND marked do-not-ask', () => {
    const b = block(PERSONAS.employee);
    assert.match(b, /Tax regime: IRPF general/);
    assert.match(b, /do NOT ask the user to confirm it again/);
  });

  test('an unread regime is a gap with the action that settles it, not a question', () => {
    const b = block(PERSONAS.brandNew);
    assert.match(b, /Tax regime — NOT READ YET/);
    assert.match(b, /connect AEAT/);
    assert.ok(!/\?/.test(b.split('HOW TO USE THIS:')[0]), 'the facts section must not pose questions');
  });

  test('candidate filer kinds are never presented as established ones', () => {
    const b = block(PERSONAS.beckhamMaybe);
    assert.match(b, /CANDIDATES only, not confirmed/);
    assert.match(b, /beckham, employee/);
    assert.ok(!/Filer kinds \(established\)/.test(b));
  });

  test('established filer kinds ARE presented as established', () => {
    assert.match(block(PERSONAS.autonomoEu), /Filer kinds \(established\): autonomo, has-eu-intracom/);
  });

  test('a Beckham heuristic is never allowed to read as an election', () => {
    const b = block(PERSONAS.beckhamMaybe);
    assert.match(b, /LIKELY-ELIGIBLE/);
    assert.match(b, /heuristic, NOT an election/);
    assert.match(b, /Modelo 149/);
  });

  test('candidate modelos are labelled unconfirmed; applicable ones are not', () => {
    assert.match(block(PERSONAS.beckhamMaybe), /Candidate modelos \(unconfirmed\): 151/);
    assert.match(block(PERSONAS.autonomoEu), /Applicable modelos: 303, 130, 349/);
  });

  test('unconnected sources read as unread, never as absent', () => {
    const b = block(PERSONAS.brandNew);
    assert.match(b, /Connected sources: none/);
    assert.match(b, /unread — say so plainly rather than implying it is absent/);
  });

  test('connected sources are listed, and only the real gaps are flagged', () => {
    const b = block(PERSONAS.employee);
    assert.match(b, /Connected sources: aeat, dehu/);
    // The not-connected list is DERIVED from the portal registry, so asserting
    // its exact membership would pin the test to today's registry and fail the
    // moment a portal is added — which is precisely the behaviour we want.
    // Assert the invariant instead: unconnected portals are named, connected
    // ones are not repeated as gaps.
    const gaps = (b.match(/Not connected: ([^.]+)\./) || [])[1] || '';
    assert.ok(gaps.includes('dgt'), 'an unconnected portal must be named');
    assert.ok(gaps.includes('ajuntament'), 'an unconnected portal must be named');
    assert.ok(!gaps.includes('dehu'), 'a connected source must not be listed as a gap');
    assert.ok(!/\baeat\b/.test(gaps), 'a connected source must not be listed as a gap');
  });

  test('every persona is told not to ask for what is already known', () => {
    for (const [name, p] of Object.entries(PERSONAS)) {
      const b = block(p);
      assert.match(b, /NEVER ask the user for anything listed above as known/, name);
      assert.match(b, /NEVER open a conversation with a question/, name);
    }
  });

  test('no persona hardcodes a default regime for the agent to assume', () => {
    for (const [name, p] of Object.entries(PERSONAS)) {
      const b = block(p);
      if (!p.fiscal.regime || p.fiscal.regime === 'unknown') {
        assert.ok(!/assume (standard )?autónomo/i.test(b), `${name} was handed a default regime`);
      }
    }
  });

  test('a profile missing whole sections does not throw', () => {
    assert.doesNotThrow(() => buildGroundingBlock({}));
    assert.doesNotThrow(() => buildGroundingBlock({ identity: {}, fiscal: {}, sources: {} }));
  });
});

describe('grounding — never blames the user for our gap', () => {
  const noRegimeButRead = {
    identity: { fullName: 'TEST PERSON', nif: 'Z1111111J' },
    fiscal:   { regime: 'unknown' },
    sources:  { aeat: { connected: true, lastFetchAt: '2026-08-09T15:34:00Z' } },
  };

  test('with AEAT read, it does NOT tell the user to connect AEAT', () => {
    const b = buildGroundingBlock(noRegimeButRead);
    assert.ok(!/connect AEAT/i.test(b), 'told the user to connect an already-connected source');
    assert.match(b, /even though AEAT has been read successfully/);
    assert.match(b, /limitation on Sede's side/);
  });

  test('with AEAT unread, it DOES name connecting AEAT as the fix', () => {
    const b = buildGroundingBlock({ ...noRegimeButRead, sources: {} });
    assert.match(b, /connect AEAT/i);
  });
});

describe('grounding — history is not evidence', () => {
  test('every block tells the agent its own past replies are not a source', () => {
    for (const [name, p] of Object.entries(PERSONAS)) {
      const b = buildGroundingBlock(p);
      assert.match(b, /EARLIER REPLIES IN THIS THREAD ARE NOT EVIDENCE/, name);
      assert.match(b, /block is right and you were wrong/, name);
    }
  });
});

describe('grounding — source list is derived, not listed', () => {
  const bare = { identity: { nif: 'X1234567L' }, fiscal: {}, sources: {} };

  test('every modelled gov portal is named, including extranjeria', () => {
    const b = buildGroundingBlock(bare);
    for (const p of ['aeat', 'dehu', 'seg-social', 'dgt', 'ajuntament', 'extranjeria']) {
      assert.ok(b.includes(p), `${p} missing — the agent does not know it exists`);
    }
  });

  test('a source present only in the profile is picked up without a code change', () => {
    // Holded arrives from the integration catalog, not the portal registry.
    const b = buildGroundingBlock({ ...bare, sources: { holded: { connected: true } } });
    assert.match(b, /Connected sources: holded/);
  });

  test('an unknown future source appears automatically once it writes a profile entry', () => {
    const b = buildGroundingBlock({ ...bare, sources: { catastro: { connected: false } } });
    assert.ok(b.includes('catastro'), 'a new source must not require editing grounding.ts');
  });
});
