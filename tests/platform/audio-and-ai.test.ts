import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import type OpenAI from "openai";
import { z } from "zod";
import { createAiClient } from "../../src/platform/ai/llm.js";
import { splitTextIntoTtsChunks } from "../../src/platform/ai/tts.js";

const exec = promisify(execFile);
const config = {
  llm: { baseURL: "https://deepseek.test/v1", apiKey: "deepseek-test-key", model: "deepseek-flash" },
  omni: { baseURL: "https://omni.test/v1", apiKey: "omni-test-key", model: "qwen3.5-omni-flash" },
  volcTts: { appId: "test-app", accessToken: "tts-test-token", cluster: "test-cluster" },
};
const voice = { voiceType: "test-voice", speedRatio: 0.95 };
const prompt = { system: "Grade the response.", user: "Check the answer.", temperature: 0.2 };
const scoreSchema = z.object({ score: z.number().int() });
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

async function makeTone(path: string, frequency: number): Promise<Buffer> {
  await exec("ffmpeg", [
    "-y", "-f", "lavfi", "-i", `sine=frequency=${frequency}:duration=0.08`, "-ar", "16000", "-ac", "1", path,
  ]);
  return readFile(path);
}

async function probeAudio(path: string) {
  const { stdout } = await exec("ffprobe", [
    "-v", "error", "-select_streams", "a:0", "-show_entries", "stream=codec_name,sample_rate,channels",
    "-of", "json", path,
  ]);
  const { streams }: { streams: { codec_name: string; channels: number; sample_rate: string }[] } = JSON.parse(stdout);
  const stream = streams[0];
  assert.ok(stream);
  return stream;
}

test("TTS preserves sentence and clause boundaries and greedily combines short segments", () => {
  assert.deepEqual(splitTextIntoTtsChunks("甲。乙！\n丙？", 5), ["甲。乙！\n", "丙？"]);
  assert.deepEqual(splitTextIntoTtsChunks("一，二、三；四 五六。", 5), ["一，二、", "三；四 ", "五六。"]);
  assert.deepEqual(splitTextIntoTtsChunks("甲。乙", 3), ["甲。乙"]);
  assert.throws(() => splitTextIntoTtsChunks(" \t\n"), /TTS text must not be empty/u);
});

test("TTS splits long continuous Chinese and emoji safely at both limits", () => {
  const chinese = "中".repeat(520);
  const emoji = "🙂".repeat(451);
  const ascii = "a".repeat(781);
  assert.deepEqual(splitTextIntoTtsChunks(chinese).map((chunk) => Array.from(chunk).length), [240, 240, 40]);
  assert.deepEqual(splitTextIntoTtsChunks(emoji).map((chunk) => Buffer.byteLength(chunk, "utf8")), [900, 900, 4]);
  assert.deepEqual(splitTextIntoTtsChunks(chinese, 350).map((chunk) => Buffer.byteLength(chunk, "utf8")), [900, 660]);
  const mixed = chinese + emoji + ascii;
  const chunks = splitTextIntoTtsChunks(mixed);
  assert.equal(chunks.join(""), mixed);
  for (const chunk of chunks) {
    assert.ok(Array.from(chunk).length <= 240);
    assert.ok(Buffer.byteLength(chunk, "utf8") <= 900);
    assert.doesNotMatch(chunk, /[\uD800-\uDFFF]/u);
  }
});

test("TTS drops whitespace-only chunks at character and byte limits", () => {
  const chineseSentence = `${"中".repeat(239)}。`;
  const secondSentence = `${"乙".repeat(239)}。`;
  const asciiSentence = `${"a".repeat(239)}.`;
  const asciiTail = "b".repeat(240);
  const emoji = "🙂".repeat(225);
  const cases = [
    [`${chineseSentence}\n`, [chineseSentence]],
    [`${chineseSentence}\n\n${secondSentence}`, [chineseSentence, secondSentence]],
    [`${asciiSentence} ${asciiTail}`, [asciiSentence, asciiTail]],
    [`${emoji} `, [emoji]],
  ] as const;
  for (const [input, expectedChunks] of cases) {
    const chunks = splitTextIntoTtsChunks(input);
    assert.deepEqual(chunks, expectedChunks);
    for (const chunk of chunks) {
      assert.ok(Array.from(chunk).length <= 240);
      assert.ok(Buffer.byteLength(chunk, "utf8") <= 900);
    }
  }
});

