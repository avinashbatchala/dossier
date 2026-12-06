import { prettifyError, toJSONSchema, type z } from "zod";

import type { AiProvider as AiProviderKind, Creativity } from "@/generated/prisma/enums";

import { logServerWarning } from "@/lib/log";
import type { TokenCount, UsageSink, UsageTask } from "@/lib/usage";
import { withoutNul } from "@/lib/without-nul";

import { AiError, toAiError } from "./errors";

// One interface for every AI provider (E6-1): a local model through Ollama or
// llama.cpp, LM Studio, any OpenAI-compatible server, Anthropic or Mistral.

type ChatMessage = { role: "user" | "assistant"; content: string };

/** How much a model that thinks before answering may think; its own default when unset. */
export type Effort = "low" | "medium" | "high";

export type CompletionRequest = {
  /** What's asking, for the Usage screen's tokens per task (#290). */
  task: UsageTask;
  system: string;
  messages: ChatMessage[];
  /** SET-3. A temperature where the model accepts one; prompts word it for the rest. */
  creativity?: Creativity;
  /** Where the model can be told; reading tasks don't need long thought. */
  effort?: Effort;
  /** Cancels the call, e.g. when the user leaves or cancels the job. */
  signal?: AbortSignal;
  maxTokens?: number;
};

export type JsonCompletionRequest<T> = CompletionRequest & {
  /** The shape the answer must have; the provider asks for it natively where it can. */
  schema: z.ZodType<T>;
  /** Names the schema for providers that want one, e.g. "extracted_posting". */
  schemaName?: string;
};

export interface AIProvider {
  readonly kind: AiProviderKind | "MOCK";
  /** The configured model, if any. */
  readonly model: string | null;
  /** The model's answer as text. */
  complete(request: CompletionRequest): Promise<string>;
  /** The model's answer as validated JSON. */
  complete<T>(request: JsonCompletionRequest<T>): Promise<T>;
  /** Models the server offers, for the model select in Settings (E6-3). */
  listModels(signal?: AbortSignal): Promise<string[]>;
  /** Sends a tiny prompt and reports how long the answer took (SET-2). */
  test(signal?: AbortSignal): Promise<{ model: string; latencyMs: number }>;
}

/** What a provider implementation gets for one call. */
export type ChatCall = {
  model: string;
  system: string;
  messages: ChatMessage[];
  /** Undefined when the provider shouldn't send one. */
  temperature?: number;
  effort?: Effort;
  /** A JSON schema request, when the task wants structured output. */
  json?: { schema: z.ZodType; name: string };
  maxTokens: number;
  signal: AbortSignal;
  /**
   * Takes the tokens of every answer the server sends, including ones asked
   * again or ending in an error, since each used tokens (#290).
   */
  used: (tokens: TokenCount) => void;
};

/** What one chat call got back; `cutOff` when the model hit its token limit mid-answer, `thought` when the server says the model thought first. */
export type ChatAnswer = { text: string; cutOff: boolean; thought?: boolean };

/** SET-3 creativity as a sampling temperature. */
const TEMPERATURES: Record<Creativity, number> = {
  FAITHFUL: 0.2,
  BALANCED: 0.6,
  EXPRESSIVE: 0.9,
};

const DEFAULT_MAX_TOKENS = 4096;

/**
 * Shared behaviour: timeouts, cancellation, error mapping, JSON validation.
 * Implementations only send one chat call and list models.
 */
export abstract class BaseProvider implements AIProvider {
  abstract readonly kind: AiProviderKind | "MOCK";

  constructor(
    readonly model: string | null,
    /** How long one call may take before it's abandoned. */
    protected readonly timeoutMs: number,
    /** Where each answer's tokens go; nowhere without one. */
    private readonly onUsage?: UsageSink,
  ) {}

  /** Sends one chat call and returns the answer, passing each answer's tokens to `call.used`. */
  protected abstract chat(call: ChatCall): Promise<ChatAnswer>;

  protected abstract fetchModels(signal: AbortSignal): Promise<string[]>;

  /** Whether this provider takes a temperature; Anthropic's current models don't. */
  protected acceptsTemperature(): boolean {
    return true;
  }

  complete(request: CompletionRequest): Promise<string>;
  complete<T>(request: JsonCompletionRequest<T>): Promise<T>;
  async complete<T>(request: CompletionRequest | JsonCompletionRequest<T>): Promise<string | T> {
    const model = this.requireModel();
    const schema = "schema" in request ? request.schema : undefined;
    const schemaName = ("schemaName" in request && request.schemaName) || "result";
    const used = (tokens: TokenCount) => this.onUsage?.({ task: request.task, provider: this.kind, model, ...tokens });
    const call = (messages: ChatMessage[]) =>
      this.guard(model, request.signal, (signal) =>
        this.chat({
          model,
          system: request.system,
          messages,
          temperature: request.creativity && this.acceptsTemperature() ? TEMPERATURES[request.creativity] : undefined,
          effort: request.effort,
          json: schema ? { schema, name: schemaName } : undefined,
          maxTokens: request.maxTokens ?? DEFAULT_MAX_TOKENS,
          signal,
          used,
        }),
      );

    const answer = await call(request.messages);
    // A NUL character in an answer can't be saved (public issue 127), wherever the answer goes.
    if (!schema) return withoutNul(answer.text);
    // Half a JSON answer can't be valid, and asking again only gets cut off again.
    if (answer.cutOff) throw AiError.of("cut-off");

    // E6-4: an answer that doesn't fit gets one more try, told what was wrong
    // and shown the schema, which a server that ignores it never passed on (#276).
    const first = validateJson(answer.text, schema);
    if (first.ok) return first.data;
    const retry = await call([
      ...request.messages,
      { role: "assistant", content: answer.text },
      {
        role: "user",
        content: `That answer didn't match the required JSON format:\n${first.problem}\nReply again with only the corrected JSON, nothing else, matching this JSON schema:\n${JSON.stringify(toJSONSchema(schema))}`,
      },
    ]);
    if (retry.cutOff) throw AiError.of("cut-off");
    const second = validateJson(retry.text, schema);
    if (second.ok) return second.data;
    // What didn't fit, for the server log: the schema's paths, never the answer (#276).
    logServerWarning("AI", `${model}'s answer didn't match the ${schemaName} schema twice: ${second.where}`);
    throw AiError.of("invalid-output", second.problem.split("\n", 1)[0]);
  }

