import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { concatMp3SegmentsToOpus } from "./audio.js";
import type { AiClient } from "./types.js";

export interface VolcTtsConfig {
  readonly appId: string;
  readonly accessToken: string;
  readonly cluster: string;
}

const splitBoundaries = [/(?<=[。！？.!?\n])|(?<=\r)(?!\n)/u, /(?<=[，、；,; \t])/u];
const maxChunkBytes = 900;

function fitsTtsChunk(text: string, maxChars: number): boolean {
  return Buffer.byteLength(text, "utf8") <= maxChunkBytes && Array.from(text).length <= maxChars;
}

function* splitAtBoundary(text: string, maxChars: number, level: number): Generator<string> {
  const boundary = splitBoundaries[level];
  const segments = boundary ? text.split(boundary) : Array.from(text);
  let chunk = "";
  for (const segment of segments) {
    const combined = chunk + segment;
    if (fitsTtsChunk(combined, maxChars)) {
      chunk = combined;
      continue;
    }

    if (chunk) yield chunk;
    if (fitsTtsChunk(segment, maxChars)) {
      chunk = segment;
    } else {
      yield* splitAtBoundary(segment, maxChars, level + 1);
      chunk = "";
    }
  }
  if (chunk) yield chunk;
}

export function splitTextIntoTtsChunks(text: string, maxChars = 240): string[] {
  if (!text.trim()) throw new Error("TTS text must not be empty");
  if (!Number.isInteger(maxChars) || maxChars < 1) throw new RangeError("TTS maxChars must be a positive integer");
  return Array.from(splitAtBoundary(text, maxChars, 0)).filter((chunk) => chunk.trim().length > 0);
}

export function createVolcTts(
  { appId, accessToken, cluster }: VolcTtsConfig,
  fetchAudio: typeof fetch = fetch,
): AiClient["synthesizeFeishuOpus"] {
  return async (text, voice, workDir) => {
    const segmentNames: string[] = [];
    for (const chunk of splitTextIntoTtsChunks(text)) {
      const response = await fetchAudio("https://openspeech.bytedance.com/api/v1/tts", {
        method: "POST",
        headers: { Authorization: `Bearer;${accessToken}`, "Content-Type": "application/json" },
        signal: AbortSignal.timeout(120_000),
        body: JSON.stringify({
          app: { appid: appId, token: accessToken, cluster },
          user: { uid: "lark-bot" },
          audio: { voice_type: voice.voiceType, encoding: "mp3", speed_ratio: voice.speedRatio },
          request: { reqid: randomUUID(), text: chunk, text_type: "plain", operation: "query" },
        }),
      });
      if (response.status !== 200) {
        await response.body?.cancel();
        throw new Error(`Volcengine TTS returned HTTP ${response.status}`);
      }

      const result = await response.json();
      if (typeof result !== "object" || result === null || !("code" in result)) {
        throw new Error("Volcengine TTS returned no response code");
      }
      if (result.code !== 3000) {
        throw new Error(`Volcengine TTS returned code ${String(result.code)}`);
      }
      const data = "data" in result ? result.data : undefined;
      if (typeof data !== "string" || !data) {
        throw new Error("Volcengine TTS returned no Base64 audio");
      }
      const audio = Buffer.from(data, "base64");
      const encoded = audio.toString("base64");
      if (!audio.length || (data !== encoded && data !== encoded.replace(/=+$/u, ""))) {
        throw new Error("Volcengine TTS returned invalid Base64 audio");
      }

      const segmentName = `seg-${segmentNames.length}.mp3`;
      await writeFile(join(workDir, segmentName), audio);
      segmentNames.push(segmentName);
    }

    return concatMp3SegmentsToOpus(workDir, segmentNames);
  };
}
