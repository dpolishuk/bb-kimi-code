// Bounded local OpenAI-compatible model double for the live progress tests
// (kimi-live.progress.test.ts). It speaks just enough of the Chat Completions
// streaming protocol (SSE) to drive the REAL Kimi engine through failure,
// retry and tool-call scenarios over the real ACP wire, without touching the
// managed Kimi account: the isolated KIMI_CODE_HOME config points the
// `openai`-type provider at this server with a fake api_key.
//
// The double is scripted per scenario with a queue of steps; each POST to
// /v1/chat/completions pops the next step (the last step repeats when the
// queue runs out, so an unexpected extra request — e.g. a title generation —
// still gets a well-formed answer). Every request is journaled so tests can
// count how many model requests a turn actually made.
//
// Step shapes:
//   { kind: "httpError", status: 503, message: "...", retryAfterSeconds: 1 }
//   { kind: "text", text: "Recovered." }
//   { kind: "toolCall", name: "Bash", arguments: { command: "..." } }
//     — streams the tool call with the arguments split into two deltas to
//     mimic real argument streaming; the FOLLOWING request (the one carrying
//     the tool result) pops the next queued step.

import { createServer } from "node:http";

export interface DoubleStep {
  kind: "httpError" | "text" | "toolCall";
  status?: number;
  message?: string;
  retryAfterSeconds?: number;
  text?: string;
  name?: string;
  arguments?: Record<string, unknown>;
  id?: string;
}

export interface RecordedRequest {
  id: string;
  body: unknown;
  at: number;
}

function sseChunk(id: string, model: string, delta: unknown, finishReason: string | null): string {
  return `data: ${JSON.stringify({
    id,
    object: "chat.completion.chunk",
    created: 1,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })}\n\n`;
}

function sseUsage(id: string, model: string): string {
  return `data: ${JSON.stringify({
    id,
    object: "chat.completion.chunk",
    created: 1,
    model,
    choices: [],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  })}\n\n`;
}

export async function startModelDouble(script: DoubleStep[]) {
  const queue = [...script];
  const requests: RecordedRequest[] = [];
  let nextId = 0;

  function nextStep(): DoubleStep {
    if (queue.length > 1) {
      return queue.shift() ?? { kind: "text", text: "done" };
    }
    return queue[0] ?? { kind: "text", text: "done" };
  }

  const server = createServer((req, res) => {
    if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "unknown endpoint" } }));
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      let parsed: { model?: unknown };
      try {
        parsed = JSON.parse(body) as { model?: unknown };
      } catch {
        parsed = {};
      }
      nextId += 1;
      const id = `chatcmpl-double-${nextId}`;
      const model = typeof parsed.model === "string" ? parsed.model : "test-model";
      requests.push({ id, body: parsed, at: Date.now() });
      const step = nextStep();

      if (step.kind === "httpError") {
        const headers: Record<string, string> = { "content-type": "application/json" };
        if (step.retryAfterSeconds !== undefined) {
          headers["retry-after"] = String(step.retryAfterSeconds);
        }
        res.writeHead(step.status ?? 503, headers);
        res.end(
          JSON.stringify({
            error: {
              message: step.message ?? "The example service is not ready yet.",
              type: "server_error",
              code: "service_unavailable",
            },
          }),
        );
        return;
      }

      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      if (step.kind === "toolCall") {
        const args = JSON.stringify(step.arguments ?? {});
        const splitAt = Math.max(1, Math.floor(args.length / 2));
        res.write(
          sseChunk(id, model, {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: step.id ?? `call_double_${nextId}`,
                type: "function",
                function: { name: step.name ?? "Bash", arguments: args.slice(0, splitAt) },
              },
            ],
          }, null),
        );
        res.write(
          sseChunk(id, model, {
            tool_calls: [{ index: 0, function: { arguments: args.slice(splitAt) } }],
          }, null),
        );
        res.write(sseChunk(id, model, {}, "tool_calls"));
        res.write(sseUsage(id, model));
        res.end("data: [DONE]\n\n");
        return;
      }
      res.write(sseChunk(id, model, { role: "assistant", content: step.text ?? "done" }, null));
      res.write(sseChunk(id, model, {}, "stop"));
      res.write(sseUsage(id, model));
      res.end("data: [DONE]\n\n");
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose())),
  };
}

// The isolated KIMI_CODE_HOME config for a run against the double: an
// `openai`-type provider with a fake key, bounded attempts so failure
// scenarios settle quickly, and no thinking/secondary-model extras.
// max_attempts_per_step is the total-attempt limit including the first try
// (loop_control.max_retries_per_step was renamed to it in kimi 0.32.0).
export function doubleKimiConfig(baseUrl: string, { maxAttemptsPerStep = 3 }: { maxAttemptsPerStep?: number } = {}): string {
  return `default_plan_mode = false
default_model = "fake/test"

[loop_control]
max_attempts_per_step = ${maxAttemptsPerStep}

[providers.fake]
type = "openai"
base_url = "${baseUrl}"
api_key = "fake-double-key"

[models."fake/test"]
provider = "fake"
model = "test-model"
max_context_size = 128000
capabilities = [ "tool_use" ]
`;
}
