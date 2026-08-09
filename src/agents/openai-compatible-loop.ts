/**
 * OpenAI-compatible agent loop — drives the agent brain via any
 * chat-completions endpoint that supports the `tools` parameter.
 * Sede uses this to route the Sede agent through the local Qwen vLLM
 * at SEDE_VLLM_URL instead of Anthropic.
 *
 * Contract: emits the same StreamEvent shapes as src/agents/loop.ts so
 * the SSE/UI layer is model-agnostic. The chat endpoint dispatches
 * between this loop and the Anthropic loop based on agentConfig.model.
 *
 * Loop turn:
 *   1. POST /chat/completions with messages + tools (no stream — vLLM
 *      streaming with tool_calls is finicky; we'll add it later if the
 *      latency hurts).
 *   2. If choices[0].finish_reason === 'stop' → emit text + done, return.
 *   3. If choices[0].finish_reason === 'tool_calls' →
 *        a. Emit any inline assistant text as text_delta.
 *        b. For each tool_call: emit tool_progress (+ card if it's the
 *           chart tool), execute via executeTool / MCP, append a
 *           { role: 'tool', tool_call_id, content } message.
 *        c. Append the assistant message (with tool_calls), then the
 *           tool result messages, loop again.
 *   4. Cap at agentConfig.maxTurns to avoid runaway loops.
 *
 * Fail-soft: tool errors are surfaced as { error: '…' } in the tool
 * result content so the model can recover. HTTP errors from vLLM emit
 * an 'error' event and abort the turn.
 */

import type { AgentConfig, Tool } from '../core/types.js';
import { executeTool } from './tools.js';
import { parseMcpToolName } from './mcp-tools.js';
import { callToolForTenant } from '../core/agents/mcp.js';
import type { TenantId } from '../core/types/branded.js';
import type { StreamEvent } from './loop.js';

const DEFAULT_TOOL_TURNS = 8;
const STREAM_TURN_TIMEOUT_MS = 180_000;

const CALENDAR_MUTATING_TOOLS: ReadonlySet<string> = new Set([
  'create_calendar_event',
  'update_calendar_event',
  'plan_week',
  'approve_week_plan',
  'reconcile_week',
  'purge_self_authored_events',
]);

const TOOL_MESSAGES: Record<string, string> = {
  // Sede query-type tools — surface what's running
  build_personal_tax_graph: 'Building your tax graph...',
  query_personal_tax_graph: 'Querying your tax graph...',
  get_tax_status:           'Computing your tax status...',
  find_next_deadlines:      'Finding your deadlines...',
  engineer_modelo:          'Running the filing engine...',
  lookup_tax_rule:          'Looking up the rule...',
  confirm_tax_regime:       'Recording your regime...',
  chart:                    'Rendering...',
  // Existing tools
  get_recent_emails:        'Fetching recent emails...',
  search_emails:            'Searching emails...',
};

// ---------------------------------------------------------------------------
// OpenAI-compatible message + tool types (subset we use)
// ---------------------------------------------------------------------------

interface OAIToolCall {
  id:       string;
  type:     'function';
  function: {
    name:      string;
    arguments: string;     // JSON-encoded
  };
}

interface OAIAssistantMessage {
  role:        'assistant';
  content:     string | null;
  tool_calls?: OAIToolCall[];
}

interface OAIToolResultMessage {
  role:         'tool';
  tool_call_id: string;
  content:      string;
}

type OAIMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string }
  | OAIAssistantMessage
  | OAIToolResultMessage;

interface OAIChatCompletion {
  id:      string;
  model:   string;
  choices: Array<{
    index:         number;
    finish_reason: 'stop' | 'tool_calls' | 'length' | 'content_filter' | string;
    message:       OAIAssistantMessage;
  }>;
  usage?: {
    prompt_tokens?:     number;
    completion_tokens?: number;
    total_tokens?:      number;
  };
}

// ---------------------------------------------------------------------------
// Loop entrypoint
// ---------------------------------------------------------------------------

