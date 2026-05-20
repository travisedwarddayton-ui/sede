/**
 * Calendar View — endpoints powering the Calendar agent's three-pane UX:
 *   events list             →  GET  /api/agents/calendar/events
 *   email context per event →  GET  /api/agents/calendar/email-context/:eventId
 *   chat with events+emails →  POST /api/agents/calendar/chat
 *
 * The chat endpoint is the killer feature: when the user asks "what should
 * I prep for tomorrow's 3pm with Luis?", the agent's system prompt is
 * pre-built with:
 *   1. Every event in the visible window (normalized: title, time, attendees)
 *   2. For each event with attendees, recent emails from/to those attendees
 *      over the prior 14 days (truncated snippets, not full bodies)
 * with cache_control: ephemeral so multi-turn conversations re-use cached
 * prefix tokens.
 *
 * Per-tenant isolation: every Drive / Gmail call goes through the
 * mcporter-resolved per-tenant access token. No cross-tenant path here.
 */

import type { Express, Request, Response } from 'express';
import Anthropic from '@anthropic-ai/sdk';
import { tenantIdFromSession, type TenantId } from '../core/types/branded.js';
import { callToolForTenant, readTenantMcporterConfig } from '../core/agents/mcp.js';
import { requireAuthApi } from '../core/middleware.js';
// Wired into the full agent loop so Calendar can use the cross-source
// tool surface (Holded / Drive / TurboTax / Email) the agent_configs
// prompt directs it to consult. Without these, the calendar-chat
// endpoint was an island with no tools — and Travis caught that the
// "optimised calendar" pattern never actually optimised because the
// agent couldn't reach the date-bearing signals.
import { getAgentConfig } from '../agents/registry.js';
import { runAgentStream } from '../agents/loop.js';
import { runAgentStreamOpenAI } from '../agents/openai-compatible-loop.js';
import { getToolsForIntegrations } from '../agents/tools.js';
import { discoverTenantMcpTools } from '../agents/mcp-tools.js';
import { getTenant } from '../core/tenant.js';

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const GCAL_SERVER  = 'google_calendar';
const GMAIL_SERVER = 'gmail';
const EMAIL_LOOKBACK_DAYS = 14;
const MAX_EVENTS_INLINED  = 30;
const MAX_EMAILS_PER_ATTENDEE = 4;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function unwrapMcpJson<T = unknown>(raw: any): T | null {
  if (!raw || !Array.isArray(raw.content)) return null;
  for (const part of raw.content) {
    if (part?.type === 'text' && typeof part.text === 'string') {
      try { return JSON.parse(part.text) as T; }
      catch { continue; }
    }
  }
  return null;
}

interface NormalizedEvent {
  id:           string;
  title:        string;
  description:  string | null;
  location:     string | null;
  start:        string;        // ISO 8601
  end:          string;
  isAllDay:     boolean;
  organizerEmail: string | null;
  attendees:    Array<{ email: string; name: string | null; response: string }>;
  meetingUrl:   string | null;
  status:       string;
  htmlLink:     string | null;
}

/**
 * Pull events from gcal MCP and normalize to a single shape. Handles the
 * { dateTime } vs { date } variants from Google's API.
 */
async function fetchEvents(tenantId: TenantId, fromIso: string, toIso: string): Promise<NormalizedEvent[]> {
  const raw = await callToolForTenant(tenantId, GCAL_SERVER, 'list_events', {
    calendarId: 'primary',
    timeMin:    fromIso,
    timeMax:    toIso,
    limit:      MAX_EVENTS_INLINED,
  });
  // MCP error convention: `{ isError: true, content: [{ type: 'text', text: 'Tool error: ...' }] }`.
  // callToolForTenant does NOT throw for tool-reported errors — it
  // returns the wrapped error. If we don't check `isError` here, the
  // route handler treats a scope-mismatch (Google 403 "Request had
  // insufficient authentication scopes") as "0 events" and the user
  // sees an empty grid with no Reconnect banner. Travis 2026-05-12.
  if (raw && (raw as any).isError === true) {
    const text = Array.isArray((raw as any).content)
      ? (raw as any).content.map((p: any) => p?.text).filter(Boolean).join('\n')
      : 'tool reported error';
    throw new Error(text);
  }
  const items = unwrapMcpJson<any[]>(raw) ?? [];
  return items.map((e) => normalizeEvent(e)).filter((x): x is NormalizedEvent => x !== null);
}