test("Volcengine request protocol and real FFmpeg MP3 → OPUS → WAV round trip", async () => {
  const textParts = [`${"中".repeat(239)}。`, "结束。"];
  const requestIds: string[] = [];
  const audioSegments: Buffer[] = [];
  const ai = createAiClient(config, {
    fetch: async (input, init) => {
      const index = requestIds.length;
      const request = new Request(input, init);
      assert.equal(request.url, "https://openspeech.bytedance.com/api/v1/tts");
      assert.equal(request.method, "POST");
      assert.equal(request.headers.get("Authorization"), `Bearer;${config.volcTts.accessToken}`);
      assert.equal(request.headers.get("Content-Type"), "application/json");
      const body = await request.json() as { request: { reqid: string } };
      assert.match(body.request.reqid, uuid);
      assert.deepEqual(body, {
        app: { appid: config.volcTts.appId, token: config.volcTts.accessToken, cluster: config.volcTts.cluster },
        user: { uid: "lark-bot" },
        audio: { voice_type: voice.voiceType, encoding: "mp3", speed_ratio: voice.speedRatio },
        request: { reqid: body.request.reqid, text: textParts[index], text_type: "plain", operation: "query" },
      });
      requestIds.push(body.request.reqid);
      const mp3 = audioSegments[index];
      assert.ok(mp3);
      return Response.json({ code: 3000, data: mp3.toString("base64") });
    },
  });

  const workDir = await ai.withTempWorkDir(async (dir) => {
    assert.equal(dirname(dir), join(tmpdir(), "lark-bot"));
    audioSegments.push(await makeTone(join(dir, "source-a.mp3"), 440));
    audioSegments.push(await makeTone(join(dir, "source-b.mp3"), 660));

    const { opusPath, durationMs } = await ai.synthesizeFeishuOpus(textParts.join(""), voice, dir);
    assert.equal(dirname(opusPath), dir);
    assert.ok(Number.isInteger(durationMs) && durationMs > 0);
    assert.ok((await readFile(opusPath)).length > 0);
    assert.equal(await readFile(join(dir, "list.txt"), "utf8"), "file 'seg-0.mp3'\nfile 'seg-1.mp3'\n");
    const opus = await probeAudio(opusPath);
    assert.equal(opus.codec_name, "opus");
    assert.equal(opus.channels, 1);

    const [first, second] = await Promise.all([ai.convertOpusToWav(opusPath, dir), ai.convertOpusToWav(opusPath, dir)]);
    assert.notEqual(first, second);
    for (const wav of [first, second]) {
      assert.equal(dirname(wav), dir);
      assert.ok((await readFile(wav)).length > 0);
      assert.deepEqual(await probeAudio(wav), { codec_name: "pcm_s16le", sample_rate: "16000", channels: 1 });
    }
    return dir;
  });

  assert.equal(requestIds.length, textParts.length);
  assert.equal(new Set(requestIds).size, textParts.length);
  await assert.rejects(access(workDir), { code: "ENOENT" });
});

test("withTempWorkDir recursively cleans all files after the consumer throws", async () => {
  const ai = createAiClient(config);
  const failure = new Error("consumer failed");
  let workDir = "";
  await assert.rejects(ai.withTempWorkDir(async (dir) => {
    workDir = dir;
    const file = join(dir, "part.wav");
    await writeFile(file, "audio");
    assert.equal(await readFile(file, "utf8"), "audio");
    throw failure;
  }), (error) => error === failure);
  assert.ok(workDir);
  await assert.rejects(access(workDir), { code: "ENOENT" });
});

