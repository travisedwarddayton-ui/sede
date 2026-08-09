/**
 * Per-login profile refresh orchestrator.
 *
 * Travis 2026-05-18 directive: "this langgraph flow is called for each
 * user that logs in, even if we have an account because visa's change etc."
 *
 * Every cert login fires this refresh in the background. It re-runs every
 * inference + download LangGraph against the current data so the
 * consolidated profile doc reflects today's reality (visa renewals, fiscal
 * address changes, new DEHú notifications, new vehicle, regime change).
 *
 * Fire-and-forget — the cert-login graph doesn't await this so login
 * latency stays low. The UI subscribes to the profile via /api/profile.
 *
 * Order matters: profile cascades. Holded ingest seeds raw transactions →
 * Beckham reads them and writes :BeckhamSignal + fiscal dimension →
 * Calendario reads :BeckhamSignal and writes :CalendarioItem + filerKinds
 * + applicableModelos → Tax Assistant downstream reads everything as
 * grounding context. AEAT / DEHú / TGSS / DGT / Ajuntament download
 * graphs run when their drivers exist (currently fail-closed).
 */

import { personsCol } from '../db/mongo.js';
import { updateProfileSection } from './profile.js';

export async function runFullProfileRefresh(tenantId: string): Promise<void> {
  if (!tenantId) throw new Error('runFullProfileRefresh: tenantId required');

  console.log(`[profile/refresh] start tenant=${tenantId}`);
  const startedAt = Date.now();

  const persons = await personsCol();
  const tenant  = await persons.findOne(
    { tenantId },
    { projection: { _id: 0, certIdentity: 1, connectedIntegrations: 1 } },
  );
  if (!tenant) {
    console.warn(`[profile/refresh] tenant not found: ${tenantId}`);
    return;
  }

  const connectedIntegrations = tenant.connectedIntegrations ?? [];
  const cert = tenant.certIdentity ?? undefined;
  const year = new Date().getFullYear();
  const results: string[] = [];

  // ── 1) Cert-auth download LangGraphs ─────────────────────────────────────
  // Each gov-system driver runs only when its `*_DRIVER_ENABLED=true` env
  // flag is set. Today they're all stubs that fail-closed — the AEAT
  // driver is task #42, the others are queued. The orchestrator calls them
  // unconditionally; the driver itself decides whether to do work.
  //
  // When implemented, each download graph writes:
  //   • raw nodes to db_<tenantId>   (e.g. :AeatFiling, :DehuNotification)
  //   • a summary slice to sources.<system> in the consolidated profile
  //
  // For now we just record that we attempted them so the activity log shows
  // what runs on each login.

  await tryStep('aeat-download',      async () => {
    if (process.env.SEDE_AEAT_DRIVER_ENABLED === 'true') {
      const { runAeatDownload } = await import('../../agents/aeat/download/graph.js');
      const r = await runAeatDownload({ tenantId: tenantId as any });
      results.push(`aeat: certAccepted=${r.certAccepted} attempts=${r.attempts.length} filings=${r.filingsCount}`);
    } else {
      results.push('aeat: skipped (driver disabled)');
    }
  });
  await tryStep('dehu-download',      async () => {
    // The driver WAS built — src/agents/dehu/login/graph.ts wraps the generic
    // config-driven login graph and portals.ts already carries DEHú's Cl@ve
    // click chain, its data endpoints and its notification parser. Nothing
    // ever called it, so the product told the user to "connect DEHú" when it
    // already held everything it needed: their certificate.
    //
    // Runs on every login because that is the only window where the cert
    // exists at all (session-only, see cert-login/session-cert-store.ts).
    if (process.env.SEDE_DEHU_DRIVER_ENABLED === 'false') {
      results.push('dehu: skipped (explicitly disabled)');
      return;
    }
    const { runDehuNotifications } = await import('../dehu/fetch.js');
    const r = await runDehuNotifications(tenantId);
    results.push(`dehu: ${r.summary}`);
  });
  await tryStep('segsocial-download', async () => {
    // Built 2026-08-09. Still behind the flag, and default-off, for the same
    // reason the AEAT driver is: it drives a live government portal with the
    // user's certificate and has not yet been validated against a real TGSS
    // session. Flip it once one run has been watched end to end.
    if (process.env.SEDE_SEGSOCIAL_DRIVER_ENABLED === 'true') {
      const { runSegSocialRead } = await import('../segsocial/fetch.js');
      const r = await runSegSocialRead(tenantId);
      results.push(`segsocial: ${r.summary}`);
    } else {
      results.push('segsocial: skipped (driver disabled)');
    }
  });
  await tryStep('dgt-download',       async () => {
    if (process.env.SEDE_DGT_DRIVER_ENABLED === 'true') {
      results.push('dgt: enabled but driver not yet built');
    } else {
      results.push('dgt: skipped (driver disabled)');
    }
  });
  await tryStep('ajuntament-download', async () => {
    if (process.env.SEDE_AJUNTAMENT_DRIVER_ENABLED === 'true') {
      results.push('ajuntament: enabled but driver not yet built');
    } else {
      results.push('ajuntament: skipped (driver disabled)');
    }
  });

  // ── 2) Inference LangGraphs over the data we already hold ────────────────
  // Beckham eligibility → writes fiscal dimension + sources.holded summary
  await tryStep('beckham-eligibility', async () => {
    const { runBeckhamEligibility } = await import('../../agents/aeat/beckham-eligibility/graph.js');
    const r = await runBeckhamEligibility({
      tenantId: tenantId as any,
      taxYear:  year,
      cert,
      connectedIntegrations,
    });
    results.push(`beckham: ${r.verdict.overall} (${r.verdict.confidence})`);
  });

  // Calendario → writes filerKinds + applicableModelos
  await tryStep('calendario', async () => {
    const { runCalendario } = await import('../../agents/aeat/calendario/graph.js');
    const r = await runCalendario({
      tenantId: tenantId as any,
      year,
      cert,
      connectedIntegrations,
    });
    results.push(`calendario: ${r.items.length} applicable modelos`);
  });

  // ── 3) Stamp lastFullRefreshAt on activity ───────────────────────────────
  await tryStep('activity-stamp', async () => {
    await updateProfileSection(tenantId, 'activity', {
      lastBeckhamRefreshAt:    new Date(),
      lastCalendarioRefreshAt: new Date(),
    } as any);
  });

  const elapsed = Date.now() - startedAt;
  console.log(`[profile/refresh] done tenant=${tenantId} in ${elapsed}ms — ${results.join('; ')}`);
}

async function tryStep(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (err: any) {
    console.warn(`[profile/refresh] step "${name}" failed: ${String(err?.message ?? err).slice(0, 200)}`);
  }
}
