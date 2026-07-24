import { randomUUID } from "node:crypto";
import type { HyperagentModelAlias } from "./models.js";

type JsonObject = Record<string, unknown>;

export interface OpenAIMessage extends JsonObject {
  role: string;
  content?: unknown;
  name?: string;
  tool_call_id?: string;
  tool_calls?: unknown;
}

export interface OpenAITool extends JsonObject {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters?: unknown;
  };
}

export interface ChatCompletionsBody extends JsonObject {
  model: HyperagentModelAlias;
  messages: OpenAIMessage[];
  tools?: OpenAITool[];
  tool_choice?: unknown;
  stream?: boolean;
  stream_options?: JsonObject;
}

export interface PreparedCompletion {
  systemPrompt: string;
  prompt: string;
  offeredToolNames: Set<string>;
  toolNameMap: Record<string, string>;
  requiredTool?: string;
  requiredAdvertisedTool?: string;
  inputCharacters: number;
}

export interface ParsedCompletion {
  content: string | null;
  toolCalls: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
  finishReason: "stop" | "tool_calls";
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (content === null || content === undefined) return "";
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (!isObject(part)) return JSON.stringify(part);
        if (typeof part.text === "string") return part.text;
        if (typeof part.content === "string") return part.content;
        if (part.type === "image_url" || part.type === "image") return "[image input is not supported by this bridge]";
        return JSON.stringify(part);
      })
      .join("\n");
  }
  return JSON.stringify(content);
}

function serializeMessage(message: OpenAIMessage): string {
  const label = message.name ? `${message.role.toUpperCase()} (${message.name})` : message.role.toUpperCase();
  const lines = [`<message role=${JSON.stringify(message.role)}>`];
  if (message.tool_call_id) lines.push(`tool_call_id: ${message.tool_call_id}`);
  if (message.tool_calls !== undefined) lines.push(`tool_calls: ${JSON.stringify(message.tool_calls)}`);
  const content = contentToText(message.content);
  if (content) lines.push(content);
  lines.push(`</message>`);
  return `${label}\n${lines.join("\n")}`;
}

function selectedToolName(toolChoice: unknown): string | undefined {
  if (!isObject(toolChoice)) return undefined;
  if (isObject(toolChoice.function) && typeof toolChoice.function.name === "string") {
    return toolChoice.function.name;
  }
  return undefined;
}

function inferredRequiredTool(
  body: ChatCompletionsBody,
  offeredToolNames: Set<string>,
): string | undefined {
  let lastUserIndex = -1;
  for (let index = body.messages.length - 1; index >= 0; index -= 1) {
    if (body.messages[index].role === "user") {
      lastUserIndex = index;
      break;
    }
  }
  if (lastUserIndex < 0) return undefined;

  // Do not force the same operation again after OpenCode has returned a local
  // tool result for the latest user request.
  if (body.messages.slice(lastUserIndex + 1).some((message) => message.role === "tool")) {
    return undefined;
  }

  const request = contentToText(body.messages[lastUserIndex].content);
  const pick = (...names: string[]): string | undefined =>
    names.find((name) => offeredToolNames.has(name));

  const createsFile =
    /(?:создай|создать|создайте|сделай|сделать|запиши|записать)[\s\S]{0,200}(?:файл|[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,12})/i.test(request)
    || /\b(?:create|write|make)\b[\s\S]{0,200}(?:\bfile\b|[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,12})/i.test(request);
  if (createsFile) return pick("write", "edit", "bash", "exec_command");

  const editsFile =
    /(?:измени|изменить|отредактируй|редактируй|обнови)[\s\S]{0,200}(?:файл|[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,12})/i.test(request)
    || /\b(?:edit|modify|update)\b[\s\S]{0,200}(?:\bfile\b|[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,12})/i.test(request);
  if (editsFile) return pick("edit", "write", "bash", "exec_command");

  const asksForWorkingDirectory =
    /\b(?:pwd|cwd|current\s+directory|working\s+directory|which\s+directory|where\s+are\s+you)\b/i.test(request)
    || /(?:директор|текущ\w*\s+папк|рабоч\w*\s+папк|где\s+(?:ты|вы)\s+наход)/i.test(request);
  if (asksForWorkingDirectory) return pick("bash", "exec_command", "shell", "terminal");

  const readsFile =
    /(?:прочитай|покажи|открой|содержим)[\s\S]{0,200}(?:файл|[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,12})/i.test(request)
    || /\b(?:read|show|open)\b[\s\S]{0,200}(?:\bfile\b|[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,12})/i.test(request);
  if (readsFile) return pick("read", "bash", "exec_command");

  return undefined;
}

