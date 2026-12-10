import type { Client } from "@larksuiteoapi/node-sdk";
import type { CardActionResponse } from "../plugin.js";

export type MessageClient = {
  im: { message: Pick<Client["im"]["message"], "create" | "patch"> };
};

async function createMessage(
  client: MessageClient,
  chatId: string,
  type: "text" | "interactive",
  content: Record<string, unknown>,
  uuid?: string,
): Promise<string> {
  const response = await client.im.message.create({
    params: { receive_id_type: "chat_id" },
    data: {
      receive_id: chatId,
      msg_type: type,
      content: JSON.stringify(content),
      ...(uuid !== undefined ? { uuid } : {}),
    },
  });
  if (response.code !== 0) {
    throw new Error(`Feishu message.create failed (code ${response.code}): ${response.msg}`);
  }
  const messageId = response.data?.message_id;
  if (!messageId?.trim()) throw new Error("Feishu message.create did not return a message_id");
  return messageId;
}

export function sendText(client: MessageClient, chatId: string, text: string): Promise<string> {
  return createMessage(client, chatId, "text", { text });
}

export function sendCard(
  client: MessageClient,
  chatId: string,
  card: Record<string, unknown>,
  uuid?: string,
): Promise<string> {
  return createMessage(client, chatId, "interactive", card, uuid);
}

export async function patchCard(
  client: MessageClient,
  messageId: string,
  card: Record<string, unknown>,
): Promise<void> {
  if (!messageId.trim()) throw new Error("Feishu message.patch requires a message_id");
  const response = await client.im.message.patch({
    path: { message_id: messageId },
    data: { content: JSON.stringify(card) },
  });
  if (response.code !== 0) {
    throw new Error(`Feishu message.patch failed (code ${response.code}): ${response.msg}`);
  }
}

export function formatCardActionResponse({ toast, card }: CardActionResponse) {
  const response = toast ? { toast } : {};
  return card ? { ...response, card: { type: "raw" as const, data: card } } : response;
}
