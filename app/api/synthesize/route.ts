import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createGroq } from "@ai-sdk/groq";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { generateObject } from "ai";
import { z } from "zod";
import { CustomEndpointDisabledError, summarize } from "@/lib/synthesizers/results";

export const maxDuration = 300;

const requestSchema = z.object({
  format: z.enum(["alpaca", "sharegpt"]).default("alpaca"),
  chunks: z.array(z.object({
    id: z.string().min(1).max(200),
    sourceName: z.string().min(1).max(500),
    text: z.string().min(1).max(100_000),
  })).min(1).max(3),
});
const providerSchema = z.enum(["google", "groq", "openrouter", "openai", "anthropic", "custom"]);

const resultSchema = z.object({
  pairs: z.array(z.object({
    instruction: z.string().min(1),
    input: z.string(),
    output: z.string().min(1),
  })).min(2).max(3),
});

function getModel(providerName: string, modelId: string, apiKey: string, baseUrl: string) {
  switch (providerName) {
    case "google":
      return createGoogleGenerativeAI({ apiKey })(modelId);
    case "groq":
      return createGroq({ apiKey })(modelId);
    case "openrouter":
      return createOpenAI({ apiKey, baseURL: "https://openrouter.ai/api/v1" }).chat(modelId);
    case "openai":
      return createOpenAI({ apiKey }).chat(modelId);
    case "anthropic":
      return createAnthropic({ apiKey })(modelId);
    case "custom":
      // A server-side fetch to a user-supplied URL allows SSRF, so this is opt-in for self-hosting.
      if (process.env.ALLOW_CUSTOM_BASE_URL !== "true") {
        throw new CustomEndpointDisabledError();
      }
      if (!baseUrl || baseUrl.length > 2048 || !URL.canParse(baseUrl)) {
        throw new Error("A valid custom provider base URL is required.");
      }
      if (!["http:", "https:"].includes(new URL(baseUrl).protocol)) {
        throw new Error("Custom endpoints must use HTTP or HTTPS.");
      }
      return createOpenAICompatible({
        name: "custom",
        baseURL: baseUrl.replace(/\/+$/, ""),
        apiKey,
      }).chatModel(modelId);
    default:
      throw new Error("Unsupported provider.");
  }
}

export async function POST(request: Request) {
  const providerName = request.headers.get("x-provider") ?? "";
  const modelId = request.headers.get("x-model") ?? "";
  const apiKey = request.headers.get("x-api-key") ?? "";
  const baseUrl = request.headers.get("x-base-url") ?? "";

  if (!providerSchema.safeParse(providerName).success) {
    return Response.json({ error: "Choose a supported AI provider." }, { status: 400 });
  }
  if (!apiKey) {
    return Response.json({ error: "Add your provider API key to use AI synthesis." }, { status: 401 });
  }
  if (!modelId || modelId.length > 200) {
    return Response.json({ error: "Choose a valid model ID." }, { status: 400 });
  }

  let payload: unknown;
  try {
    const raw = await request.text();
    payload = JSON.parse(raw);
  } catch {
    return Response.json({ error: "Request body must be valid JSON." }, { status: 400 });
  }

  const parsed = requestSchema.safeParse(payload);
  if (!parsed.success) {
    return Response.json({ error: "Batch must contain between 1 and 3 valid text chunks." }, { status: 400 });
  }

  try {
    const model = getModel(providerName, modelId, apiKey, baseUrl);
    const settled = await Promise.allSettled(parsed.data.chunks.map(async (chunk) => {
      const { object } = await generateObject({
        model,
        schema: resultSchema,
        prompt: [
          "Create exactly 2 or 3 high-quality instruction/output training pairs based only on the source text below.",
          "Do not introduce facts that are not explicitly supported by the source.",
          "Use a clear, specific instruction. Set input to an empty string when no extra context is needed.",
          `Source file: ${chunk.sourceName}`,
          "SOURCE TEXT:",
          chunk.text,
        ].join("\n\n"),
      });

      return object.pairs.map((pair, index) => {
        if (parsed.data.format === "sharegpt") {
          return {
            id: `${chunk.id}-ai-${index}`,
            source: chunk.sourceName,
            tokenCount: 0,
            ...pair,
            conversations: [
              { from: "human" as const, value: pair.instruction },
              { from: "gpt" as const, value: pair.output },
            ],
          };
        }
        return {
          id: `${chunk.id}-ai-${index}`,
          source: chunk.sourceName,
          tokenCount: 0,
          ...pair,
        };
      });
    }));

    const { values, failed, status } = summarize(settled);
    if (!values.length) {
      return Response.json(
        {
          error: status === 429
            ? "The provider rate limit was reached. Wait a moment and try again."
            : "Synthesis failed. Check your provider, model, and API key, then try again.",
        },
        { status },
      );
    }
    return Response.json({ rows: values.flat(), failed });
  } catch (error) {
    if (error instanceof CustomEndpointDisabledError) {
      return Response.json({ error: error.message }, { status: 403 });
    }
    return Response.json(
      { error: "Synthesis failed. Check your provider, model, and API key, then try again." },
      { status: 502 },
    );
  }
}
