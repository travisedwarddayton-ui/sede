import type { Tool } from '../core/types.js';
import { emailsCol, getTenantDb } from '../core/db/mongo.js';
import { graphQuery } from '../core/db/graph.js';
import { generateQueryEmbedding } from '../core/embeddings.js';
import { liveInbox } from './live-email.js';
import { invokeCreateEvent, GCAL_MCP_SERVER_NAME } from './google-calendar/graph.js';
import { callToolForTenant } from '../core/agents/mcp.js';
import type { TenantId } from '../core/types/branded.js';
import { runBeckhamEstimator } from './aeat/beckham-151/graph.js';
import { runHoldedBridge }     from './aeat/holded-bridge/graph.js';

// ---------------------------------------------------------------------------
// Tool definitions per integration
// ---------------------------------------------------------------------------

const EMAIL_TOOLS: Tool[] = [
  {
    name: 'live_inbox',
    description:
      'Fetch emails LIVE from every connected inbox (Gmail + Outlook) via the provider APIs, aggregated and sorted newest first. ' +
      'Use this for freshness (today, this hour), unread triage, literal-term queries, or when the user just connected an inbox and the historical sync has not finished. ' +
      'Supports provider-native search syntax (e.g. `from:bob@acme.com subject:invoice`, `has:attachment`). ' +
      'Does NOT do semantic search — for conceptual queries use search_emails once the inbox is indexed.',
    input_schema: {
      type: 'object',
      properties: {
        query:       { type: 'string',  description: 'Optional search string. Gmail search syntax works; Outlook treats it as free-text full-text search.' },
        limit:       { type: 'number',  description: 'Max messages to return overall (default 50, max 200). Bump for broad scans across the inbox.' },
        unread_only: { type: 'boolean', description: 'Only return unread emails' },
        since_days:  { type: 'number',  description: 'Restrict to the last N days. e.g. 1 for today, 7 for a week, 30 for a month.' },
      },
      required: [],
    },
  },
  {
    name: 'get_recent_emails',
    description: 'Fetch the most recent emails from the INDEXED store (only available once sync has imported them). Prefer live_inbox for fresh/just-connected inboxes.',
    input_schema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Number of emails to return (default 50, max 200)' },
        unread_only: { type: 'boolean', description: 'Only return unread emails' },
      },
      required: [],
    },
  },
  {
    name: 'search_emails',
    description: 'Semantic search across all indexed emails. Use natural language — finds emails by meaning, not just keywords.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Natural language search query e.g. "invoices from suppliers", "urgent customer complaints", "events with dates in May"' },
        limit: { type: 'number', description: 'Number of results to return (default 25, max 100)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'get_email_stats',
    description: 'Summary statistics about the inbox — total count, unread count, top senders, label breakdown.',
    input_schema: {
      type: 'object',
      properties: {},
      required: [],
    },
  },
  {
    name: 'get_emails_from',
    description: 'Get all emails from a specific sender address or domain.',
    input_schema: {
      type: 'object',
      properties: {
        address: { type: 'string', description: 'Email address or domain e.g. "john@acme.com" or "acme.com"' },
        limit: { type: 'number', description: 'Number of emails to return (default 20)' },
      },
      required: ['address'],
    },
  },
  {
    name: 'get_email_body',
    description: 'Read the full body of a specific email by messageId. Use this when you need the complete content to understand context, draft a reply, or assess urgency.',
    input_schema: {
      type: 'object',
      properties: {
        message_id: { type: 'string', description: 'The messageId of the email to read' },
      },
      required: ['message_id'],
    },
  },
];

const POS_TOOLS: Tool[] = [
  {
    name: 'get_sales_summary',
    description: 'Get sales summary for a date or date range — revenue, order count, tips, discounts per location.',
    input_schema: {
      type: 'object',
      properties: {
        business_date: { type: 'string', description: 'YYYYMMDD or YYYY-MM-DD. Omit for today.' },
        location_id: { type: 'string', description: 'Filter to a specific location. Omit for all.' },
      },
      required: [],
    },
  },
  {
    name: 'get_top_items',
    description: 'Get best-selling menu items by quantity or revenue.',
    input_schema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Number of items to return (default 10)' },
        business_date: { type: 'string', description: 'Filter by date YYYYMMDD. Omit for all-time.' },
      },
      required: [],
    },
  },
  {
    name: 'search_orders',
    description: 'Semantic search across orders. Examples: "large group dine-in orders", "high-tip weekend orders".',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Natural language description of orders to find' },
        limit: { type: 'number', description: 'Number of results (default 10)' },
      },
      required: ['query'],
    },
  },
];

const FINANCE_TOOLS: Tool[] = [
  {
    name: 'get_recent_transactions',
    description: 'Get recent financial transactions from the chart of accounts.',
    input_schema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Number of transactions (default 20)' },
        type: { type: 'string', description: 'Filter by type: invoice, payment, journal_entry, expense, etc.' },
        account_name: { type: 'string', description: 'Filter by account name' },
      },
      required: [],
    },
  },
  {
    name: 'get_account_balances',
    description: 'Get current balances for all accounts in the chart of accounts.',
    input_schema: {
      type: 'object',
      properties: {
        type: { type: 'string', description: 'Filter by account type: asset, liability, equity, revenue, expense' },
      },
      required: [],
    },
  },
];

// ---------------------------------------------------------------------------
// Calendar tools — Google Calendar (Outlook calendar would slot in here too
// when an outlook-calendar agent ships). These are dashboard-agent tools
// that proxy through the existing MCP google-calendar server (see
// src/agents/google-calendar/graph.ts). Additive by default — destructive
// mutations (delete) are deliberately NOT exposed; the system prompt must
// require confirmation before any reschedule (`update_calendar_event`).
// ---------------------------------------------------------------------------