function normalizeEvent(raw: any): NormalizedEvent | null {
  if (!raw || !raw.id) return null;
  const startsAt = raw.start?.dateTime ?? raw.start?.date ?? null;
  const endsAt   = raw.end?.dateTime   ?? raw.end?.date   ?? null;
  if (!startsAt || !endsAt) return null;
  const isAllDay = !raw.start?.dateTime && !!raw.start?.date;
  return {
    id:             String(raw.id),
    title:          String(raw.summary ?? '(no title)'),
    description:    raw.description ?? null,
    location:       raw.location ?? null,
    start:          isAllDay ? `${startsAt}T00:00:00` : startsAt,
    end:            isAllDay ? `${endsAt}T23:59:59`   : endsAt,
    isAllDay,
    organizerEmail: raw.organizer?.email ?? null,
    attendees:      Array.isArray(raw.attendees)
      ? raw.attendees.map((a: any) => ({
          email:    String(a.email ?? ''),
          name:     a.displayName ?? null,
          response: String(a.responseStatus ?? 'needsAction'),
        })).filter((a: any) => a.email)
      : [],
    meetingUrl:     raw.hangoutLink ?? raw.conferenceData?.entryPoints?.find((p: any) => p.entryPointType === 'video')?.uri ?? null,
    status:         raw.status ?? 'confirmed',
    htmlLink:       raw.htmlLink ?? null,
  };
}

/**
 * For a list of events, search Gmail for recent threads with each event's
 * attendees. Returns a map: eventId → array of {from, subject, date, snippet}.
 *
 * Strategy: per-event single Gmail search using
 *   from:(a@x.com OR b@y.com) newer_than:14d  ← pulls emails from the attendees
 * Returns only the metadata fields the LLM cares about.
 *
 * Skipped if Gmail isn't connected (we let the chat continue without it).
 */
