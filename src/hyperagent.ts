import { readCookieHeader } from "./cookies.js";
import {
  HYPERAGENT_MODELS,
  type HyperagentModelAlias,
} from "./models.js";

const BASE_URL = "https://hyperagent.com";
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const ASSISTANT_POLL_TIMEOUT_MS = 30_000;

type JsonObject = Record<string, unknown>;

interface Thread extends JsonObject {
  id: string;
  modelId?: string | null;
  runtimeId?: string | null;
  sessionId?: string | null;
  systemPrompt?: string | null;
}

interface Message extends JsonObject {
  id?: string;
  role?: string;
  content?: string | null;
  contentBlocks?: string | null;
  createdAt?: string;
}

interface MessagePage extends JsonObject {
  messages?: Message[];
}

export interface ChatInput {
  model: HyperagentModelAlias;
  prompt: string;
  threadId?: string;
  systemPrompt?: string;
  timeoutSeconds?: number;
}

export interface ChatResult extends Record<string, unknown> {
  thread_id: string;
  created_thread: boolean;
  model: HyperagentModelAlias;
  model_id: string;
  response: string;
}

export class HyperagentError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "HyperagentError";
  }
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asThread(value: unknown): Thread {
  if (isObject(value) && typeof value.id === "string") return value as Thread;
  if (isObject(value) && isObject(value.thread) && typeof value.thread.id === "string") {
    return value.thread as Thread;
  }
  if (isObject(value) && isObject(value.data) && typeof value.data.id === "string") {
    return value.data as Thread;
  }
  throw new HyperagentError("Hyperagent returned an invalid thread response");
}

function newestAssistant(page: MessagePage, excludedIds: Set<string | undefined>): Message | undefined {
  return (page.messages ?? [])
    .filter((message) => message.role === "assistant" && !excludedIds.has(message.id))
    .sort((a, b) => String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? "")))
    .at(-1);
}

