export type LearningLevel = "L1" | "L2" | "L3" | "L4";
export type LevelUpTarget = Exclude<LearningLevel, "L1">;

type LearningCommand =
  | { kind: "start" | "now" | "skip" | "submit" | "stats" }
  | { kind: "topic"; topic: string }
  | { kind: "ask"; question: string }
  | { kind: "level"; level: LearningLevel }
  | { kind: "invalid"; reason: string };

export function parseLearningCommand(text: string): LearningCommand | null {
  const input = text.trim();
  if (!input.startsWith("/")) return null;
  const boundary = input.search(/\s/);
  const command = boundary === -1 ? input.slice(1) : input.slice(1, boundary);
  const argument = boundary === -1 ? "" : input.slice(boundary).trim();

  switch (command) {
    case "topic":
      return argument ? { kind: "topic", topic: argument } : { kind: "invalid", reason: "请发送 /topic <主题>。" };
    case "ask":
      return argument ? { kind: "ask", question: argument } : { kind: "invalid", reason: "请发送 /ask <问题>。" };
    case "level":
      if (argument === "L1" || argument === "L2" || argument === "L3" || argument === "L4") {
        return { kind: "level", level: argument };
      }
      return { kind: "invalid", reason: "请发送 /level L1、/level L2、/level L3 或 /level L4。" };
    case "start":
    case "now":
    case "skip":
    case "submit":
    case "stats":
      return argument ? { kind: "invalid", reason: `/${command} 无需参数。` } : { kind: command };
    default:
      return { kind: "invalid", reason: "未知命令。发送 /start 查看可用命令。" };
  }
}