async function gatherEmailContext(
  tenantId: TenantId,
  events:   NormalizedEvent[],
): Promise<Record<string, Array<{ from: string; subject: string; date: string; snippet: string }>>> {
  // Skip if Gmail isn't registered for this tenant — keeps the calendar
  // useful even when only gcal is connected.
  const cfg = await readTenantMcporterConfig(tenantId).catch(() => ({ mcpServers: {} as Record<string, unknown> }));
  if (!cfg.mcpServers?.[GMAIL_SERVER]) return {};

  const out: Record<string, Array<{ from: string; subject: string; date: string; snippet: string }>> = {};
  await Promise.all(events.map(async (ev) => {
    if (ev.attendees.length === 0) return;
    // Strip the user's own email out of the search — we want the OTHER
    // side of the conversation. Cheap heuristic: organiser if present.
    const others = ev.attendees
      .filter((a) => a.email && a.email !== ev.organizerEmail)
      .map((a) => a.email)
      .slice(0, 6);     // Gmail OR-search has practical length limits
    if (others.length === 0) return;
    const fromClause = others.length === 1
      ? `from:${others[0]}`
      : `from:(${others.join(' OR ')})`;
    const query = `${fromClause} newer_than:${EMAIL_LOOKBACK_DAYS}d`;
    try {
      const raw = await callToolForTenant(tenantId, GMAIL_SERVER, 'search_messages', {
        query,
        limit: MAX_EMAILS_PER_ATTENDEE,
      });
      const items = unwrapMcpJson<any[]>(raw) ?? [];
      out[ev.id] = items.map((m) => ({
        from:    String(m.from ?? ''),
        subject: String(m.subject ?? ''),
        date:    String(m.date ?? ''),
        snippet: String(m.snippet ?? '').slice(0, 280),
      }));
    } catch { /* silent — agent still works without email context */ }
  }));
  return out;
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export function attachCalendarViewRoutes(app: Express): void {
  // ── events for a window ──────────────────────────────────────────────────
  app.get('/api/agents/calendar/events', requireAuthApi, async (req, res) => {
    let tenantId: TenantId;
    try { tenantId = tenantIdFromSession(req) as TenantId; }
    catch { return res.status(401).json({ error: 'Unauthorized' }); }

    const fromIso = String(req.query.from ?? defaultWeekStart());
    const toIso   = String(req.query.to   ?? defaultWeekEnd(fromIso));

    try {
      const events = await fetchEvents(tenantId, fromIso, toIso);
      return res.json({ events, from: fromIso, to: toIso });
    } catch (err: any) {
      // Detailed error log to make scope-mismatch easy to diagnose next
      // time. Travis 2026-05-12: the previous regex missed Google's
      // actual phrasing ("Request had insufficient authentication
      // scopes") because it only checked "insufficient_scope" / single-
      // word variants. Logging the raw shape so we can broaden the
      // matcher if Google ever reshapes the message again.
      const msg     = String(err?.message ?? '');
      const errBody = JSON.stringify(err?.data ?? err?.response?.data ?? err?.cause ?? null);
      const httpStatus = err?.status ?? err?.code;
      console.warn(`[api/agents/calendar/events] tool error — status=${httpStatus} msg="${msg.slice(0, 200)}" body=${errBody.slice(0, 200)}`);

      // Calendar MCP not registered (mcporter doesn't have an entry).
      if (err?.code === 'ENOENT' || /not configured|not connected|mcp.*not.*found|unknown server/i.test(msg)) {
        return res.status(409).json({
          error:   'calendar_not_registered',
          message: 'Google Calendar isn\'t registered for this tenant.',
          reconnectPath: '/api/integrations/google_calendar/auth',
        });
      }
      // Auth / scope failure from Google. Match every variant Google
      // emits across the API: 401 Invalid Credentials (token bad) AND
      // 403 PERMISSION_DENIED / insufficientPermissions /
      // ACCESS_TOKEN_SCOPE_INSUFFICIENT / "Request had insufficient
      // authentication scopes" (token good but missing Calendar scope).
      // Catching both lands the same Reconnect UX — the OAuth scope-
      // upgrade flow re-grants whatever is missing.
      const isAuthShaped =
        httpStatus === 401 || httpStatus === 403 ||
        /\b401\b|\b403\b/.test(msg) ||
        /invalid[_\s-]?credentials/i.test(msg) ||
        /insufficient[_\s-]?(authentication\s+)?scopes?/i.test(msg) ||
        /insufficient\s*permissions?/i.test(msg) ||
        /access[_\s-]?token[_\s-]?scope[_\s-]?insufficient/i.test(msg + errBody) ||
        /permission[_\s-]?denied/i.test(msg) ||
        /unauthor(?:ised|ized)/i.test(msg);
      if (isAuthShaped) {
        return res.status(403).json({
          error:   'calendar_not_authorized',
          message: 'Google rejected the Calendar API call — your account is missing the Calendar permission. Click Reconnect to grant it.',
          reconnectPath: '/api/integrations/google_calendar/auth',
        });
      }
      // Google Calendar API not enabled in the GCP project. Distinct
      // from a scope problem — this is a project-config issue the
      // operator has to fix in the Google Cloud Console. Capture the
      // project number out of Google's message so the UI can show a
      // direct link.
      const apiDisabledMatch = msg.match(/Calendar API has not been used in project (\d+)|API\s+calendar-json\.googleapis\.com.*disabled/i);
      if (apiDisabledMatch || /has not been used in project|apiNotEnabled/i.test(msg)) {
        const project = apiDisabledMatch?.[1];
        const consoleUrl = project
          ? `https://console.developers.google.com/apis/api/calendar-json.googleapis.com/overview?project=${project}`
          : 'https://console.developers.google.com/apis/api/calendar-json.googleapis.com';
        return res.status(503).json({
          error:   'calendar_api_disabled',
          message: 'The Google Calendar API is not enabled in your Google Cloud project. Enable it once in the GCP Console, then refresh.',
          consoleUrl,
          project: project ?? null,
        });
      }
      return res.status(500).json({ error: err?.message ?? 'Failed to fetch events' });
    }
  });

  // ── email context for a single event ─────────────────────────────────────
  app.get('/api/agents/calendar/email-context/:eventId', requireAuthApi, async (req, res) => {
    let tenantId: TenantId;
    try { tenantId = tenantIdFromSession(req) as TenantId; }
    catch { return res.status(401).json({ error: 'Unauthorized' }); }
    try {
      const eventRaw = await callToolForTenant(tenantId, GCAL_SERVER, 'get_event', {
        calendarId: 'primary',
        eventId:    req.params.eventId,
      });
      const ev = normalizeEvent(unwrapMcpJson<any>(eventRaw));
      if (!ev) return res.status(404).json({ error: 'Event not found' });
      const ctx = await gatherEmailContext(tenantId, [ev]);
      return res.json({ event: ev, emails: ctx[ev.id] ?? [] });
    } catch (err: any) {
      return res.status(500).json({ error: err?.message ?? 'Failed to fetch context' });
    }
  });

  // ── chat with events + email context inlined ────────────────────────────
  app.post('/api/agents/calendar/chat', requireAuthApi, async (req, res) => {
    let tenantId: TenantId;
    try { tenantId = tenantIdFromSession(req) as TenantId; }
    catch { return res.status(401).json({ error: 'Unauthorized' }); }
    const { message, history = [], from, to } = (req.body ?? {}) as {
      message: string;
      history?: Array<{ role: 'user' | 'assistant'; content: string }>;
      from?:   string;
      to?:     string;
    };
    if (!message?.trim()) return res.status(400).json({ error: 'message required' });

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    const send = (event: object) => res.write(`data: ${JSON.stringify(event)}\n\n`);

    try {
      const fromIso = from ?? defaultWeekStart();
      const toIso   = to   ?? defaultWeekEnd(fromIso);
      // Both fan-outs in parallel — events are needed first but we can
      // overlap the email context fetch with the rendering pipeline above.
      const events = await fetchEvents(tenantId, fromIso, toIso);
      const emailCtx = await gatherEmailContext(tenantId, events);

      const eventsBlock = events.length === 0
        // Explicit zero-events framing. Travis 2026-05-12: the previous
        // bare "No events in the visible window" string was the trigger
        // for the agent's auth-error hallucination ("your Google Calendar
        // credentials are invalid/expired"). Make it impossible to
        // misread: the API call succeeded, the user simply has nothing
        // scheduled, and the right move is to fill the time.
        ? `ZERO EVENTS in this window. The list_calendar_events tool call SUCCEEDED — your Google Calendar credentials are working — the user genuinely has nothing scheduled. Do NOT under any circumstances claim auth problems, expired tokens, or credential issues. The user's week is empty; your job is to fill it with the date-bearing items you find in email + Holded + Drive.`
        : events.map((e) => formatEventForPrompt(e, emailCtx[e.id] ?? [])).join('\n\n');

      const systemEventsBlock = `The user is looking at their calendar from ${fromIso} to ${toIso}. Here are the events in that window, with the latest email correspondence from each event\'s attendees (last ${EMAIL_LOOKBACK_DAYS} days). Always cite events by title + date when answering. If the user asks about prep, lean on the email snippets to suggest concrete next steps.\n\n${eventsBlock}`;

      // Route through the proper agent loop:
      //   - agentConfig.systemPrompt → the cross-source Calendar prompt
      //     (Email + Holded + Drive + TurboTax + Calendar signals).
      //   - systemEventsBlock → live grounding for the week the user is
      //     looking at (events + recent email correspondence), appended
      //     so the agent answers in the right window.
      //   - full tool surface so the agent can actually CALL Holded /
      //     Drive / etc. tools when the prompt directs it to.
      const agentConfig = await getAgentConfig(tenantId, 'calendar');
      if (!agentConfig) {
        send({ type: 'error', message: 'Calendar agent not provisioned — connect Google Calendar to continue.' });
        res.end();
        return;
      }

      const tenant = await getTenant(tenantId);
      const [handCoded, mcp] = await Promise.all([
        Promise.resolve(getToolsForIntegrations(tenant?.connectedIntegrations ?? [])),
        discoverTenantMcpTools(tenantId).catch(() => []),
      ]);
      const tools = [...handCoded, ...mcp];
      console.log(`[api/agents/calendar/chat] tenant=${tenantId} — ${handCoded.length}+${mcp.length} tool(s); events=${events.length}; window=${fromIso}→${toIso}`);

      // Augment the saved cross-source prompt with the live week context.
      // The prompt comes first (stable across requests, primary instruction
      // set); the events block comes second (changes per week navigation).
      const augmentedConfig = {
        ...agentConfig,
        systemPrompt: `${agentConfig.systemPrompt}\n\n## Current calendar window\n${systemEventsBlock}`,
      };

      const m = (augmentedConfig.model ?? '').toLowerCase();
      const runLoop = (m.startsWith('claude-') || m === '' || m === 'anthropic') ? runAgentStream : runAgentStreamOpenAI;
      await runLoop(augmentedConfig, tools, message, history, tenantId, undefined, send);
    } catch (err: any) {
      send({ type: 'error', message: err?.message ?? 'Chat failed' });
    }
    res.end();
  });
}

function formatEventForPrompt(e: NormalizedEvent, emails: Array<{ from: string; subject: string; date: string; snippet: string }>): string {
  const time = e.isAllDay
    ? `${e.start.slice(0, 10)} (all day)`
    : `${e.start.slice(0, 16).replace('T', ' ')} → ${e.end.slice(11, 16)}`;
  const attendees = e.attendees.length === 0 ? 'no attendees'
    : e.attendees.map(a => `${a.name ?? a.email}${a.response === 'declined' ? ' [declined]' : a.response === 'tentative' ? ' [tentative]' : ''}`).join(', ');
  const lines = [
    `[${e.title}] ${time}`,
    `  Attendees: ${attendees}`,
  ];
  if (e.location) lines.push(`  Location: ${e.location}`);
  if (e.meetingUrl) lines.push(`  Meeting URL present`);
  if (e.description) lines.push(`  Notes: ${e.description.slice(0, 200)}`);
  if (emails.length > 0) {
    lines.push('  Recent emails from attendees:');
    for (const m of emails) {
      lines.push(`    - ${m.date.slice(0, 16)}  "${m.subject}" — ${m.snippet}`);
    }
  }
  return lines.join('\n');
}

function defaultWeekStart(): string {
  const now = new Date();
  // Monday-as-week-start (locale-agnostic for product simplicity)
  const day = now.getDay() === 0 ? 6 : now.getDay() - 1;
  const monday = new Date(now);
  monday.setDate(now.getDate() - day);
  monday.setHours(0, 0, 0, 0);
  return monday.toISOString();
}
function defaultWeekEnd(fromIso: string): string {
  const from = new Date(fromIso);
  const to = new Date(from.getTime() + 7 * 24 * 60 * 60_000);
  return to.toISOString();
}