export async function runAgentStreamOpenAI(
  agentConfig: AgentConfig,
  tools: Tool[],
  userMessage: string,
  history: Array<{ role: string; content: string }>,
  tenantId: string,
  personId: string | undefined,
  onEvent: (event: StreamEvent) => void,
): Promise<void> {
  const cfg = readConfig();

  // Build the messages array — system first, then history, then the new user msg.
  const messages: OAIMessage[] = [
    { role: 'system', content: agentConfig.systemPrompt },
    ...history.map((h) => ({
      role: (h.role === 'assistant' ? 'assistant' : 'user') as 'user' | 'assistant',
      content: h.content,
    })),
    { role: 'user', content: userMessage },
  ];

  const oaiTools = tools.map((t) => ({
    type: 'function' as const,
    function: {
      name:        t.name,
      description: t.description,
      parameters:  t.input_schema,
    },
  }));

  const maxTurns = Math.max(1, agentConfig.maxTurns || DEFAULT_TOOL_TURNS);
  let turnCount = 0;
  let fullText  = '';

  while (turnCount < maxTurns) {
    turnCount++;
    const turnStartedAt = Date.now();

    // Adaptive max_tokens — pad some headroom so we never bust the model's
    // context window. Local Qwen builds often ship with 8k-32k context; we
    // estimate prompt size by char-count / 3 (a rough chars→tokens ratio for
    // mixed Spanish-English text) and cap max_tokens at (window - prompt -
    // 256 safety). The exact window comes from the env so different vLLM
    // builds can declare their actual size.
    const contextWindow = parseInt(process.env.SEDE_VLLM_CONTEXT_WINDOW ?? '12288', 10);
    const estimatedPromptTokens = Math.ceil(messages.reduce(
      (acc, m) => acc + (typeof m.content === 'string' ? m.content.length : JSON.stringify(m).length),
      0,
    ) / 3) + Math.ceil(oaiTools.reduce((a, t) => a + JSON.stringify(t).length, 0) / 3);
    const dynamicMaxTokens = Math.max(256, Math.min(2048, contextWindow - estimatedPromptTokens - 256));

    let completion: OAIChatCompletion;
    try {
      completion = await callChatCompletion(cfg, {
        model:       agentConfig.model,
        messages,
        tools:       oaiTools.length > 0 ? oaiTools : undefined,
        temperature: agentConfig.temperature ?? 0.2,
        max_tokens:  dynamicMaxTokens,
      });
    } catch (err: any) {
      console.error(`[oa-loop] ${agentConfig.agentId}:${tenantId} HTTP error:`, err?.message ?? err);
      onEvent({ type: 'error', message: `vLLM call failed: ${String(err?.message ?? err).slice(0, 200)}` });
      return;
    }

    const choice = completion.choices?.[0];
    if (!choice) {
      onEvent({ type: 'error', message: 'vLLM returned no choices' });
      return;
    }
    const msg = choice.message;
    const finishReason = choice.finish_reason;

    console.log(
      `[oa-loop] ${agentConfig.agentId}:${tenantId} turn ${turnCount} done in ${Date.now() - turnStartedAt}ms ` +
      `finish=${finishReason} toolCalls=${msg.tool_calls?.length ?? 0} textLen=${(msg.content ?? '').length} ` +
      `usage=${JSON.stringify(completion.usage ?? {})} model=${completion.model}`,
    );

    // Qwen-specific fallback — vLLM doesn't always parse Qwen's native
    // Hermes-style `<tool_call>{...}</tool_call>` blocks into structured
    // tool_calls (depends on --tool-call-parser config). When that fails,
    // the tool calls land inline in msg.content. Extract them and treat as
    // structured tool_calls so the loop keeps working.
    const inlineCalls = msg.content ? extractInlineToolCalls(msg.content) : [];
    const visibleText = msg.content ? stripInlineToolCalls(msg.content) : '';

    // Surface visible narration on the FINAL turn only — same policy as the
    // Anthropic loop: drop announce-intent text on tool-use turns.
    if (visibleText && (finishReason === 'stop' || finishReason === 'length') && inlineCalls.length === 0) {
      onEvent({ type: 'text_delta', delta: visibleText });
      fullText += visibleText;
    }

    // Final answer turn — no tool calls (structured OR inline) — end the loop.
    if ((finishReason === 'stop' || finishReason === 'length') && (msg.tool_calls?.length ?? 0) === 0 && inlineCalls.length === 0) {
      onEvent({ type: 'done', full_text: fullText });
      return;
    }

    // Tool-calls turn — execute and feed back results. Merge structured
    // tool_calls (from vLLM's parser) and inline tool_calls (from text fallback).
    const toolCalls: OAIToolCall[] = [
      ...(msg.tool_calls ?? []),
      ...inlineCalls,
    ];
    if (toolCalls.length === 0) {
      // Some Qwen builds finish with reason='tool_calls' but zero tool_calls
      // when the parser misfires. Treat as a soft end.
      console.warn(`[oa-loop] ${agentConfig.agentId}:${tenantId} got finish=tool_calls with zero calls; ending`);
      onEvent({ type: 'done', full_text: fullText });
      return;
    }

    // Append the assistant message — when inline calls were extracted from
    // the text, we synthesize a clean assistant message with structured
    // tool_calls (rather than echoing the XML back, which Qwen sometimes
    // loops on). Otherwise we send msg verbatim.
    if (inlineCalls.length > 0) {
      messages.push({ role: 'assistant', content: visibleText || null, tool_calls: toolCalls });
    } else {
      messages.push(msg);
    }

    // Emit progress events synchronously so order matches declaration order.
    // chart tool emissions from the LLM are NOT forwarded as cards — server
    // emits cards directly from LangGraph chartManifests (see further down)
    // to avoid Qwen confabulating numbers. The chart tool ack still returns
    // so the model knows it "worked", but visual rendering is decoupled.
    for (const call of toolCalls) {
      const name = call.function.name;
      onEvent({ type: 'tool_progress', message: TOOL_MESSAGES[name] ?? `Calling ${name}…` });
    }

    // Execute tools in parallel, build tool_result messages.
    const results = await Promise.all(
      toolCalls.map(async (call) => {
        const name  = call.function.name;
        const input = safeJsonParse(call.function.arguments) as Record<string, any> | null;
        console.log(`[oa-tool] ${agentConfig.agentId}:${tenantId} → ${name} args=${JSON.stringify(input ?? {}).slice(0, 200)}`);

        const mcp = parseMcpToolName(name);
        let result: unknown;
        let didError = false;
        try {
          if (mcp) {
            const raw = await callToolForTenant(
              tenantId as TenantId,
              mcp.server,
              mcp.tool,
              (input ?? {}) as Record<string, unknown>,
            );
            result = unwrapMcpResult(raw);
          } else {
            result = await executeTool(name, input ?? {}, tenantId, personId);
          }
        } catch (err: any) {
          didError = true;
          result = { error: err?.message ?? String(err) };
        }

        if (!didError && CALENDAR_MUTATING_TOOLS.has(name)) {
          onEvent({ type: 'calendar-changed', tool: name });
        }

        // Server-side card emission — when a Sede query LangGraph returns a
        // chartManifest, emit each card to the UI BEFORE the result reaches
        // the LLM. Eliminates the confabulation risk where Qwen re-renders
        // chart cards with invented numbers (caught 2026-05-18). Travis
        // directive: server reads result + emits cards directly; LLM only
        // handles routing + summary narration.
        if (!didError && result && typeof result === 'object') {
          const manifest = (result as any).chartManifest;
          if (Array.isArray(manifest)) {
            for (const card of manifest) {
              if (card && typeof card === 'object') {
                onEvent({ type: 'card', card: card as Record<string, any> });
              }
            }
          }
        }

        // Compact tool result for the model. Local Qwen has tiny context vs
        // Anthropic — full chartManifests + scenario arrays blow it out fast.
        // chartManifest is stripped (server-emitted above); model only sees
        // summary, diagnostics, top-level counts.
        const compact = compactToolResult(name, result);
        const content = typeof compact === 'string' ? compact : JSON.stringify(compact ?? null);
        const toolResultMsg: OAIToolResultMessage = {
          role:         'tool',
          tool_call_id: call.id,
          content,
        };
        return toolResultMsg;
      }),
    );

    messages.push(...results);
  }

  // Hit maxTurns without a 'stop' finish — surface what we have.
  console.warn(`[oa-loop] ${agentConfig.agentId}:${tenantId} hit maxTurns=${maxTurns}`);
  onEvent({ type: 'done', full_text: fullText });
}