const CALENDAR_TOOLS: Tool[] = [
  {
    name: 'list_calendar_events',
    description:
      'List calendar events within a time window. Use this to see what is on the schedule before reasoning about ' +
      'optimisation, conflicts, or prep needs. Returns events sorted by start time.',
    input_schema: {
      type: 'object',
      properties: {
        time_min: { type: 'string', description: 'ISO 8601 lower bound (inclusive). Omit for now.' },
        time_max: { type: 'string', description: 'ISO 8601 upper bound (exclusive). Omit for +7 days from now.' },
        max_results: { type: 'number', description: 'Cap on number of events returned (default 50)' },
        query: { type: 'string', description: 'Optional text filter — passed to Google Calendar q= parameter (free-text search across summary, description, location, attendees).' },
      },
      required: [],
    },
  },
  {
    name: 'create_calendar_event',
    description:
      'Create a new event on the primary calendar. The event MUST include a description explaining why it exists — ' +
      'the description is what the user sees on click. Use this when the user has explicitly asked OR when you have ' +
      'surfaced a recommendation from email/inbox/finance context. State the exact event (title, start, end) BEFORE ' +
      'calling. One event per call.',
    input_schema: {
      type: 'object',
      properties: {
        summary:     { type: 'string', description: 'Event title (shows on the calendar).' },
        description: { type: 'string', description: 'REQUIRED. What the user sees on click. Format: "<why this slot exists>\\n\\nSource: <signal origin — email subject + date, Holded invoice ref, etc.>". No event without a description.' },
        location:    { type: 'string', description: 'Optional physical location or meeting URL.' },
        start:       { type: 'string', description: 'ISO 8601 start time (with timezone offset).' },
        end:         { type: 'string', description: 'ISO 8601 end time (with timezone offset).' },
        time_zone:   { type: 'string', description: 'IANA timezone (e.g. America/New_York). Defaults to the calendar default.' },
        attendees:   { type: 'array', description: 'Optional array of attendee email addresses (strings).' },
      },
      required: ['summary', 'description', 'start', 'end'],
    },
  },
  {
    name: 'update_calendar_event',
    description:
      'Move or edit an existing event. Use this for rescheduling, retitling, or changing attendees. ' +
      'Confirm the change with the user FIRST — moving a meeting affects other people on the invite. ' +
      'Only the fields supplied are updated; omit a field to leave it unchanged.',
    input_schema: {
      type: 'object',
      properties: {
        event_id:    { type: 'string', description: 'Google Calendar event id (from list_calendar_events).' },
        summary:     { type: 'string', description: 'New title (optional).' },
        description: { type: 'string', description: 'New description (optional).' },
        location:    { type: 'string', description: 'New location (optional).' },
        start:       { type: 'string', description: 'New ISO 8601 start (optional).' },
        end:         { type: 'string', description: 'New ISO 8601 end (optional).' },
      },
      required: ['event_id'],
    },
  },
  {
    name: 'plan_week',
    description:
      'BUILD THE DAG. Run the week-engineering planner over the user\'s open commitments, action items, ' +
      'invoices with due dates, recurring patterns, and existing calendar events. Produces a structured ' +
      'WeekPlan (objectives → blocks → dependencies + per-block rationale) that has been programmatically ' +
      'validated (no cycles, no overlap with real meetings, working-hours, deadline-respect, same-day blocks, ' +
      'per-kind duration bands, ≥ 20-char rationale per block). The plan is also persisted to Mongo so ' +
      'get_week_plan can retrieve it later.\n\n' +
      'Two response modes:\n' +
      '  • Default (CALENDAR_LANGGRAPH unset): returns {planId, objectives, blocks, …}. Call reconcile_week(planId) next to apply.\n' +
      '  • CALENDAR_LANGGRAPH=true: returns one of {outcome:"refused", reason}, {outcome:"pending_approval", threadId, planId, blockCount} (then call approve_week_plan), or {outcome:"applied", planId, finalStatus, apply, verify}.',
    input_schema: {
      type: 'object',
      properties: {
        week_start: { type: 'string', description: 'ISO 8601 — Monday 00:00 of the target week in the user\'s timezone.' },
        week_end:   { type: 'string', description: 'ISO 8601 — Monday 00:00 of the FOLLOWING week (exclusive end).' },
      },
      required: ['week_start', 'week_end'],
    },
  },
  {
    name: 'get_week_plan',
    description:
      'Fetch the latest persisted WeekPlan for a given week start. Use this when the user asks "show me the ' +
      'plan" or "what was your reasoning?" without re-running the planner. Returns the same shape as plan_week.',
    input_schema: {
      type: 'object',
      properties: {
        week_start: { type: 'string', description: 'ISO 8601 — Monday 00:00 of the target week.' },
      },
      required: ['week_start'],
    },
  },
  {
    name: 'approve_week_plan',
    description:
      'Resume a CalendarPlanGraph thread paused at the approval gate. ONLY relevant when plan_week was called ' +
      'with CALENDAR_LANGGRAPH=true and returned outcome="pending_approval" with a threadId. Pass approved=true ' +
      'to apply the plan (graph runs apply_blocks → verify_post → audit_complete) or approved=false to record ' +
      'the rejection in plan_audit without writing anything to Google Calendar. The proposed plan stays in ' +
      'week_plans with status=proposed regardless, so the user can revisit it.',
    input_schema: {
      type: 'object',
      properties: {
        thread_id: { type: 'string', description: 'threadId returned by plan_week with outcome="pending_approval".' },
        approved:  { type: 'boolean', description: 'true to apply the plan, false to reject.' },
        reason:    { type: 'string',  description: 'Optional human-readable reason; flows into the plan_audit row.' },
      },
      required: ['thread_id', 'approved'],
    },
  },
  {
    name: 'reconcile_week',
    description:
      'RECONCILE the calendar to the target state in a WeekPlan. Given a planId, reads the live calendar, ' +
      'computes diff vs plan.blocks (the target state), then: DELETES every existing agent-authored event ' +
      'not in the target, CREATES every target block not on the calendar, KEEPS already-matched ones. ' +
      'User-owned events (real meetings, invites) are NEVER touched — the marker-guarded delete_event tool ' +
      're-verifies the agent-author marker server-side as defense in depth. After this returns, the calendar ' +
      'EQUALS plan.blocks ∪ user-owned events. Idempotent: re-running over the same plan is a no-op. Returns ' +
      'per-event outcomes with counts: created / deleted / kept / preserved / failed. THESE counts are the ' +
      'user-visible outcome — report them, not internal structure.',
    input_schema: {
      type: 'object',
      properties: {
        plan_id: { type: 'string', description: 'planId returned by a previous plan_week call.' },
      },
      required: ['plan_id'],
    },
  },
  {
    name: 'purge_self_authored_events',
    description:
      'DESTRUCTIVE — bounded scope. Delete every event in [time_min, time_max] whose ' +
      'description contains "Source: Calendar agent optimisation" (i.e., events YOU previously ' +
      'created). Real meetings, Google invites, and any user-created events are NEVER touched — ' +
      'the server-side filter only matches the self-author marker, and the agent cannot widen it. ' +
      'Call this FIRST when the user says "rebuild" / "start over" / "reset" / "replan" / ' +
      '"redo my week" — these verbs mean "I want a fresh DAG, make the calendar reflect it". ' +
      'After purge, plan the new week and create_calendar_event for each block. DO NOT call this ' +
      'for "optimise" / "refine" / "improve" — those are incremental edits on top of what exists. ' +
      'Use dry_run=true if you need to preview what would be deleted before actually deleting.',
    input_schema: {
      type: 'object',
      properties: {
        time_min: { type: 'string', description: 'ISO 8601 lower bound of the purge window (inclusive). For "rebuild this week": Monday 00:00 in the user\'s tz.' },
        time_max: { type: 'string', description: 'ISO 8601 upper bound of the purge window (exclusive). For "rebuild this week": Monday 00:00 of NEXT week.' },
        dry_run:  { type: 'boolean', description: 'When true, returns what would be deleted without actually deleting. Default false.' },
      },
      required: ['time_min', 'time_max'],
    },
  },
  {
    name: 'find_free_slots',
    description:
      'Find free time windows in the calendar between time_min and time_max, of at least min_duration_minutes. ' +
      'Use this to schedule new work without conflict. Returns sorted list of [start, end] open windows.',
    input_schema: {
      type: 'object',
      properties: {
        time_min:             { type: 'string', description: 'ISO 8601 search window start (inclusive).' },
        time_max:             { type: 'string', description: 'ISO 8601 search window end (exclusive).' },
        min_duration_minutes: { type: 'number', description: 'Minimum slot length (default 30).' },
        working_hours_start:  { type: 'number', description: '24h hour to start each day (default 9).' },
        working_hours_end:    { type: 'number', description: '24h hour to end each day (default 18).' },
      },
      required: ['time_min', 'time_max'],
    },
  },
];

