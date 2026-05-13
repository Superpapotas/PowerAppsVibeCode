import pino from "pino";

const isTty = process.stdout.isTTY ?? false;

export const log = pino(
  isTty
    ? {
        transport: {
          target: "pino-pretty",
          options: { colorize: true, translateTime: "HH:MM:ss.l" },
        },
        level: process.env.PAVIBE_LOG_LEVEL ?? "info",
      }
    : { level: process.env.PAVIBE_LOG_LEVEL ?? "info" },
);
