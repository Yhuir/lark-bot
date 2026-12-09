import pino, { type LevelWithSilent } from "pino";

export function createLogger(level: LevelWithSilent) {
  return pino({ level });
}
