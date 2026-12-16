export type LearningLevel = "L1" | "L2" | "L3" | "L4";
export type LevelUpTarget = Exclude<LearningLevel, "L1">;

type LearningCommand =
  | { kind: "start" | "now" | "skip" | "submit" | "stats" | "help" }
  | { kind: "settings" }
  | { kind: "catalog" }
  | { kind: "time"; action: "show" }
  | { kind: "time"; action: "set"; minute: number }
  | { kind: "topic"; topic: string }
  | { kind: "ask"; question: string }
  | { kind: "level"; level: LearningLevel }
  | { kind: "invalid"; reason: string };

const menuCommands = new Map([
  ["听今日课程", "/now"],
  ["提交批改", "/submit"],
  ["跳过本集", "/skip"],
  ["切换专题", "/topic"],
  ["课程目录", "/catalog"],
  ["学习进度", "/stats"],
  ["学习设置", "/settings"],
  ["使用帮助", "/help"],
]);

export function parseLearningCommand(text: string, allowTopicListing = false): LearningCommand | null {
  const message = text.trim();
  const input = menuCommands.get(message) ?? message;
  if (!input.startsWith("/")) return null;
  const boundary = input.search(/\s/);
  const command = boundary === -1 ? input.slice(1) : input.slice(1, boundary);
  const argument = boundary === -1 ? "" : input.slice(boundary).trim();

  switch (command) {
    case "topic":
      if (argument) return { kind: "topic", topic: argument };
      if (allowTopicListing) return { kind: "catalog" };
      return { kind: "invalid", reason: "请发送 /topic <你想学的主题>，例如：/topic 宋朝经济。" };
    case "catalog":
      if (argument) return { kind: "invalid", reason: "/catalog 无需参数。" };
      if (allowTopicListing) return { kind: "catalog" };
      return { kind: "invalid", reason: "当前课程不支持本地目录，请发送 /topic <你想学的主题>。" };
    case "ask":
      return argument ? { kind: "ask", question: argument } : { kind: "invalid", reason: "请发送 /ask <问题>。" };
    case "level":
      if (argument === "L1" || argument === "L2" || argument === "L3" || argument === "L4") {
        return { kind: "level", level: argument };
      }
      return { kind: "invalid", reason: "请发送 /level L1、/level L2、/level L3 或 /level L4。" };
    case "time": {
      if (!argument) return { kind: "time", action: "show" };
      if (argument.toLowerCase() === "off") return { kind: "time", action: "set", minute: -1 };
      const match = /^([01]?\d|2[0-3]):([0-5]\d)$/u.exec(argument);
      if (match) return { kind: "time", action: "set", minute: Number(match[1]) * 60 + Number(match[2]) };
      return { kind: "invalid", reason: "请发送 /time HH:MM（如 /time 07:30）、/time off 暂停，或 /time 查看当前设置。" };
    }
    case "help":
    case "settings":
    case "start":
    case "now":
    case "skip":
    case "submit":
    case "stats":
      return argument ? { kind: "invalid", reason: `/${command} 无需参数。` } : { kind: command };
    default:
      return { kind: "invalid", reason: "未知命令。发送 /help 查看可用命令。" };
  }
}