// ---------------------------------------------------------------------------
// Presentation tools — universally available, independent of integrations
// ---------------------------------------------------------------------------

/**
 * The chart tool emits a structured card the chat UI renders inline as a
 * real interactive chart (Chart.js under the hood, per public/dashboard.html).
 *
 * The agent calls this AFTER it has pulled the underlying data with the
 * relevant data tools. The chart tool does not fetch anything; it just
 * declares the shape + values + presentation hints, and the loop
 * surfaces a `card` SSE event to the client.
 *
 * The agent should still LEAD WITH the headline number in plain text
 * before emitting a chart — the chart enriches the answer, it doesn't
 * replace prose.
 */
const PRESENTATION_TOOLS: Tool[] = [
  {
    name: 'chart',
    description:
      'Render an interactive chart card inline in the chat. Call this AFTER you have pulled the data with the relevant data tools. ' +
      'Always lead with a one-sentence text headline in your reply (the key number + so-what) BEFORE emitting the chart — the chart enriches the answer, it does not replace prose. ' +
      'Choose the type that fits the question:\n' +
      '  • `line`        — a metric over time (P&L, cash balance trend, revenue by month)\n' +
      '  • `bar`         — comparison across discrete buckets (top customers, expense by category)\n' +
      '  • `stacked_bar` — composition over a sequence (A/R aging buckets, expenses by category over months)\n' +
      '  • `pie`         — share of a whole (single-window category mix)\n' +
      '  • `kpi`         — one headline number + a delta (cash on hand, runway in months, MoM revenue)\n' +
      '  • `table`       — a small list with mixed columns (overdue invoices, top suppliers with amounts + dates)\n' +
      'You can emit MULTIPLE chart calls in a single reply to compose a CFO-grade view (e.g. KPI tiles up top, line + stacked bar below).',
    input_schema: {
      type: 'object',
      properties: {
        type: {
          type: 'string',
          enum: ['line', 'bar', 'stacked_bar', 'pie', 'kpi', 'table'],
          description: 'Chart kind. See tool description for when to use which.',
        },
        title: { type: 'string', description: 'Card title shown above the chart.' },
        subtitle: { type: 'string', description: 'Optional small caption under the title (e.g. time window, source).' },
        unit: {
          type: 'string',
          description: 'Display unit prefix/suffix for numeric values. Use "€" for euros, "$" for dollars, "%" for percent, "" for raw counts. Renderer auto-positions (prefix for currency, suffix for %).',
        },

        // For line / bar / stacked_bar:
        labels: {
          type: 'array',
          description: 'X-axis labels for line / bar / stacked_bar charts. Length must match each series.values array length.',
        },
        series: {
          type: 'array',
          description:
            'Series data for line / bar / stacked_bar. Each entry is {"name": "Revenue", "values": [1200, 1500, 1800], "color": "#optional"}. ' +
            'For stacked_bar each series is one stack segment.',
        },

        // For kpi:
        value: { type: 'number', description: 'KPI primary value. Use raw number; unit prefix/suffix is applied by the renderer.' },
        delta: { type: 'number', description: 'Optional change vs prior period. Positive renders green ▲, negative renders red ▼.' },
        delta_label: { type: 'string', description: 'Label for the delta, e.g. "MoM" / "vs last week".' },

        // For pie:
        slices: {
          type: 'array',
          description: 'Slices for a pie chart. Each entry is {"name": "Materials", "value": 12800}.',
        },

        // For table:
        columns: {
          type: 'array',
          description: 'Column headers for a table card.',
        },
        rows: {
          type: 'array',
          description: 'Row data for a table card. Each row is an array of cell values aligned to columns.',
        },
      },
      required: ['type', 'title'],
    },
  },
];

