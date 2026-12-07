import { fail } from './schema.js';

export const DEFAULT_AGENT_BUDGET = Object.freeze({ maxSteps: 8, maxToolCalls: 12, maxInputTokens: 16384,
  maxOutputTokens: 2048, maxTotalTokens: 24000, maxDurationMs: 180000, maxToolResultChars: 12000,
  maxOutputChars: 32000, maxCostUsd: 0 });
export const DEFAULT_TASK_BUDGET = Object.freeze({ ...DEFAULT_AGENT_BUDGET, maxDurationMs: 300000 });
export const AGENT_BUDGET_LIMITS = Object.freeze(Object.fromEntries(Object.entries({ maxSteps: [1, 32],
  maxToolCalls: [0, 32], maxInputTokens: [1024, 32768], maxOutputTokens: [1, 8192],
  maxTotalTokens: [1, 200000], maxDurationMs: [100, 600000], maxToolResultChars: [256, 32000],
  maxOutputChars: [1, 128000], maxCostUsd: [0, 100] }).map(([key, range]) => [key, Object.freeze(range)])));

// The 'app' profile: one milestone of an app build (gauntlet r2 client #9, 2026-12-07). The default caps — 32 tool calls,
// 8,192 cumulative output tokens, 10 minutes — stop a run after about 600 lines, well short of one scaffold milestone.
// Input stays near the largest pool context (home qwen3:14b, 12,288 tokens ≈ 44,000 of the service's byte estimate);
// the service compacts the current turn's earlier writes instead of failing when an app run outgrows it.
export const APP_AGENT_BUDGET = Object.freeze({ maxSteps: 48, maxToolCalls: 64, maxInputTokens: 40000,
  maxOutputTokens: 48000, maxTotalTokens: 2000000, maxDurationMs: 1800000, maxToolResultChars: 12000,
  maxOutputChars: 64000, maxCostUsd: 0 });
export const APP_BUDGET_LIMITS = Object.freeze(Object.fromEntries(Object.entries({ maxSteps: [1, 64],
  maxToolCalls: [0, 96], maxInputTokens: [1024, 65536], maxOutputTokens: [1, 65536],
  maxTotalTokens: [1, 4000000], maxDurationMs: [100, 3600000], maxToolResultChars: [256, 32000],
  maxOutputChars: [1, 128000], maxCostUsd: [0, 100] }).map(([key, range]) => [key, Object.freeze(range)])));
export const BUDGET_PROFILES = Object.freeze({
  default: Object.freeze({ defaults: DEFAULT_AGENT_BUDGET, limits: AGENT_BUDGET_LIMITS }),
  app: Object.freeze({ defaults: APP_AGENT_BUDGET, limits: APP_BUDGET_LIMITS }),
});

export function normalizeAgentBudget(input, { defaults, localOnly = false, profile = 'default' } = {}) {
  if (!Object.hasOwn(BUDGET_PROFILES, profile)) fail('invalid_budget', 'Unknown budget profile');
  const chosen = BUDGET_PROFILES[profile], limits = chosen.limits;
  if (input !== undefined && (!input || typeof input !== 'object' || Array.isArray(input))) fail('invalid_budget', 'budget must be an object');
  const budget = { ...(defaults ?? chosen.defaults) };
  for (const [key, value] of Object.entries(input || {})) {
    const range = Object.hasOwn(limits, key) ? limits[key] : null;
    if (!range || !Number.isFinite(value) || (key !== 'maxCostUsd' && !Number.isInteger(value)) || value < range[0] || value > range[1]) fail('invalid_budget', `Invalid budget.${key}`);
    budget[key] = value;
  }
  if (localOnly && budget.maxCostUsd !== 0) fail('invalid_budget', 'Local scheduled tasks require maxCostUsd:0');
  return budget;
}
