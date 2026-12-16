import { readFile } from "node:fs/promises";
import OpenAI from "openai";
import { z } from "zod";
import { convertOpusToWav, withTempWorkDir } from "./audio.js";
import { createVolcTts, type VolcTtsConfig } from "./tts.js";
import type { AiClient, AudioReviewPart, PromptSpec } from "./types.js";

interface ModelConfig {
  readonly baseURL: string;
  readonly apiKey: string;
  readonly model: string;
}

interface AiConfig {
  readonly llm: ModelConfig;
  readonly omni: ModelConfig;
  readonly volcTts: VolcTtsConfig;
}

interface AiClientOptions {
  readonly llm?: OpenAI;
  readonly omni?: OpenAI;
  readonly fetch?: typeof fetch;
}

function structuredSystemPrompt<T>(prompt: PromptSpec, schema: z.ZodType<T>): string {
  return `${prompt.system}\n\nReturn a single top-level json object matching this JSON Schema:\n${JSON.stringify(z.toJSONSchema(schema, { io: "input" }))}`;
}

function parseStructuredOutput<T>(output: string, schema: z.ZodType<T>): T {
  const cleaned = output.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/iu, "$1");
  return schema.parse(JSON.parse(cleaned));
}

async function generateWithCorrection<T>(
  messages: OpenAI.ChatCompletionMessageParam[],
  schema: z.ZodType<T>,
  generate: (messages: OpenAI.ChatCompletionMessageParam[]) => Promise<string>,
  correctionHint?: string,
): Promise<T> {
  const output = await generate(messages);
  let validationError: string;
  try {
    return parseStructuredOutput(output, schema);
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof z.ZodError)) throw error;
    validationError = correctionHint ? `${error.message}\n${correctionHint}` : error.message;
  }

  const corrected = await generate([
    ...messages,
    { role: "assistant", content: output },
    { role: "user", content: `Correct the previous response and return only valid json. Validation error:\n${validationError}` },
  ]);
  return parseStructuredOutput(corrected, schema);
}

export function createAiClient(config: AiConfig, options: AiClientOptions = {}): AiClient {
  const clientOptions = { timeout: 120_000, maxRetries: 1, fetch: options.fetch };
  const llm = options.llm ?? new OpenAI({ ...clientOptions, baseURL: config.llm.baseURL, apiKey: config.llm.apiKey });
  const omni = options.omni ?? new OpenAI({ ...clientOptions, baseURL: config.omni.baseURL, apiKey: config.omni.apiKey });

  async function completeDeepSeek(
    messages: OpenAI.ChatCompletionMessageParam[],
    params: Pick<OpenAI.ChatCompletionCreateParamsNonStreaming, "temperature" | "response_format" | "max_tokens">,
  ): Promise<string> {
    const request = { ...params, model: config.llm.model, messages, thinking: { type: "disabled" } };
    const response = await llm.chat.completions.create(request);
    const content = response.choices[0]?.message.content;
    if (typeof content !== "string") throw new Error("DeepSeek returned no message content");
    return content;
  }

  return {
    withTempWorkDir,
    convertOpusToWav,
    synthesizeFeishuOpus: createVolcTts(config.volcTts, options.fetch),

    generateText(prompt) {
      return completeDeepSeek([
        { role: "system", content: prompt.system },
        { role: "user", content: prompt.user },
      ], prompt.temperature === undefined ? {} : { temperature: prompt.temperature });
    },

    generateStructured<T>(prompt: PromptSpec, schema: z.ZodType<T>) {
      return generateWithCorrection([
        { role: "system", content: structuredSystemPrompt(prompt, schema) },
        { role: "user", content: prompt.user },
      ], schema, (messages) => completeDeepSeek(messages, {
        response_format: { type: "json_object" },
        max_tokens: 4096,
        ...(prompt.temperature === undefined ? {} : { temperature: prompt.temperature }),
      }), prompt.correctionHint);
    },

    async evaluateAudio<T>(prompt: PromptSpec, parts: readonly AudioReviewPart[], schema: z.ZodType<T>) {
      const content: OpenAI.ChatCompletionContentPart[] = [{ type: "text", text: prompt.user }];
      for (const part of parts) {
        if (part.kind === "text") {
          content.push({ type: "text", text: part.text });
        } else {
          const wav = await readFile(part.wavPath);
          content.push({
            type: "input_audio",
            input_audio: { data: `data:audio/wav;base64,${wav.toString("base64")}`, format: "wav" },
          });
        }
      }

      return generateWithCorrection([
        { role: "system", content: structuredSystemPrompt(prompt, schema) },
        { role: "user", content },
      ], schema, async (messages) => {
        const stream = await omni.chat.completions.create({
          model: config.omni.model,
          messages,
          stream: true,
          modalities: ["text"],
          ...(prompt.temperature === undefined ? {} : { temperature: prompt.temperature }),
        });
        let output = "";
        for await (const chunk of stream) {
          const text = chunk.choices[0]?.delta.content;
          if (text) output += text;
        }
        return output;
      }, prompt.correctionHint);
    },
  };
}