// ---------------------------------------------------------------------------
// Sede / AEAT tools — always-available, called by their owning sub-agent.
//
// These tools don't need a connected integration — they run pure-compute
// LangGraphs against user-supplied input. We expose them globally and rely
// on each owning agent's system prompt to instruct the LLM to call them.
// ---------------------------------------------------------------------------

const AEAT_TOOLS: Tool[] = [
  {
    name: 'enrich_beckham_151_from_holded',
    description:
      'Run the Holded-fiscal-year bridge LangGraph: pulls the tenant\'s Holded transactions for the tax year, classifies each as Spanish-source / foreign-source / unclassified, builds a suggested BeckhamEstimatorInput from the data, raises anomaly flags, and returns a chart manifest of pre-baked KPI / pie / bar / line / stacked-bar specs the Beckham 151 agent should emit via the `chart` tool. ' +
      'Call this BEFORE compute_beckham_151_liability. After receiving the result, render each chart in chartManifest via the chart tool, surface anomalies, then walk the user through confirming/adjusting suggestedEstimatorInput before invoking compute_beckham_151_liability with the final numbers.',
    input_schema: {
      type: 'object',
      properties: {
        tax_year:                  { type: 'number', description: 'Tax year the return covers (e.g. 2025 for the return filed in 2026).' },
        modelo_149_election_year:  { type: 'number', description: 'Calendar year the user filed Modelo 149 — needed downstream by the estimator.' },
      },
      required: ['tax_year', 'modelo_149_election_year'],
    },
  },
  {
    name: 'compute_beckham_151_liability',
    description:
      'Run the Modelo 151 (Beckham IRNR) pre-filing estimator. Returns liability under the Beckham regime, 6-year-clock status, a comparison vs standard IRPF, and flags for adjacent obligations (Modelo 720 / wealth tax / ITSGF). ' +
      'Call this only after gathering each required field from the user via natural conversation — never invent numbers. Foreign income / assets are reported but never taxed under Beckham; they drive Modelo 720 and wealth-tax flags only.',
    input_schema: {
      type: 'object',
      properties: {
        tax_year:                            { type: 'number',  description: 'Tax year the return covers (e.g. 2025 for the return filed in 2026).' },
        modelo_149_election_year:            { type: 'number',  description: 'Calendar year the user filed the Modelo 149 Beckham election. Counts as year 1 of the 6-year clock.' },
        spanish_labor_income_eur:            { type: 'number',  description: 'Gross Spanish-source salary for the year, in euros. Sum of all Spanish employers.' },
        spanish_labor_retentions_eur:        { type: 'number',  description: 'IRPF retentions already withheld by Spanish employers on that salary, in euros.' },
        spanish_director_fees_eur:           { type: 'number',  description: 'Optional. Spanish-source director / board fees (counted as labor under Beckham).' },
        spanish_capital_gains_eur:           { type: 'number',  description: 'Optional. NET capital gains from Spanish-located assets (Spanish equities, Spanish real estate). Excludes gains from non-Spanish brokers.' },
        spanish_savings_income_eur:          { type: 'number',  description: 'Optional. Spanish-source dividends + interest in euros.' },
        spanish_rental_net_income_eur:       { type: 'number',  description: 'Optional. NET rental income (gross rent − allowed expenses) from Spanish-located property.' },
        foreign_income_disclosed_eur:        { type: 'number',  description: 'Optional. Total foreign-source income for sanity-checking. NOT taxed under Beckham — informational only.' },
        foreign_assets_over_50k:             { type: 'string',  enum: ['yes', 'no', 'unknown'], description: 'Does any single category (bank accounts / securities / real estate) of foreign assets exceed €50k? Drives Modelo 720 flag.' },
        spanish_patrimony_net_eur:           { type: 'number',  description: 'Optional. Net Spanish-located patrimony for wealth-tax + ITSGF flags.' },
        notes:                               { type: 'string',  description: 'Optional free-text context the LLM may want recorded with the estimate.' },
      },
      required: ['tax_year', 'modelo_149_election_year', 'spanish_labor_income_eur', 'spanish_labor_retentions_eur'],
    },
  },
];

// ---------------------------------------------------------------------------
// Tool registry — integration slug → tool array
// ---------------------------------------------------------------------------

const TOOLS_BY_INTEGRATION: Record<string, Tool[]> = {
  gmail:           EMAIL_TOOLS,
  outlook:         EMAIL_TOOLS,
  google_calendar: CALENDAR_TOOLS,
  toast:           POS_TOOLS,
  r365:            FINANCE_TOOLS,
};