test("Volcengine rejects HTTP failures, non-success codes, and missing or malformed audio before writing files", async () => {
  const cases = [
    { response: Response.json({ code: 3000, data: "YQ==" }, { status: 201 }), error: /HTTP 201/u },
    { response: new Response("Service unavailable", { status: 503 }), error: /HTTP 503/u },
    { response: Response.json({ code: 3001, data: "YQ==" }), error: /code 3001/u },
    { response: Response.json({ code: 3000, data: "" }), error: /no Base64 audio/u },
    { response: Response.json({ code: 3000, data: "YQ==!" }), error: /invalid Base64 audio/u },
  ];
  for (const { response, error } of cases) {
    const ai = createAiClient(config, { fetch: async () => response });
    await ai.withTempWorkDir(async (dir) => {
      await assert.rejects(ai.synthesizeFeishuOpus("甲。", voice, dir), error);
      assert.deepEqual(await readdir(dir), []);
    });
  }
});

type CompletionRequest = OpenAI.ChatCompletionCreateParams & { thinking?: { type: string } };

function mockCompletions(...responses: Response[]) {
  const requests: { url: string; authorization: string | null; body: CompletionRequest }[] = [];
  const ai = createAiClient(config, {
    fetch: async (input, init) => {
      const request = new Request(input, init);
      assert.equal(request.method, "POST");
      const response = responses[requests.length];
      assert.ok(response, "unexpected extra completion request");
      requests.push({
        url: request.url,
        authorization: request.headers.get("Authorization"),
        body: await request.json() as CompletionRequest,
      });
      return response;
    },
  });
  return { ai, requests };
}

function completion(content: string): Response {
  return Response.json({ choices: [{ message: { role: "assistant", content } }] });
}

function streamingCompletion(...contents: (string | null)[]): Response {
  const events = [
    { choices: [{ delta: { role: "assistant" } }] },
    ...contents.map((content) => ({ choices: [{ delta: { content } }] })),
    { choices: [] },
  ];
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n", {
    headers: { "Content-Type": "text/event-stream" },
  });
}

function assertSchemaPrompt(message: OpenAI.ChatCompletionMessageParam | undefined) {
  assert.equal(message?.role, "system");
  assert.ok(typeof message.content === "string");
  assert.ok(message.content.startsWith(prompt.system));
  assert.match(message.content, /single top-level json object/u);
  assert.ok(message.content.includes(JSON.stringify(z.toJSONSchema(scoreSchema))));
}

test("DeepSeek structured requests use json_object and retry once with the original fenced output and syntax error", async () => {
  const badJson = "```json\n{\"score\":}\n```";
  const { ai, requests } = mockCompletions(completion(badJson), completion("```json\n{\"score\":3}\n```"));
  assert.deepEqual(await ai.generateStructured(prompt, scoreSchema), { score: 3 });
  assert.equal(requests.length, 2);

  const [first, retry] = requests;
  assert.ok(first && retry);
  for (const { url, authorization, body } of requests) {
    assert.equal(url, `${config.llm.baseURL}/chat/completions`);
    assert.equal(authorization, `Bearer ${config.llm.apiKey}`);
    assert.equal(body.model, config.llm.model);
    assert.deepEqual(body.thinking, { type: "disabled" });
    assert.deepEqual(body.response_format, { type: "json_object" });
    assert.equal(body.max_tokens, 4096);
    assert.equal(body.temperature, prompt.temperature);
    assertSchemaPrompt(body.messages[0]);
  }
  assert.deepEqual(first.body.messages.slice(1), [{ role: "user", content: prompt.user }]);
  assert.deepEqual(retry.body.messages.slice(0, 3), [...first.body.messages, { role: "assistant", content: badJson }]);
  const correction = retry.body.messages[3];
  assert.equal(correction?.role, "user");
  assert.ok(typeof correction.content === "string");
  const correctionText = correction.content;
  assert.throws(() => JSON.parse('{"score":}'), (error) => {
    assert.ok(error instanceof SyntaxError);
    assert.ok(correctionText.includes(error.message));
    return true;
  });
});

