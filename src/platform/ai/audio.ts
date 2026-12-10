import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const runAudioCommand = promisify(execFile);
const commandOptions = { timeout: 120_000, encoding: "utf8" } as const;

export async function withTempWorkDir<T>(fn: (workDir: string) => Promise<T>): Promise<T> {
  const workDir = join(tmpdir(), "lark-bot", randomUUID());
  await mkdir(workDir, { recursive: true });
  try {
    return await fn(workDir);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

export async function concatMp3SegmentsToOpus(workDir: string, segmentNames: readonly string[]) {
  const listPath = join(workDir, "list.txt");
  const opusPath = join(workDir, "output.opus");
  await writeFile(listPath, segmentNames.map((name) => `file '${name}'\n`).join(""));
  await runAudioCommand("ffmpeg", [
    "-y", "-f", "concat", "-safe", "0", "-i", listPath,
    "-c:a", "libopus", "-ar", "16000", "-ac", "1", "-b:a", "24k", "-application", "voip", opusPath,
  ], commandOptions);

  const { stdout } = await runAudioCommand("ffprobe", [
    "-v", "error", "-show_entries", "format=duration",
    "-of", "default=noprint_wrappers=1:nokey=1", opusPath,
  ], commandOptions);
  const durationSeconds = Number(stdout.trim());
  const durationMs = Math.round(durationSeconds * 1000);
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0 || !Number.isInteger(durationMs) || durationMs <= 0) {
    throw new Error(`ffprobe returned an invalid OPUS duration: ${JSON.stringify(stdout.trim())}`);
  }

  return { opusPath, durationMs };
}

export async function convertOpusToWav(opusPath: string, workDir: string): Promise<string> {
  const wavPath = join(workDir, `${randomUUID()}.wav`);
  await runAudioCommand("ffmpeg", [
    "-y", "-i", opusPath, "-acodec", "pcm_s16le", "-ar", "16000", "-ac", "1", wavPath,
  ], commandOptions);
  return wavPath;
}