// ---------------------------------------------------------------------------
// HTTP — POST /chat/completions
// ---------------------------------------------------------------------------

interface OAIConfig {
  url:    string;
  apiKey: string;
  model:  string;
}

function readConfig(): OAIConfig {
  const url    = process.env.SEDE_VLLM_URL;
  const apiKey = process.env.SEDE_VLLM_API_KEY ?? 'sede-internal';
  const model  = process.env.SEDE_VLLM_MODEL ?? 'qwen';
  if (!url) throw new Error('[oa-loop] SEDE_VLLM_URL not set');
  return { url, apiKey, model };
}

async function callChatCompletion(
  cfg: OAIConfig,
  body: {
    model?:       string;
    messages:     OAIMessage[];
    tools?:       Array<{ type: 'function'; function: { name: string; description: string; parameters: any } }>;
    temperature?: number;
    max_tokens?:  number;
  },
): Promise<OAIChatCompletion> {
  const url = cfg.url.replace(/\/+$/, '') + '/chat/completions';
  // Resolve the agent's model field to something vLLM will actually serve.
  //
  // 'qwen' and 'local:*' are LOGICAL names, not model ids. provisioner.ts
  // stamps `model: 'qwen'` onto every agent config at provision time and those
  // configs are persisted, so passing the string through literally made every
  // chat fail with `The model "qwen" does not exist` the moment the served
  // model was named anything else — which it is: qwen3-30b. Resolving here
  // rather than in the provisioner also fixes tenants provisioned before this,
  // without a data migration.
  //
  // Anything else is honoured as written, so a config CAN pin a specific
  // served model on purpose.
  const LOGICAL = /^(qwen|local:.*)$/i;
  const asked = body.model;
  const modelParam = asked && !asked.startsWith('claude-') && !LOGICAL.test(asked)
    ? asked
    : cfg.model;

  const abort = new AbortController();
  const t = setTimeout(() => abort.abort(), STREAM_TURN_TIMEOUT_MS);

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type':  'application/json',
        'Authorization': `Bearer ${cfg.apiKey}`,
      },
      body: JSON.stringify({
        model:       modelParam,
        messages:    body.messages,
        ...(body.tools ? { tools: body.tools, tool_choice: 'auto' } : {}),
        temperature: body.temperature ?? 0.2,
        max_tokens:  body.max_tokens ?? 4096,
        stream:      false,
      }),
      signal: abort.signal,
    });
    if (!res.ok) {
      const bodyText = await res.text().catch(() => '<no body>');
      throw new Error(`HTTP ${res.status}: ${bodyText.slice(0, 400)}`);
    }
    return await res.json() as OAIChatCompletion;
  } finally {
    clearTimeout(t);
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Qwen native Hermes-style tool-call extractor. When vLLM's auto-parser
 * doesn't catch `<tool_call>{...}</tool_call>` blocks (common on chained
 * calls / synthesis turns) we pull them out of the text body and feed
 * them through the same execution path as structured tool_calls.
 *
 * The block payload is a JSON object that may contain { name, arguments }
 * directly OR be the tool's *input* with a separate name in attribute form.
 * Qwen's most common emission is just the chart-input object with no name
 * field — we infer the tool name as 'chart' when the JSON has a `type`
 * field shaped like one of our chart card types.
 */
