// Pool provider for the durable agent (gauntlet r2 client #9, 2026-12-07). The durable coding agent — the only agent with
// file tools — could talk only to this PC's Ollama, which was down, while fleet agents reached fraymus-home's qwen3:14b
// through the model pool. This provider sends the durable agent's native-tool chat through runOnPool (priority
// 'agent_run'), so the same machines answer it. The wire format is Ollama /api/chat with native tools, exactly what the
// local provider sends, so tool calls come back in the same shape.
//
// Privacy: the pool sends prompts only to private machines (model-pool.js refuses public hosts), but they are other
// machines. The service therefore never uses this provider for desktop, local-image, scheduled or local-only-marked
// conversations; it is chosen explicitly (provider:'pool') or as the fallback when local Ollama is unreachable.
//
// Prompt size: before each call the prompt is fitted (fleet/prompt-budget.js fitPrompt) to the largest context window
// among the machines that could take it right now (promptContext), leaving room for this call's reply. A prompt that
// still does not fit fails 'budget_context' instead of being cut from the front by Ollama.
import { ollamaSafeTools } from '../intelligence/tool-schema.js';
import { AgentError, fail } from './schema.js';
import { assertLocalModel } from './provider.js';
import { fitPrompt, promptBudget } from '../fleet/prompt-budget.js';
import { sanitizeOllamaContent, sanitizeDeep } from '../fraymus/intelligence/ollama-sanitize.js';
import { httpFetch } from '../intelligence/http-fetch.js';

// Time limits (gauntlet r5 app bench: qwen3:32b planning hit the fixed 240 s while the model was still loading, and the
// pool rested the machine). timeoutMs is the NORMAL limit of one call. The pool adds its load allowance
// (MODEL_POOL_LOAD_ALLOWANCE_MS, default 15 min) to the first call to a model that machine has not answered with
// recently, watches that machine while the model loads, and never marks it down for a model that is still loading.
// The default fetch is node:http: Node's fetch gives up waiting for headers after 300 s, and a non-streamed reply sends
// its headers only when it is complete.

export const POOL_DEFAULT_MODEL = 'pool:default';
const LABEL = 'agent-durable';