function extractText(message: Message): string {
  if (typeof message.content === "string" && message.content.length > 0) {
    return message.content;
  }
  if (typeof message.contentBlocks === "string" && message.contentBlocks.length > 0) {
    try {
      const value: unknown = JSON.parse(message.contentBlocks);
      const text: string[] = [];
      const visit = (node: unknown): void => {
        if (Array.isArray(node)) {
          node.forEach(visit);
        } else if (isObject(node)) {
          if (typeof node.text === "string") text.push(node.text);
          else if (typeof node.content === "string") text.push(node.content);
          else Object.values(node).forEach(visit);
        }
      };
      visit(value);
      if (text.length > 0) return text.join("");
    } catch {
      // The ordinary message content remains the preferred representation.
    }
  }
  throw new HyperagentError("Hyperagent assistant message did not contain text");
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export class HyperagentClient {
  constructor(
    private readonly cookieFile: string,
    private readonly fetchImplementation: typeof fetch = fetch,
  ) {}

  private async request(
    path: string,
    init: RequestInit = {},
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  ): Promise<Response> {
    const cookie = await readCookieHeader(this.cookieFile);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await this.fetchImplementation(`${BASE_URL}${path}`, {
        ...init,
        redirect: "error",
        headers: {
          Accept: "application/json",
          "User-Agent": "hyperagent-mcp/0.1",
          Cookie: cookie,
          ...(init.body === undefined ? {} : { "Content-Type": "application/json" }),
          ...init.headers,
        },
        signal: controller.signal,
      });
      if (response.ok) return response;

      if (response.status === 401 || response.status === 403) {
        throw new HyperagentError(
          "Hyperagent session is not authorized; refresh cookies.md from an active browser session",
          response.status,
        );
      }

      let detail = "";
      try {
        const body: unknown = await response.json();
        if (isObject(body) && typeof body.error === "string") detail = `: ${body.error.slice(0, 500)}`;
      } catch {
        // Do not copy arbitrary response bodies into logs or MCP errors.
      }
      throw new HyperagentError(`Hyperagent request failed (${response.status})${detail}`, response.status);
    } catch (error) {
      if (error instanceof HyperagentError) throw error;
      if (error instanceof Error && error.name === "AbortError") {
        throw new HyperagentError("Hyperagent request timed out");
      }
      throw new HyperagentError(
        `Hyperagent request failed: ${error instanceof Error ? error.message : "unknown network error"}`,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private async json<T>(path: string, init: RequestInit = {}, timeoutMs?: number): Promise<T> {
    const response = await this.request(path, init, timeoutMs);
    return (await response.json()) as T;
  }

  private async createThread(): Promise<Thread> {
    const value = await this.json<unknown>("/api/threads", {
      method: "POST",
      body: JSON.stringify({ source: "web.new_thread" }),
    });
    return asThread(value);
  }

  private getThread(threadId: string): Promise<Thread> {
    return this.json<Thread>(`/api/threads/${encodeURIComponent(threadId)}`);
  }

  private getMessages(threadId: string): Promise<MessagePage> {
    return this.json<MessagePage>(`/api/threads/${encodeURIComponent(threadId)}/messages?limit=50`);
  }

  private async patchThread(threadId: string, fields: JsonObject): Promise<void> {
    await this.request(`/api/threads/${encodeURIComponent(threadId)}`, {
      method: "PATCH",
      body: JSON.stringify(fields),
    });
  }

  async deleteThread(threadId: string): Promise<void> {
    await this.request(`/api/threads/${encodeURIComponent(threadId)}`, { method: "DELETE" });
  }

  private async consumeChat(
    thread: Thread,
    prompt: string,
    timeoutMs: number,
  ): Promise<void> {
    const response = await this.request(
      `/api/threads/${encodeURIComponent(thread.id)}/chat`,
      {
        method: "POST",
        headers: { Accept: "text/event-stream" },
        body: JSON.stringify({
          sessionId: thread.sessionId ?? null,
          content: prompt,
          debug: false,
          enabledIntegrations: [],
          integrationMode: "disabled",
          globalTablesEnabled: false,
        }),
      },
      timeoutMs,
    );

    if (!response.body) throw new HyperagentError("Hyperagent returned an empty event stream");
    const reader = response.body.getReader();
    try {
      while (!(await reader.read()).done) {
        // Completion is persisted by Hyperagent; message retrieval below is the stable API boundary.
      }
    } finally {
      reader.releaseLock();
    }
  }

  async chat(input: ChatInput): Promise<ChatResult> {
    const model = HYPERAGENT_MODELS[input.model];
    const createdThread = input.threadId === undefined;
    let thread = createdThread ? await this.createThread() : await this.getThread(input.threadId!);

    try {
      if (createdThread) {
        await this.patchThread(thread.id, {
          modelId: model.modelId,
          runtimeId: model.runtimeId,
          ...model.settings,
          ...(input.systemPrompt === undefined ? {} : { systemPrompt: input.systemPrompt }),
        });
        thread = await this.getThread(thread.id);
      } else {
        if (thread.modelId !== model.modelId || thread.runtimeId !== model.runtimeId) {
          throw new HyperagentError(
            `Thread ${thread.id} uses a different model/runtime; continue it with its original model`,
          );
        }
        if (input.systemPrompt !== undefined && input.systemPrompt !== thread.systemPrompt) {
          await this.patchThread(thread.id, { systemPrompt: input.systemPrompt });
          thread = await this.getThread(thread.id);
        }
      }

      if (thread.modelId !== model.modelId || thread.runtimeId !== model.runtimeId) {
        throw new HyperagentError("Hyperagent did not apply the requested model/runtime");
      }

      const before = await this.getMessages(thread.id);
      const previousAssistantIds = new Set(
        (before.messages ?? []).filter((message) => message.role === "assistant").map((message) => message.id),
      );

      const timeoutMs = Math.round((input.timeoutSeconds ?? 600) * 1000);
      await this.consumeChat(thread, input.prompt, timeoutMs);

      const deadline = Date.now() + ASSISTANT_POLL_TIMEOUT_MS;
      let assistant: Message | undefined;
      while (Date.now() < deadline) {
        assistant = newestAssistant(await this.getMessages(thread.id), previousAssistantIds);
        if (assistant) break;
        await delay(500);
      }
      if (!assistant) throw new HyperagentError("Hyperagent completed without a new assistant message");

      return {
        thread_id: thread.id,
        created_thread: createdThread,
        model: input.model,
        model_id: model.modelId,
        response: extractText(assistant),
      };
    } catch (error) {
      if (createdThread) {
        try {
          await this.deleteThread(thread.id);
        } catch {
          // Preserve the original error; never include authentication material in cleanup output.
        }
      }
      throw error;
    }
  }
}