export function prepareCompletion(body: ChatCompletionsBody): PreparedCompletion {
  const systemMessages = body.messages
    .filter((message) => message.role === "system" || message.role === "developer")
    .map((message) => contentToText(message.content))
    .filter(Boolean);
  const conversation = body.messages
    .filter((message) => message.role !== "system" && message.role !== "developer")
    .map(serializeMessage)
    .join("\n\n");

  const toolsEnabled = body.tool_choice !== "none" && Array.isArray(body.tools) && body.tools.length > 0;
  const tools = toolsEnabled ? body.tools!.filter((tool) => tool.type === "function" && tool.function?.name) : [];
  const offeredToolNames = new Set(tools.map((tool) => tool.function.name));
  const actualToAdvertised = new Map<string, string>();
  const toolNameMap: Record<string, string> = {};
  const toolDefinitions = tools.map((tool, index) => {
    const actualName = tool.function.name;
    const safeName = actualName.replace(/[^A-Za-z0-9_-]/g, "_");
    const advertisedName = `opencode_local_${safeName}_${index}`;
    actualToAdvertised.set(actualName, advertisedName);
    toolNameMap[advertisedName] = actualName;
    // Accept the real name as a defensive fallback, but never advertise it to
    // Hyperagent where it could collide with an internal sandbox tool.
    toolNameMap[actualName] = actualName;
    return {
      name: advertisedName,
      description: tool.function.description ?? "",
      parameters: tool.function.parameters ?? { type: "object", properties: {} },
    };
  });
  const forcedActualTool = selectedToolName(body.tool_choice) ?? inferredRequiredTool(body, offeredToolNames);
  const forcedTool = forcedActualTool ? actualToAdvertised.get(forcedActualTool) : undefined;

  const protocol = tools.length > 0
    ? [
        "You are the model behind an OpenAI-compatible coding-agent transport.",
        "The user's computer, working directory, files, repositories, processes, and shell are accessible ONLY through AVAILABLE_TOOLS below.",
        "Your Hyperagent runtime sandbox (including /agent/workspace) is an internal transport implementation detail. It is NOT the user's computer. Never mention it as the user's location and never use its files or command results to answer about the user's environment.",
        "Do not use Hyperagent integrations, internal shell commands, internal filesystem access, or hidden tools. You may only request tools from AVAILABLE_TOOLS below.",
        "For any request about the current directory, local files, repository state, commands, processes, or the user's machine, you MUST request an appropriate AVAILABLE_TOOL before answering, even if you believe you already know the answer.",
        "After an OpenCode tool result appears in the conversation, use that result as authoritative and answer the user from it.",
        "Advertised tool names beginning with opencode_local_ are transport tokens, not Hyperagent tools. Never try to execute them inside Hyperagent; emit them only inside the required JSON tool_calls object so OpenCode can execute them on the user's computer.",
        "Never claim that a file was created, edited, read, or verified unless the conversation contains a successful OpenCode tool result proving it. If a tool result reports an error, correct the call or clearly report the failure.",
        "Return exactly one JSON object and no Markdown fences.",
        'For a normal answer use: {"content":"your answer"}.',
        'To request tools use: {"tool_calls":[{"name":"tool name","arguments":{}}]}.',
        "Tool arguments must satisfy the supplied JSON schema. Multiple tool calls are allowed.",
        forcedTool ? `You must call the tool named ${JSON.stringify(forcedTool)}.` : "Call a tool only when it is needed.",
        `AVAILABLE_TOOLS=${JSON.stringify(toolDefinitions)}`,
      ].join("\n")
    : [
        "You are the model behind an OpenAI-compatible transport.",
        "Return exactly one JSON object and no Markdown fences.",
        'Use this schema: {"content":"your answer"}.',
      ].join("\n");

  const systemPrompt = [...systemMessages, protocol].join("\n\n---\n\n");
  const prompt = conversation || "<message role=\"user\"></message>";
  return {
    systemPrompt,
    prompt,
    offeredToolNames,
    toolNameMap,
    ...(forcedActualTool === undefined ? {} : { requiredTool: forcedActualTool }),
    ...(forcedTool === undefined ? {} : { requiredAdvertisedTool: forcedTool }),
    inputCharacters: systemPrompt.length + prompt.length,
  };
}

function unwrapJson(text: string): unknown {
  const trimmed = text.trim();
  const unfenced = trimmed.startsWith("```")
    ? trimmed.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "")
    : trimmed;
  try {
    return JSON.parse(unfenced);
  } catch {
    const start = unfenced.indexOf("{");
    const end = unfenced.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(unfenced.slice(start, end + 1));
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
}

export function parseHyperagentCompletion(
  text: string,
  toolNameMap: Readonly<Record<string, string>>,
): ParsedCompletion {
  const value = unwrapJson(text);
  if (isObject(value) && Array.isArray(value.tool_calls) && value.tool_calls.length > 0) {
    const toolCalls = value.tool_calls.flatMap((candidate) => {
      if (!isObject(candidate)) return [];
      const nested = isObject(candidate.function) ? candidate.function : candidate;
      const name = typeof nested.name === "string" ? nested.name : undefined;
      const actualName = name ? toolNameMap[name] : undefined;
      if (!actualName) return [];
      const rawArguments = nested.arguments ?? {};
      const args = typeof rawArguments === "string" ? rawArguments : JSON.stringify(rawArguments);
      return [{
        id: `call_${randomUUID().replaceAll("-", "")}`,
        type: "function" as const,
        function: { name: actualName, arguments: args },
      }];
    });
    if (toolCalls.length > 0) {
      return { content: null, toolCalls, finishReason: "tool_calls" };
    }
  }
  if (isObject(value) && typeof value.content === "string") {
    return { content: value.content, toolCalls: [], finishReason: "stop" };
  }
  return { content: text, toolCalls: [], finishReason: "stop" };
}

export function approximateTokens(characters: number): number {
  return Math.max(1, Math.ceil(characters / 4));
}
