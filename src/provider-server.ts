#!/usr/bin/env node
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { HyperagentClient } from "./hyperagent.js";
import { HYPERAGENT_MODELS, isHyperagentModelAlias } from "./models.js";
import {
  approximateTokens,
  parseHyperagentCompletion,
  prepareCompletion,
  type ChatCompletionsBody,
} from "./openai-compat.js";

const HOST = "127.0.0.1";
const PORT = Number.parseInt(process.env.HYPERAGENT_PROVIDER_PORT || "18457", 10);
const MAX_BODY_BYTES = 16 * 1024 * 1024;
const DEBUG_SHAPES = process.env.HYPERAGENT_PROVIDER_DEBUG === "1";
const cookieFile = process.env.HYPERAGENT_COOKIES_FILE || resolve(process.cwd(), "cookies.md");
const client = new HyperagentClient(cookieFile);

function json(response: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(data),
  });
  response.end(data);
}

function apiError(response: ServerResponse, status: number, message: string): void {
  json(response, status, { error: { message, type: "hyperagent_bridge_error", code: status } });
}

async function readBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw new Error("Request body is too large");
    chunks.push(buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function modelsResponse(): unknown {
  return {
    object: "list",
    data: Object.values(HYPERAGENT_MODELS).map((model) => ({
      id: model.alias,
      object: "model",
      created: 0,
      owned_by: "hyperagent",
    })),
  };
}

function writeSse(response: ServerResponse, value: unknown): void {
  response.write(`data: ${typeof value === "string" ? value : JSON.stringify(value)}\n\n`);
}

async function complete(body: ChatCompletionsBody, response: ServerResponse): Promise<void> {
  if (!isHyperagentModelAlias(body.model)) {
    apiError(response, 400, `Unsupported model: ${String(body.model)}`);
    return;
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    apiError(response, 400, "messages must be a non-empty array");
    return;
  }

  if (DEBUG_SHAPES) {
    const tools = Array.isArray(body.tools)
      ? body.tools.flatMap((tool) => tool?.type === "function" && tool.function?.name ? [tool.function.name] : [])
      : [];
    console.error(JSON.stringify({
      event: "completion_shape",
      model: body.model,
      roles: body.messages.map((message) => message.role),
      toolNames: tools,
      toolCount: tools.length,
      toolChoiceType: typeof body.tool_choice === "string" ? body.tool_choice : typeof body.tool_choice,
      stream: body.stream === true,
    }));
  }

  const prepared = prepareCompletion(body);
  const threadIds: string[] = [];
  try {
    const invoke = async (prompt: string) => {
      const result = await client.chat({
        model: body.model,
        prompt,
        systemPrompt: prepared.systemPrompt,
        timeoutSeconds: 1200,
      });
      threadIds.push(result.thread_id);
      return result;
    };

    let result = await invoke(prepared.prompt);
    let parsed = parseHyperagentCompletion(result.response, prepared.toolNameMap);
    const requiredSatisfied = () =>
      prepared.requiredTool === undefined
      || parsed.toolCalls.some((call) => call.function.name === prepared.requiredTool);

    if (!requiredSatisfied()) {
      const repairPrompt = [
        "Your previous attempt failed to emit the mandatory OpenCode transport tool call.",
        "Do not execute any Hyperagent tool and do not claim the task is complete.",
        `Return exactly one JSON object using this schema: {\"tool_calls\":[{\"name\":${JSON.stringify(prepared.requiredAdvertisedTool)},\"arguments\":{}}]}`,
        "Fill arguments according to the matching AVAILABLE_TOOLS schema in the system prompt.",
        "The arguments must fully implement the user's request.",
        `ORIGINAL_CONVERSATION=${prepared.prompt}`,
      ].join("\n");
      result = await invoke(repairPrompt);
      parsed = parseHyperagentCompletion(result.response, prepared.toolNameMap);
    }

    if (!requiredSatisfied()) {
      throw new Error(
        `Model did not emit the required OpenCode tool call (${prepared.requiredTool}); refusing to report a false success`,
      );
    }

    if (DEBUG_SHAPES) {
      console.error(JSON.stringify({
        event: "completion_result_shape",
        model: body.model,
        requiredTool: prepared.requiredTool ?? null,
        finishReason: parsed.finishReason,
        toolNames: parsed.toolCalls.map((call) => call.function.name),
        contentLength: parsed.content?.length ?? 0,
      }));
    }
    const id = `chatcmpl_${randomUUID().replaceAll("-", "")}`;
    const created = Math.floor(Date.now() / 1000);
    const promptTokens = approximateTokens(prepared.inputCharacters);
    const completionTokens = approximateTokens(result.response.length);
    const usage = {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    };

    if (!body.stream) {
      json(response, 200, {
        id,
        object: "chat.completion",
        created,
        model: body.model,
        choices: [{
          index: 0,
          message: {
            role: "assistant",
            content: parsed.content,
            ...(parsed.toolCalls.length > 0 ? { tool_calls: parsed.toolCalls } : {}),
          },
          finish_reason: parsed.finishReason,
        }],
        usage,
      });
      return;
    }

    response.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    writeSse(response, {
      id,
      object: "chat.completion.chunk",
      created,
      model: body.model,
      choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
    });
    if (parsed.toolCalls.length > 0) {
      writeSse(response, {
        id,
        object: "chat.completion.chunk",
        created,
        model: body.model,
        choices: [{ index: 0, delta: { tool_calls: parsed.toolCalls.map((call, index) => ({ index, ...call })) }, finish_reason: null }],
      });
    } else if (parsed.content) {
      writeSse(response, {
        id,
        object: "chat.completion.chunk",
        created,
        model: body.model,
        choices: [{ index: 0, delta: { content: parsed.content }, finish_reason: null }],
      });
    }
    writeSse(response, {
      id,
      object: "chat.completion.chunk",
      created,
      model: body.model,
      choices: [{ index: 0, delta: {}, finish_reason: parsed.finishReason }],
      usage,
    });
    writeSse(response, "[DONE]");
    response.end();
  } finally {
    for (const threadId of threadIds) {
      try {
        await client.deleteThread(threadId);
      } catch {
        // The completion has already succeeded; do not leak cleanup or authentication details.
      }
    }
  }
}

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url || "/", `http://${HOST}:${PORT}`);
    if (request.method === "GET" && url.pathname === "/health") {
      json(response, 200, { status: "ok", service: "hyperagent-openai-bridge" });
      return;
    }
    if (request.method === "GET" && url.pathname === "/v1/models") {
      json(response, 200, modelsResponse());
      return;
    }
    if (request.method === "POST" && url.pathname === "/v1/chat/completions") {
      const body = await readBody(request);
      if (typeof body !== "object" || body === null || Array.isArray(body)) {
        apiError(response, 400, "Request body must be a JSON object");
        return;
      }
      await complete(body as ChatCompletionsBody, response);
      return;
    }
    apiError(response, 404, "Not found");
  } catch (error) {
    if (!response.headersSent) {
      const message = error instanceof Error ? error.message : "Unknown bridge error";
      apiError(response, 502, message.slice(0, 500));
    } else {
      response.end();
    }
  }
});

server.listen(PORT, HOST, () => {
  console.error(`Hyperagent OpenAI-compatible provider listening on http://${HOST}:${PORT}/v1`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
