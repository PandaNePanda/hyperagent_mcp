export const HYPERAGENT_MODELS = {
  "fable-5": {
    alias: "fable-5",
    name: "Fable 5",
    modelId: "claude-fable-5",
    runtimeId: "claude-agents-sdk",
    contextTokens: 1_000_000,
    maxOutputTokens: 128_000,
    settings: {
      effort: "max",
      maxThinkingTokens: 32_000,
    },
  },
  "gpt-5.6-sol": {
    alias: "gpt-5.6-sol",
    name: "GPT 5.6 Sol",
    modelId: "openai/gpt-5.6-sol",
    runtimeId: "langchain-deepagents",
    contextTokens: 950_000,
    maxOutputTokens: 128_000,
    settings: {
      effort: "max",
    },
  },
} as const;

export type HyperagentModelAlias = keyof typeof HYPERAGENT_MODELS;

export function isHyperagentModelAlias(value: string): value is HyperagentModelAlias {
  return Object.prototype.hasOwnProperty.call(HYPERAGENT_MODELS, value);
}
