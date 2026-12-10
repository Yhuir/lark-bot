import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Client } from "@larksuiteoapi/node-sdk";

export type MediaClient = {
  im: {
    file: Pick<Client["im"]["file"], "create">;
    messageResource: Pick<Client["im"]["messageResource"], "get">;
  };
};

export async function uploadOpus(
  client: MediaClient,
  opusPath: string,
  fileName: string,
  durationMs: number,
): Promise<string> {
  if (!Number.isInteger(durationMs) || durationMs <= 0) {
    throw new Error("Feishu upload duration must be a positive integer in milliseconds");
  }
  const response = await client.im.file.create({
    data: {
      file_type: "opus",
      file_name: fileName,
      duration: durationMs,
      file: await readFile(opusPath),
    },
  });
  if (!response?.file_key?.trim()) throw new Error("Feishu file.create did not return a file_key");
  return response.file_key;
}

export async function downloadMessageAudio(
  client: MediaClient,
  messageId: string,
  fileKey: string,
  workDir: string,
): Promise<string> {
  const response = await client.im.messageResource.get({
    path: { message_id: messageId, file_key: fileKey },
    params: { type: "file" },
  });
  const opusPath = join(workDir, `${randomUUID()}.opus`);
  await response.writeFile(opusPath);
  return opusPath;
}
