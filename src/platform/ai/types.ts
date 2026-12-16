import type { z } from 'zod';

export interface PromptSpec {
  readonly system: string;
  readonly user: string;
  readonly temperature?: number;
  readonly correctionHint?: string;
}

export interface VoiceConfig {
  readonly voiceType: string;  // 火山豆包 voice_type
  readonly speedRatio: number; // 0.80 ~ 1.20（如英语 L1=0.85, L2=0.95, L3/L4=1.0）
}

export type AudioReviewPart =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'audio'; readonly wavPath: string };

export interface AiClient {
  withTempWorkDir<T>(fn: (workDir: string) => Promise<T>): Promise<T>;

  /** 纯文本结构化输出（路由至 DeepSeek，response_format: json_object + z.toJSONSchema 注入） */
  generateStructured<T>(prompt: PromptSpec, schema: z.ZodType<T>): Promise<T>;

  /** 纯文本自由问答（用于 /ask 临时追问） */
  generateText(prompt: PromptSpec): Promise<string>;

  /** 原生多模态音频理解 + 结构化输出（路由至阿里云百炼 Qwen-Omni，强制 stream=true） */
  evaluateAudio<T>(
    prompt: PromptSpec,
    parts: readonly AudioReviewPart[],
    schema: z.ZodType<T>,
  ): Promise<T>;

  /** 火山豆包分段合成 + FFmpeg 无缝拼接为飞书 OPUS */
  synthesizeFeishuOpus(
    text: string,
    voice: VoiceConfig,
    workDir: string,
  ): Promise<{ opusPath: string; durationMs: number }>;

  /** 将飞书下载的 OPUS 转为 Qwen-Omni 所需的 16kHz 单声道 PCM WAV */
  convertOpusToWav(opusPath: string, workDir: string): Promise<string>;
}