  listModels(signal?: AbortSignal): Promise<string[]> {
    return this.guard(this.model ?? "", signal, (combined) => this.fetchModels(combined));
  }

  async test(signal?: AbortSignal): Promise<{ model: string; latencyMs: number }> {
    const model = this.requireModel();
    const started = performance.now();
    await this.complete({
      task: "connection-check",
      system: "You are a connection check. Answer with the single word OK.",
      messages: [{ role: "user", content: "Are you there?" }],
      maxTokens: 16,
      signal,
    });
    return { model, latencyMs: Math.round(performance.now() - started) };
  }

  private requireModel(): string {
    if (!this.model) throw AiError.config("Choose a model in Settings → AI provider first.");
    return this.model;
  }

  /** Runs `call` with the timeout and the caller's signal, mapping whatever it throws. */
  private async guard<R>(model: string, signal: AbortSignal | undefined, call: (signal: AbortSignal) => Promise<R>): Promise<R> {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      return await call(combined);
    } catch (error) {
      throw toAiError(error, { model, cancelled: signal?.aborted, timedOut: timeout.aborted });
    }
  }
}

/**
 * The JSON in a model's answer: the whole text, a fenced ```json block, or
 * the first complete object or array in it (small models like to add a
 * sentence around it). Throws a SyntaxError when there's none.
 */
export function extractJson(text: string): unknown {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    // Look further.
  }
  const fenced = /```(?:json)?([\s\S]*?)```/i.exec(trimmed);
  if (fenced) {
    try {
      return JSON.parse(fenced[1]);
    } catch {
      // Look further.
    }
  }
  const start = trimmed.search(/[{[]/);
  if (start >= 0) {
    const end = matchingBracket(trimmed, start);
    if (end > start) return JSON.parse(trimmed.slice(start, end + 1));
  }
  throw new SyntaxError("No JSON found in the answer.");
}

/** Where the object or array opening at `start` closes, skipping strings; -1 if it doesn't. */
function matchingBracket(text: string, start: number): number {
  const stack: string[] = [];
  let inString = false;
  for (let index = start; index < text.length; index++) {
    const char = text[index];
    if (inString) {
      if (char === "\\") index++;
      else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
    } else if (char === "{" || char === "[") {
      stack.push(char === "{" ? "}" : "]");
    } else if (char === "}" || char === "]") {
      if (stack.pop() !== char) return -1;
      if (stack.length === 0) return index;
    }
  }
  return -1;
}

/**
 * A refusal of a schema for structured output as too complex. Anthropic's API
 * caps union-typed and optional parameters and the compiled grammar's size, so
 * a whole profile's schema can be too much, there and on gateways in front of
 * it (#230). The refusals seen ("The compiled grammar is too large", "too many
 * parameters with union types") and documented ("Schema is too complex for
 * compilation"), and the documented limit on optional parameters, whose
 * wording we haven't seen.
 */
export const SCHEMA_REFUSED = /grammar is too large|parameters with union types|optional parameters|schema is too complex/i;

/** `system` with the answer's JSON schema spelled out, for a model that can't be sent it or does better seeing it. */
export function withJsonSchema(system: string, schema: z.ZodType): string {
  return `${system}\n\nReply with only a JSON object, no other text, that matches this JSON schema:\n${JSON.stringify(toJSONSchema(schema))}`;
}

const MAX_PROBLEM_LENGTH = 1_000;

/**
 * Parses and validates an answer, without NUL characters in its strings;
 * `problem` says what's wrong, in words a model can fix, and `where` which
 * parts of the schema, without any of the answer, for the server log.
 */
export function validateJson<T>(text: string, schema: z.ZodType<T>): { ok: true; data: T } | { ok: false; problem: string; where: string } {
  let value: unknown;
  try {
    value = extractJson(withoutNul(text));
  } catch {
    return { ok: false, problem: "The answer wasn't valid JSON.", where: "not JSON" };
  }
  const result = schema.safeParse(withoutNul(value));
  if (result.success) return { ok: true, data: result.data };
  const where = result.error.issues
    .slice(0, 5)
    .map((issue) => `${issue.code} at ${issue.path.join(".") || "the top"}`)
    .join(", ");
  return { ok: false, problem: prettifyError(result.error).slice(0, MAX_PROBLEM_LENGTH), where };
}