function extractInlineToolCalls(text: string): OAIToolCall[] {
  const out: OAIToolCall[] = [];
  // Match either <tool_call>{...}</tool_call> OR plain ```json ... ``` fenced JSON
  const blocks: string[] = [];
  const xmlRx = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/g;
  let m: RegExpExecArray | null;
  while ((m = xmlRx.exec(text)) !== null) blocks.push(m[1]);
  // Fallback: top-level JSON blocks that look like a chart-tool input.
  if (blocks.length === 0) {
    const fenced = /```(?:json)?\s*([\s\S]*?)```/g;
    while ((m = fenced.exec(text)) !== null) blocks.push(m[1]);
  }
  for (let i = 0; i < blocks.length; i++) {
    const raw = blocks[i].trim();
    let parsed: any = safeJsonParse(raw);
    if (!parsed || typeof parsed !== 'object') continue;
    let name: string | null = null;
    let args: any = parsed;
    if (typeof parsed.name === 'string' && parsed.arguments !== undefined) {
      // Hermes form: { name, arguments }
      name = parsed.name;
      args = typeof parsed.arguments === 'string' ? safeJsonParse(parsed.arguments) ?? parsed.arguments : parsed.arguments;
    } else if (typeof parsed.type === 'string' && ['kpi','status_kpi','table','line','bar','stacked_bar','pie','comparison','casillas','levers'].includes(parsed.type)) {
      // Qwen often emits the chart-input shape with no name — infer 'chart'.
      name = 'chart';
      args = parsed;
    }
    if (!name) continue;
    out.push({
      id: `inline_${Date.now()}_${i}`,
      type: 'function',
      function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) },
    });
  }
  return out;
}

