import assert from "node:assert/strict";
import { access, copyFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { APIError } from "openai";
import { z } from "zod";
import { loadConfig } from "../src/config.js";
import { createAiClient } from "../src/platform/ai/llm.js";
import { splitTextIntoTtsChunks } from "../src/platform/ai/tts.js";

const config = loadConfig();

const historyText = [
  "清晨六点，周宁提着纸包到车站。包里有一本旧地图和两封信，都是祖父前一天交给她的。",
  "站台上刚下过雨，铁轨旁有一排小水洼。售票员告诉她，早班车会在桥头停靠几分钟，让乘客买些热水。",
  "列车开出后，周宁翻到地图背面，看见祖父用铅笔画了一个圆圈。旁边还有一行字，提醒她出站之后沿着河走。",
  "她隔着窗户看见远处的田野，也听见邻座在谈论今年的收成。有人拿出饼干分给孩子，大家说话的声音渐渐小了。",
  "快到中午，列车经过一段低矮的石墙。周宁把信放回纸包，准备下车后先找个地方吃饭，再去拜访祖父的老朋友。",
  "广播响了两遍，提醒旅客带好随身物品。周宁穿上外套，把地图折好，跟着其他乘客走向车门。",
  "这趟列车的终点站是苏州。",
].join("");

let step = "DeepSeek 结构化对象";
try {
  const ai = createAiClient({ llm: config.llm, omni: config.omni, volcTts: config.volcTts });
  const check = await ai.generateStructured({
    system: "Return a single JSON object.",
    user: 'Return {"total": 5} by adding 2 and 3.',
  }, z.strictObject({ total: z.number().int() }));
  assert.equal(check.total, 5, "DeepSeek 返回了错误的计算结果");
  console.log(`通过 ${step}`);

  step = "豆包中文分段合成与 OPUS 转 WAV";
  const outerDir = await ai.withTempWorkDir(async (dir) => {
    const chunkCount = splitTextIntoTtsChunks(historyText).length;
    assert.ok(chunkCount >= 2, "中文样本须触发至少两段合成");
    const { opusPath, durationMs } = await ai.synthesizeFeishuOpus(historyText, {
      voiceType: config.bots.history.voiceType, speedRatio: 1,
    }, dir);
    assert.ok((await stat(opusPath)).size > 0, "中文 OPUS 文件为空");
    assert.ok(durationMs > 0, "中文 OPUS 时长须大于零");
    const historyWav = await ai.convertOpusToWav(opusPath, dir);
    console.log(`通过 ${step}（${chunkCount} 段，${durationMs} ms）`);

    step = "豆包英文合成、OPUS 转 WAV 与内层临时目录清理";
    const englishWav = join(dir, "english.wav");
    const innerDir = await ai.withTempWorkDir(async (englishDir) => {
      const english = await ai.synthesizeFeishuOpus("I packed a silver lantern for the trip.", {
        voiceType: config.bots.english.voiceType, speedRatio: 1,
      }, englishDir);
      const wav = await ai.convertOpusToWav(english.opusPath, englishDir);
      await copyFile(wav, englishWav);
      return englishDir;
    });
    await assert.rejects(access(innerDir), { code: "ENOENT" }, "内层临时目录须已删除");
    console.log(`通过 ${step}`);

    step = "百炼 Qwen-Omni 流式多音频听音";
    const result = await ai.evaluateAudio({
      system: "Listen to both audio clips and return a single JSON object. Quote the requested details in the original language.",
      user: "Answer the question immediately before each clip.",
    }, [
      { kind: "text", text: "What is the final train destination? Put its name in Simplified Chinese in destination." },
      { kind: "audio", wavPath: historyWav },
      { kind: "text", text: "What item did the speaker pack? Put the English words in item." },
      { kind: "audio", wavPath: englishWav },
    ], z.strictObject({ destination: z.string(), item: z.string() }));
    assert.ok(result.destination.includes("苏州"), "未识别中文录音中的目的地");
    assert.ok(result.item.toLowerCase().includes("silver lantern"), "未识别英文录音中的物品");
    console.log(`通过 ${step}（2 段 WAV）`);
    step = "外层临时目录清理";
    return dir;
  });
  await assert.rejects(access(outerDir), { code: "ENOENT" }, "外层临时目录须已删除");
  console.log(`通过 ${step}`);
} catch (error) {
  // Provider errors may contain raw response data. Report only the stage and HTTP status.
  const status = error instanceof APIError && error.status ? `（HTTP ${error.status}）` : "";
  throw new Error(`冒烟失败：${step}${status}`);
}