test("DeepSeek surfaces the second validation error and API failures without another correction", async () => {
  const { ai, requests } = mockCompletions(completion("{}"), completion('{"score":"three"}'));
  await assert.rejects(ai.generateStructured(prompt, scoreSchema), (error) => {
    assert.ok(error instanceof z.ZodError);
    assert.equal(error.issues[0]?.code, "invalid_type");
    assert.match(error.message, /received string/u);
    return true;
  });
  assert.equal(requests.length, 2);

  const failed = mockCompletions(Response.json({ error: { message: "invalid request" } }, { status: 400 }));
  await assert.rejects(failed.ai.generateStructured(prompt, scoreSchema), { status: 400 });
  assert.equal(failed.requests.length, 1);
});

test("DeepSeek free text sends its plain prompt with thinking disabled", async () => {
  const { ai, requests } = mockCompletions(completion("A plain-text answer."));
  assert.equal(await ai.generateText({ system: prompt.system, user: prompt.user }), "A plain-text answer.");
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0]?.body, {
    model: config.llm.model,
    messages: [{ role: "system", content: prompt.system }, { role: "user", content: prompt.user }],
    thinking: { type: "disabled" },
  });
});

test("Qwen-Omni streams text deltas and keeps the ordered text and WAV parts during validation correction", async () => {
  const badJson = '{"score":"three"}';
  const { ai, requests } = mockCompletions(
    streamingCompletion('{"score":', null, '"three"}'),
    streamingCompletion("```json\n", '{"score":', null, "4}\n```"),
  );

  await ai.withTempWorkDir(async (dir) => {
    const firstWav = join(dir, "first.wav");
    const secondWav = join(dir, "second.wav");
    const firstAudio = await makeTone(firstWav, 330);
    const secondAudio = await makeTone(secondWav, 550);
    assert.deepEqual(await ai.evaluateAudio(prompt, [
      { kind: "text", text: "First answer" },
      { kind: "audio", wavPath: firstWav },
      { kind: "text", text: "Second answer" },
      { kind: "audio", wavPath: secondWav },
    ], scoreSchema), { score: 4 });

    assert.equal(requests.length, 2);
    for (const { url, authorization, body } of requests) {
      assert.equal(url, `${config.omni.baseURL}/chat/completions`);
      assert.equal(authorization, `Bearer ${config.omni.apiKey}`);
      assert.equal(body.model, config.omni.model);
      assert.equal(body.stream, true);
      assert.deepEqual(body.modalities, ["text"]);
      assert.equal(body.temperature, prompt.temperature);
      assertSchemaPrompt(body.messages[0]);
      assert.deepEqual(body.messages[1], {
        role: "user",
        content: [
          { type: "text", text: prompt.user },
          { type: "text", text: "First answer" },
          { type: "input_audio", input_audio: { data: `data:audio/wav;base64,${firstAudio.toString("base64")}`, format: "wav" } },
          { type: "text", text: "Second answer" },
          { type: "input_audio", input_audio: { data: `data:audio/wav;base64,${secondAudio.toString("base64")}`, format: "wav" } },
        ],
      });
    }

    const [first, retry] = requests;
    assert.ok(first && retry);
    assert.equal(first.body.messages.length, 2);
    assert.equal(retry.body.messages.length, 4);
    assert.deepEqual(retry.body.messages.slice(0, 3), [...first.body.messages, { role: "assistant", content: badJson }]);
    const correction = retry.body.messages[3];
    assert.equal(correction?.role, "user");
    assert.ok(typeof correction.content === "string");
    const failedValidation = scoreSchema.safeParse(JSON.parse(badJson));
    assert.ok(!failedValidation.success);
    assert.ok(correction.content.includes(failedValidation.error.message));
  });
});