export function getToolsForIntegrations(integrationIds: string[]): Tool[] {
  const seen = new Set<string>();
  const tools: Tool[] = [];
  // Universal presentation tools — every agent gets these regardless of
  // which integrations are connected. The chart tool produces value with
  // data from anywhere (email volume trend, holded P&L, calendar load).
  for (const tool of PRESENTATION_TOOLS) {
    if (!seen.has(tool.name)) { seen.add(tool.name); tools.push(tool); }
  }
  // Always-available Sede / AEAT tools. The LLM only calls them when the
  // active agent's system prompt directs it to — non-Beckham agents won't
  // reference compute_beckham_151_liability so it never fires for them.
  for (const tool of AEAT_TOOLS) {
    if (!seen.has(tool.name)) { seen.add(tool.name); tools.push(tool); }
  }
  for (const id of integrationIds) {
    for (const tool of TOOLS_BY_INTEGRATION[id] ?? []) {
      if (!seen.has(tool.name)) {
        seen.add(tool.name);
        tools.push(tool);
      }
    }
  }
  return tools;
}

// ---------------------------------------------------------------------------
// Tool executor
// ---------------------------------------------------------------------------

function toOptNum(v: unknown): number | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

export async function executeTool(
  toolName: string,
  input: Record<string, any>,
  tenantId: string,
  _personId?: string,
): Promise<any> {
  switch (toolName) {

    // ── Email tools ──────────────────────────────────────────────────────────

    case 'live_inbox': {
      const result = await liveInbox(tenantId, {
        query:       input.query,
        limit:       input.limit,
        unread_only: input.unread_only,
        since_days:  input.since_days,
      });
      return result;
    }

    case 'get_recent_emails': {
      const col = await emailsCol(tenantId);
      const limit = Math.min(input.limit ?? 50, 200);
      const filter: any = {};
      if (input.unread_only) filter.isRead = false;
      const emails = await col
        .find(filter, {
          projection: { _id: 0, messageId: 1, subject: 1, fromAddress: 1, fromName: 1,
                        snippet: 1, receivedAt: 1, isRead: 1, isStarred: 1, labels: 1 },
          sort: { receivedAt: -1 },
          limit,
        })
        .toArray();
      return { count: emails.length, emails };
    }

    case 'search_emails': {
      const limit = Math.min(input.limit ?? 25, 100);
      try {
        const queryVec = await generateQueryEmbedding(input.query);
        const results = await graphQuery<any>(
          tenantId,
          `CALL db.idx.vector.queryNodes('Email', 'embedding', $k, vecf32($vec))
           YIELD node, score
           RETURN node.messageId AS messageId, node.subject AS subject,
                  node.fromAddress AS fromAddress, node.snippet AS snippet,
                  node.receivedAt AS receivedAt, score
           ORDER BY score DESC`,
          { k: limit, vec: queryVec },
        );
        if (results.length > 0) return { count: results.length, results };
      } catch (_) {
        // Vector index not ready — fall back to text search
      }
      // Fallback: MongoDB regex search on subject + snippet
      const col = await emailsCol(tenantId);
      const rx = new RegExp(input.query.split(' ').join('|'), 'i');
      const emails = await col
        .find(
          { $or: [{ subject: rx }, { snippet: rx }, { fromAddress: rx }] },
          { projection: { _id: 0, messageId: 1, subject: 1, fromAddress: 1, snippet: 1, receivedAt: 1 }, limit },
        )
        .toArray();
      return { count: emails.length, results: emails };
    }

    case 'get_email_stats': {
      const col = await emailsCol(tenantId);
      const [total, unread, starred] = await Promise.all([
        col.countDocuments(),
        col.countDocuments({ isRead: false }),
        col.countDocuments({ isStarred: true }),
      ]);
      const topSenders = await col
        .aggregate([
          { $group: { _id: '$fromAddress', count: { $sum: 1 }, name: { $first: '$fromName' } } },
          { $sort: { count: -1 } },
          { $limit: 10 },
        ])
        .toArray();
      return { total, unread, starred, topSenders };
    }

    case 'get_emails_from': {
      const col = await emailsCol(tenantId);
      const limit = input.limit ?? 20;
      const filter = input.address.includes('@')
        ? { fromAddress: input.address.toLowerCase() }
        : { fromAddress: new RegExp(`@${input.address.replace('.', '\\.')}$`, 'i') };
      const emails = await col
        .find(filter, {
          projection: { _id: 0, messageId: 1, subject: 1, snippet: 1, receivedAt: 1, isRead: 1 },
          sort: { receivedAt: -1 },
          limit,
        })
        .toArray();
      return { count: emails.length, emails };
    }

    case 'get_email_body': {
      const col = await emailsCol(tenantId);
      const email = await col.findOne(
        { messageId: input.message_id },
        { projection: { _id: 0, messageId: 1, subject: 1, fromAddress: 1, fromName: 1,
                        toAddresses: 1, receivedAt: 1, bodyText: 1, snippet: 1, labels: 1 } },
      );
      if (!email) return { error: `Email not found: ${input.message_id}` };
      // Truncate body to 4000 chars to stay within context limits
      if (email.bodyText && email.bodyText.length > 4000) {
        email.bodyText = email.bodyText.slice(0, 4000) + '\n[truncated]';
      }
      return email;
    }

    // ── POS tools ────────────────────────────────────────────────────────────

    case 'get_sales_summary': {
      const db = await getTenantDb(tenantId);
      const ordersCol = db.collection('orders');
      const filter: any = { voided: false };
      if (input.business_date) {
        filter.businessDate = parseInt(input.business_date.replace(/-/g, ''), 10);
      }
      if (input.location_id) filter.locationId = input.location_id;
      const summary = await ordersCol
        .aggregate([
          { $match: filter },
          {
            $group: {
              _id: '$locationId',
              orders: { $sum: 1 },
              totalRevenue: { $sum: '$totalAmount' },
              netRevenue: { $sum: '$netRevenue' },
              totalTips: { $sum: '$tipAmount' },
              totalDiscounts: { $sum: '$discountAmount' },
              avgOrderValue: { $avg: '$totalAmount' },
            },
          },
          { $sort: { netRevenue: -1 } },
        ])
        .toArray();
      return { summary };
    }

    case 'get_top_items': {
      const db = await getTenantDb(tenantId);
      const itemsCol = db.collection('order_items');
      const filter: any = { voided: false };
      if (input.business_date) filter.businessDate = parseInt(input.business_date.replace(/-/g, ''), 10);
      const items = await itemsCol
        .aggregate([
          { $match: filter },
          { $group: { _id: '$name', category: { $first: '$category' }, totalQty: { $sum: '$quantity' }, totalRevenue: { $sum: '$totalPrice' } } },
          { $sort: { totalQty: -1 } },
          { $limit: input.limit ?? 10 },
        ])
        .toArray();
      return { items };
    }

    case 'search_orders': {
      const limit = input.limit ?? 10;
      try {
        const queryVec = await generateQueryEmbedding(input.query);
        const results = await graphQuery<any>(
          tenantId,
          `CALL db.idx.vector.queryNodes('Order', 'embedding', $k, vecf32($vec))
           YIELD node, score
           RETURN node.orderId AS orderId, node.openedAt AS openedAt,
                  node.totalAmount AS totalAmount, node.diningOption AS diningOption, score
           ORDER BY score DESC`,
          { k: limit, vec: queryVec },
        );
        return { count: results.length, results };
      } catch (_) {
        return { error: 'Order search not available — no data synced yet' };
      }
    }

    // ── Finance tools ────────────────────────────────────────────────────────

    case 'get_recent_transactions': {
      const db = await getTenantDb(tenantId);
      const txCol = db.collection('transactions');
      const filter: any = {};
      if (input.type) filter.type = input.type;
      if (input.account_name) filter.accountName = new RegExp(input.account_name, 'i');
      const txs = await txCol
        .find(filter, {
          projection: { _id: 0, transactionId: 1, type: 1, date: 1, amount: 1, debit: 1, credit: 1, accountName: 1, description: 1, partyName: 1 },
          sort: { date: -1 },
          limit: input.limit ?? 20,
        })
        .toArray();
      return { count: txs.length, transactions: txs };
    }

    case 'get_account_balances': {
      const db = await getTenantDb(tenantId);
      const accountsCol = db.collection('accounts');
      const filter: any = { isActive: true };
      if (input.type) filter.type = input.type;
      const accounts = await accountsCol
        .find(filter, { projection: { _id: 0, accountId: 1, name: 1, code: 1, type: 1, currentBalance: 1 }, sort: { type: 1, name: 1 } })
        .toArray();
      return { count: accounts.length, accounts };
    }

    // ── Calendar tools (Google Calendar via MCP) ─────────────────────────────
    //
    // All four proxy through the existing google-calendar MCP server that the
    // back-end gcal-agent already uses for sync. We're just surfacing the
    // same tools to the dashboard Calendar agent so it can act, not just
    // observe.

    case 'list_calendar_events': {
      const args: Record<string, unknown> = {};
      if (input.time_min)    args.timeMin    = input.time_min;
      if (input.time_max)    args.timeMax    = input.time_max;
      if (input.max_results) args.maxResults = input.max_results;
      if (input.query)       args.q          = input.query;
      const raw = await callToolForTenant(tenantId as TenantId, GCAL_MCP_SERVER_NAME, 'list_events', args);
      return raw;
    }

    case 'create_calendar_event': {
      // Server-side dedup guard. Travis 2026-05-12: "Why does the agent
      // build duplicates?" Haiku occasionally re-writes the same Mon
      // 10am Deep Work block on consecutive optimise calls because the
      // "Never write the same event twice" prompt rule isn't enforced
      // by the model. Belt-and-braces: refuse a write if an event with
      // the same (case-insensitive) summary already exists within ±15
      // min of the requested start time on the same calendar day.
      const summary = String(input.summary);
      const startISO = String(input.start);
      const startMs  = new Date(startISO).getTime();
      if (Number.isFinite(startMs)) {
        const dayStart = new Date(startMs); dayStart.setHours(0, 0, 0, 0);
        const dayEnd   = new Date(startMs); dayEnd.setHours(23, 59, 59, 999);
        try {
          const existing: any = await callToolForTenant(tenantId as TenantId, GCAL_MCP_SERVER_NAME, 'list_events', {
            calendarId: 'primary',
            timeMin:    dayStart.toISOString(),
            timeMax:    dayEnd.toISOString(),
            limit:      50,
          });
          const items: any[] = (() => {
            if (!existing || !Array.isArray(existing.content)) return [];
            for (const part of existing.content) {
              if (part?.type === 'text' && typeof part.text === 'string') {
                try { const j = JSON.parse(part.text); if (Array.isArray(j)) return j; } catch { /* fall through */ }
              }
            }
            return [];
          })();
          const FIFTEEN_MIN = 15 * 60_000;
          const wanted = summary.trim().toLowerCase();
          const dup = items.find((e: any) => {
            const es = e?.start?.dateTime ?? e?.start?.date;
            if (!es) return false;
            const esMs = new Date(es).getTime();
            if (!Number.isFinite(esMs)) return false;
            return Math.abs(esMs - startMs) <= FIFTEEN_MIN
              && String(e.summary ?? '').trim().toLowerCase() === wanted;
          });
          if (dup) {
            return {
              skipped: true,
              reason:  'duplicate',
              message: `Event "${summary}" already exists at ${new Date(dup.start.dateTime ?? dup.start.date).toISOString()} (within ±15min) — not creating a duplicate.`,
              existing_id: dup.id,
            };
          }
        } catch {
          // Best-effort guard — if the dedup check fails, fall through
          // to creating the event. We'd rather over-create than block
          // legitimate writes on a transient list_events error.
        }
      }

      // Reuse the same wrapper the back-end sync graph uses — it refreshes
      // the OAuth token and validates the response shape.
      const created = await invokeCreateEvent(tenantId as TenantId, {
        summary,
        description: input.description ? String(input.description) : undefined,
        location:    input.location    ? String(input.location)    : undefined,
        start:       startISO,
        end:         String(input.end),
        timeZone:    input.time_zone ? String(input.time_zone) : undefined,
        attendees:   Array.isArray(input.attendees) ? input.attendees.map(String) : undefined,
      });
      return created;
    }

    case 'update_calendar_event': {
      const args: Record<string, unknown> = { eventId: String(input.event_id) };
      if (input.summary)     args.summary     = input.summary;
      if (input.description) args.description = input.description;
      if (input.location)    args.location    = input.location;
      if (input.start)       args.start       = input.start;
      if (input.end)         args.end         = input.end;
      const raw = await callToolForTenant(tenantId as TenantId, GCAL_MCP_SERVER_NAME, 'update_event', args);
      return raw;
    }

    case 'plan_week': {
      // The DAG-engineering call. Lives outside MCP because it reads
      // from per-tenant Mongo (commitments, action_items, transactions)
      // — the stdio MCP server has no DB creds.
      //
      // CALENDAR_LANGGRAPH=true routes through the new
      // CalendarPlanGraph (15-node TargetStateReconciler instance with
      // per-kind shape subgraphs and a human-in-the-loop approval
      // gate). Default (off) keeps the v1 monolithic planWeek path so
      // existing flows are unaffected during rollout.
      if (process.env.CALENDAR_LANGGRAPH === 'true') {
        const { invokePlanWeekGraph } = await import('./calendar/graph.js');
        const r = await invokePlanWeekGraph({
          tenantId:     tenantId as TenantId,
          weekStartISO: String(input.week_start),
          weekEndISO:   String(input.week_end),
        });
        if (r.refused) {
          return { error: true, outcome: 'refused', reason: r.refused.reason, code: r.refused.code };
        }
        if (r.paused && r.pendingPlan) {
          return {
            outcome:     'pending_approval',
            threadId:    r.threadId,
            planId:      r.pendingPlan.planId,
            weekStartISO: r.pendingPlan.weekStartISO,
            blockCount:  r.pendingPlan.blockCount,
            note:        'Plan written to week_plans with status=proposed. Surface to user and call approve_week_plan with approved=true to apply.',
          };
        }
        if (r.applied) {
          return {
            outcome:     'applied',
            threadId:    r.threadId,
            planId:      r.applied.planId,
            finalStatus: r.applied.finalStatus,
            apply:       r.applied.apply,
            verify:      r.applied.verify,
          };
        }
        return { error: true, outcome: 'unknown', reason: 'graph completed without a recognised final state' };
      }

      const { planWeek } = await import('./calendar/plan-week.js');
      const r = await planWeek({
        tenantId:     tenantId as TenantId,
        weekStartISO: String(input.week_start),
        weekEndISO:   String(input.week_end),
      });
      if (r.outcome !== 'planned' || !r.plan) {
        return { error: true, outcome: r.outcome, reason: r.reason ?? '', validation_errors: r.errors ?? [] };
      }
      return {
        planId:        r.plan.planId,
        weekStartISO:  r.plan.weekStartISO,
        objectives:    r.plan.objectives,
        blocks:        r.plan.blocks,
        dependencies:  r.plan.dependencies,
        rationale:     r.plan.rationale,
        signalsConsidered: r.plan.signalsConsidered,
        signalsDropped:    r.plan.signalsDropped,
      };
    }

    case 'approve_week_plan': {
      // Resume a CalendarPlanGraph thread paused at approval_gate. The
      // graph then runs apply_blocks → verify_post → audit_complete and
      // returns the final apply result. Only meaningful when
      // CALENDAR_LANGGRAPH=true was used to start the plan; calling
      // this against a v1 plan is a no-op (v1 has no graph state).
      const { resumePlanWeekGraph } = await import('./calendar/graph.js');
      const r = await resumePlanWeekGraph({
        tenantId: tenantId as TenantId,
        threadId: String(input.thread_id),
        decision: {
          approved: Boolean(input.approved),
          reason:   input.reason ? String(input.reason) : undefined,
        },
      });
      if (r.refused) {
        return { error: true, outcome: 'refused', reason: r.refused.reason, code: r.refused.code };
      }
      if (r.applied) {
        return {
          outcome:     'applied',
          planId:      r.applied.planId,
          finalStatus: r.applied.finalStatus,
          apply:       r.applied.apply,
          verify:      r.applied.verify,
        };
      }
      return { outcome: 'unknown', threadId: r.threadId };
    }

    case 'get_week_plan': {
      const { getTenantDb } = await import('../core/db/mongo.js');
      const db = await getTenantDb(tenantId as TenantId);
      const doc = await db.collection('week_plans')
        .find({ weekStartISO: String(input.week_start), status: { $ne: 'superseded' } })
        .sort({ builtAt: -1 })
        .limit(1)
        .next();
      if (!doc) return { error: true, reason: 'no plan stored for that week' };
      // Drop _id for the agent — internal only.
      const { _id: _drop, ...rest } = doc as any;
      return rest;
    }

    case 'reconcile_week': {
      const { invokeReconcileWeek } = await import('./google-calendar/graph.js');
      return await invokeReconcileWeek(tenantId as TenantId, String(input.plan_id));
    }

    case 'purge_self_authored_events': {
      // Reconciler primitive (Travis 2026-05-12 — "rebuild = fresh DAG").
      // Proxies directly to the MCP tool of the same name. The MCP layer
      // enforces the self-author marker filter — the agent cannot bypass
      // it from here (no extra params expand the scope).
      const args: Record<string, unknown> = {
        calendarId: 'primary',
        timeMin:    String(input.time_min),
        timeMax:    String(input.time_max),
      };
      if (typeof input.dry_run === 'boolean') args.dry_run = input.dry_run;
      const raw = await callToolForTenant(tenantId as TenantId, GCAL_MCP_SERVER_NAME, 'purge_self_authored_events', args);
      return raw;
    }

    case 'find_free_slots': {
      // Free-slot search: pull events in window, subtract them from working
      // hours, return remaining ≥ min_duration windows. Done server-side
      // because the agent should reason about WHICH slot to pick, not have
      // to compute the slots itself.
      const timeMin = new Date(String(input.time_min));
      const timeMax = new Date(String(input.time_max));
      const minDuration = Number(input.min_duration_minutes ?? 30);
      const workStartHr = Number(input.working_hours_start ?? 9);
      const workEndHr   = Number(input.working_hours_end ?? 18);
      const raw: any = await callToolForTenant(tenantId as TenantId, GCAL_MCP_SERVER_NAME, 'list_events', {
        timeMin: timeMin.toISOString(),
        timeMax: timeMax.toISOString(),
        maxResults: 250,
      });
      const events = Array.isArray(raw?.events) ? raw.events
                   : Array.isArray(raw?.items)  ? raw.items
                   : Array.isArray(raw)         ? raw : [];
      // Collect [start, end] busy intervals.
      const busy: Array<[Date, Date]> = events
        .map((e: any): [Date, Date] => [
          new Date(e.start?.dateTime ?? e.start?.date),
          new Date(e.end?.dateTime ?? e.end?.date),
        ])
        .filter(([s, e]: [Date, Date]) => !isNaN(s.getTime()) && !isNaN(e.getTime()))
        .sort((a: [Date, Date], b: [Date, Date]) => a[0].getTime() - b[0].getTime());
      // Walk day-by-day, subtract busy from working window.
      const free: Array<{ start: string; end: string; minutes: number }> = [];
      for (let day = new Date(timeMin); day < timeMax; day.setUTCDate(day.getUTCDate() + 1)) {
        const dayStart = new Date(day); dayStart.setHours(workStartHr, 0, 0, 0);
        const dayEnd   = new Date(day); dayEnd.setHours(workEndHr, 0, 0, 0);
        let cursor = dayStart < timeMin ? timeMin : dayStart;
        const dayEndClamped = dayEnd > timeMax ? timeMax : dayEnd;
        for (const [bs, be] of busy) {
          if (be <= cursor || bs >= dayEndClamped) continue;
          if (bs > cursor) {
            const minutes = (bs.getTime() - cursor.getTime()) / 60_000;
            if (minutes >= minDuration) free.push({ start: cursor.toISOString(), end: bs.toISOString(), minutes });
          }
          if (be > cursor) cursor = be;
        }
        if (cursor < dayEndClamped) {
          const minutes = (dayEndClamped.getTime() - cursor.getTime()) / 60_000;
          if (minutes >= minDuration) free.push({ start: cursor.toISOString(), end: dayEndClamped.toISOString(), minutes });
        }
      }
      return { count: free.length, free_slots: free };
    }

    // ── Presentation tools ───────────────────────────────────────────────────

    case 'chart': {
      // The chart tool has no side effects in the data layer — it's a
      // *declaration* the loop translates into a `card` SSE event for
      // the client. We echo back a tiny ack so the agent can reason
      // about whether to emit follow-up cards.
      return { card_emitted: true, type: input.type, title: input.title };
    }

    // ── AEAT — Holded → Modelo 151 bridge ──────────────────────────────────
    case 'enrich_beckham_151_from_holded': {
      const result = await runHoldedBridge({
        tenantId:              tenantId as any,
        taxYear:               Number(input.tax_year),
        modelo149ElectionYear: Number(input.modelo_149_election_year),
      });
      return result;
    }

    // ── AEAT — Beckham Modelo 151 estimator ─────────────────────────────────
    case 'compute_beckham_151_liability': {
      const result = await runBeckhamEstimator({
        taxYear:                       Number(input.tax_year),
        modelo149ElectionYear:         Number(input.modelo_149_election_year),
        spanishLaborIncomeEur:         Number(input.spanish_labor_income_eur ?? 0),
        spanishLaborRetentionsEur:     Number(input.spanish_labor_retentions_eur ?? 0),
        spanishDirectorFeesEur:        toOptNum(input.spanish_director_fees_eur),
        spanishCapitalGainsEur:        toOptNum(input.spanish_capital_gains_eur),
        spanishSavingsIncomeEur:       toOptNum(input.spanish_savings_income_eur),
        spanishRentalNetIncomeEur:     toOptNum(input.spanish_rental_net_income_eur),
        foreignIncomeDisclosedEur:     toOptNum(input.foreign_income_disclosed_eur),
        foreignAssetsOver50k:          (input.foreign_assets_over_50k as any) ?? undefined,
        spanishPatrimonyNetEur:        toOptNum(input.spanish_patrimony_net_eur),
        notes:                         typeof input.notes === 'string' ? input.notes : undefined,
      });
      return result;
    }

    default:
      return { error: `Unknown tool: ${toolName}` };
  }
}