export function createPoolProvider({ runOnPool, promptContext, learnSpeed, fetchImpl = httpFetch, perCallMaxOutputTokens = 4096, timeoutMs = 240_000 } = {}) {
  if (typeof runOnPool !== 'function') fail('invalid_provider', 'The pool provider needs runOnPool');
  const poolModel = model => (!model || model === POOL_DEFAULT_MODEL ? null : model);
  const inspectModel = async model => {
    assertLocalModel(model);
    // The pool does not expose per-machine capability metadata; the machines it routes to run tool-capable chat models
    // (qwen3, llama3.1). A model that ignores tools simply answers in text.
    return { name: model, provider: 'pool', local: false, private: true, cloud: false, allowed: true, capabilities: ['completion', 'tools'], tools: true, vision: false, capabilityMetadataAvailable: false };
  };
  return {
    id: 'pool', local: false, private: true, minOutputTokens: 1,
    async listModels() { return []; },
    inspectModel,
    // format: 'json' and noThink: true (R10 P4, the app builder's plan call) go to the machine as Ollama's `format` and
    // `think: false`; the relay and the pool pass both on. Neither changes how tool calls or replies are read.
    async chat({ model, messages, tools = [], maxOutputTokens, signal, thinking, beforeRequest, estimatedInputTokens, format, noThink }) {
      if (thinking !== undefined) fail('thinking_local_only', 'Explicit thinking controls require local Ollama inference');
      await inspectModel(model);
      signal?.throwIfAborted();
      const context = typeof promptContext === 'function' ? await promptContext({ model: poolModel(model) }).catch(() => null) : null;
      // A per-call reply cap: the run's output budget is cumulative (an app milestone may write 40,000 tokens), but a
      // single call asking for all of it makes the pool judge every machine too slow. R10 P4: never more than half of the
      // model's context window either (a window of 2,048 tokens cannot take a 4,096-token reply).
      const windowCap = context?.ctx ? Math.max(256, Math.floor(context.ctx / 2)) : Infinity;
      const perCall = Math.max(1, Math.min(Number(maxOutputTokens) || perCallMaxOutputTokens, perCallMaxOutputTokens, windowCap));
      let sendMessages = messages, sendTools = tools, fit = null;
      if (context?.ctx) {
        const [first, ...rest] = messages;
        const system = first?.role === 'system' ? first : null;
        fit = fitPrompt({ parts: [{ id: 'rules', text: system ? String(system.content ?? '') : '' }], history: system ? rest : messages,
          tools: tools.map(t => t.function), selected: new Set(tools.map(t => t.function.name)), budgetTokens: promptBudget(context.ctx, perCall) });
        if (fit.overBudget) fail('budget_context', `The prompt (~${fit.afterTokens} tokens) does not fit the largest reachable pool context (${context.ctx} tokens) even after trimming`);
        if (fit.trimmed) {
          sendMessages = system ? fit.messages : fit.messages.slice(1);
          sendTools = fit.tools.map(fn => ({ type: 'function', function: fn }));
        }
      }
      const checked = beforeRequest?.({ inputTokens: estimatedInputTokens ?? Buffer.byteLength(JSON.stringify(sendMessages)) + Buffer.byteLength(JSON.stringify(sendTools)) + 512, maxOutputTokens: perCall, reservedCostUsd: 0, estimated: true });
      if (checked && typeof checked.then === 'function') await checked;
      signal?.throwIfAborted();
      const body = { messages: sendMessages, ...(sendTools.length ? { tools: ollamaSafeTools(sendTools) } : {}), ...(format ? { format } : {}), stream: false, options: { num_predict: perCall, temperature: 0.2 } };
      const promptChars = JSON.stringify(sendMessages).length + (sendTools.length ? JSON.stringify(sendTools).length : 0);
      let answered;
      try {
        answered = await runOnPool({ model: poolModel(model), priority: 'agent_run', label: LABEL, timeoutMs, promptChars, maxTokens: perCall },
          async ({ url, model: chosen, think, timeoutMs: limit, keepAlive, name, ctx, signal: watched }) => {
            if (signal?.aborted) throw Object.assign(new Error('cancelled'), { started: true });
            const deadline = AbortSignal.timeout(limit), combined = AbortSignal.any([deadline, ...(signal ? [signal] : []), ...(watched ? [watched] : [])]);
            const response = await fetchImpl(`${url}/api/chat`, { method: 'POST', redirect: 'error', signal: combined, headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ ...body, model: chosen, options: { ...body.options, ...(ctx ? { num_ctx: ctx } : {}) }, ...(think === false || noThink ? { think: false } : {}), ...(keepAlive ? { keep_alive: keepAlive } : {}) }) });
            if (!response.ok) throw new Error(`Ollama ${response.status}: ${String(await response.text().catch(() => '')).slice(0, 200)}`);
            let data;
            try { data = await response.json(); } catch (error) { throw Object.assign(new Error(`invalid reply: ${error.message}`), { started: true }); }
            try { learnSpeed?.(name, chosen, LABEL, data); } catch { /* speed learning is advisory */ }
            return { data, host: name, model: chosen };
          });
      } catch (error) {
        if (signal?.aborted) throw signal.reason;
        if (error instanceof AgentError) throw error;
        throw new AgentError('provider_unavailable', `Model pool could not answer: ${String(error?.message || error).slice(0, 300)}`);
      }
      const { data, host, model: used } = answered || {};
      if (!data || typeof data !== 'object') fail('provider_invalid_response', 'Model pool returned no reply');
      if (data.error) fail('provider_error', String(data.error).slice(0, 300));
      if (!data.message || typeof data.message.content !== 'string' || (data.message.tool_calls !== undefined && !Array.isArray(data.message.tool_calls))) fail('provider_invalid_response', 'Model pool returned an invalid chat message');
      if (data.done !== true) fail('provider_incomplete', 'Model pool reply was incomplete');
      if (![data.prompt_eval_count, data.eval_count].every(n => Number.isSafeInteger(n) && n >= 0)) fail('usage_unavailable', 'Model pool reply did not report token usage; run stopped');
      return {
        message: { role: 'assistant', content: sanitizeOllamaContent(data.message.content), ...(data.message.tool_calls ? { tool_calls: sanitizeDeep(data.message.tool_calls) } : {}) },
        usage: { inputTokens: data.prompt_eval_count, outputTokens: data.eval_count, costUsd: 0 },
        finishReason: data.done_reason || 'stop',
        pool: { host, model: used, ...(fit?.trimmed ? { trimmed: fit.dropped } : {}) },
      };
    },
  };
}
