#!/usr/bin/env node
import { resolve } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { HyperagentClient } from "./hyperagent.js";
import { HYPERAGENT_MODELS } from "./models.js";

const defaultCookieFile = resolve(process.cwd(), "cookies.md");
const cookieFile = process.env.HYPERAGENT_COOKIES_FILE || defaultCookieFile;
const client = new HyperagentClient(cookieFile);

const server = new McpServer({
  name: "hyperagent-mcp",
  version: "0.1.0",
});

server.registerTool(
  "hyperagent_models",
  {
    title: "List Hyperagent models",
    description: "Lists the two Hyperagent models supported by this local bridge.",
    inputSchema: {},
  },
  async () => {
    const models = Object.values(HYPERAGENT_MODELS).map(({ settings, ...model }) => ({
      ...model,
      settings,
    }));
    return {
      content: [{ type: "text", text: JSON.stringify({ models }, null, 2) }],
      structuredContent: { models },
    };
  },
);

server.registerTool(
  "hyperagent_chat",
  {
    title: "Chat through Hyperagent",
    description:
      "Sends a prompt to Fable 5 or GPT-5.6 Sol through Hyperagent. Omit thread_id to create a thread; reuse the returned thread_id to continue it.",
    inputSchema: {
      model: z.enum(["fable-5", "gpt-5.6-sol"]).describe("Model alias"),
      prompt: z.string().min(1).describe("Prompt to send"),
      thread_id: z.string().min(1).optional().describe("Existing Hyperagent thread ID for continuation"),
      system_prompt: z.string().optional().describe("System prompt for a new thread, or an explicit update to an existing thread"),
      timeout_seconds: z.number().int().min(10).max(1800).optional().describe("Request timeout; default 600 seconds"),
    },
  },
  async ({ model, prompt, thread_id, system_prompt, timeout_seconds }) => {
    try {
      const result = await client.chat({
        model,
        prompt,
        ...(thread_id === undefined ? {} : { threadId: thread_id }),
        ...(system_prompt === undefined ? {} : { systemPrompt: system_prompt }),
        ...(timeout_seconds === undefined ? {} : { timeoutSeconds: timeout_seconds }),
      });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        structuredContent: result,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown Hyperagent error";
      return {
        isError: true,
        content: [{ type: "text", text: message }],
      };
    }
  },
);

const transport = new StdioServerTransport();
await server.connect(transport);