function stripInlineToolCalls(text: string): string {
  return text
    .replace(/<tool_call>[\s\S]*?<\/tool_call>/g, '')
    .replace(/```(?:json)?[\s\S]*?```/g, '')
    .trim();
}

function safeJsonParse(s: string): unknown {
  if (!s || typeof s !== 'string') return null;
  try { return JSON.parse(s); }
  catch { return null; }
}

/**
 * Strip bulky payload fields the model doesn't need to narrate. The chart
 * manifests have already been emitted as `card` events to the UI; the model
 * only needs the summary + diagnostics + top-level outcome. Keeps prompts
 * small so Qwen's 12k context window doesn't blow on turn 2.
 */
function compactToolResult(toolName: string, result: unknown): unknown {
  if (!result || typeof result !== 'object') return result;
  const r = result as Record<string, any>;

  // Most Sede query LangGraphs return { query, summary, chartManifest, diagnostics }.
  // The chart entries are already on the wire as `card` events; strip them
  // from what the model sees.
  if (r.summary !== undefined && Array.isArray(r.chartManifest)) {
    const cardCount = r.chartManifest.length;
    return {
      query: r.query,
      summary: r.summary,
      diagnostics: r.diagnostics,
      _cardsEmitted: cardCount,
      // Pass through a couple of high-signal fields when present
      ...(r.scenarios ? { _scenarioCount: Array.isArray(r.scenarios) ? r.scenarios.length : undefined } : {}),
      ...(r.selectedScenarioId !== undefined ? { selectedScenarioId: r.selectedScenarioId } : {}),
      ...(r.filingState !== undefined ? { filingState: r.filingState } : {}),
    };
  }

  // Cap any string field in a generic object at ~600 chars
  const stringified = JSON.stringify(r);
  if (stringified.length > 4000) {
    return { _truncated: true, summary: r.summary ?? r.message ?? stringified.slice(0, 800) };
  }
  return r;
}

function unwrapMcpResult(raw: any): unknown {
  if (raw && Array.isArray(raw.content)) {
    const parts: unknown[] = [];
    for (const part of raw.content) {
      if (part?.type === 'text' && typeof part.text === 'string') {
        try { parts.push(JSON.parse(part.text)); }
        catch { parts.push(part.text); }
      }
    }
    if (parts.length === 1) return parts[0];
    if (parts.length > 1)   return parts;
  }
  return raw;
}
