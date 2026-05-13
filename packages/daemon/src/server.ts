import { WebSocketServer, type WebSocket } from "ws";
import { randomUUID } from "node:crypto";
import { log } from "./log.js";
import {
  PROTOCOL_VERSION,
  type ClientMessage,
  type ServerMessage,
} from "./protocol.js";

export interface ServerOptions {
  port: number;
  host: string;
  token: string;
  workspace: string;
  daemonVersion: string;
  /** Origin headers to accept. Use `null` to skip Origin checks. */
  allowedOrigins?: string[] | null;
  /** Called for every well-formed client message. */
  onClientMessage?: (message: ClientMessage) => void | Promise<void>;
}

export interface PavibeServer {
  port: number;
  broadcast(message: ServerMessage): void;
  close(): Promise<void>;
}

// Browser extensions identify themselves by chrome-extension:// origin.
// We accept any chrome-extension or moz-extension origin since the token
// is the real auth boundary.
const DEFAULT_ALLOWED_ORIGINS: string[] = [];

export function startServer(options: ServerOptions): Promise<PavibeServer> {
  const allowed =
    options.allowedOrigins === undefined
      ? DEFAULT_ALLOWED_ORIGINS
      : options.allowedOrigins;

  return new Promise((resolveStart, rejectStart) => {
    const wss = new WebSocketServer({
      host: options.host,
      port: options.port,
      verifyClient: (info, cb) => {
        const url = new URL(info.req.url ?? "/", "http://localhost");
        const token = url.searchParams.get("token");
        if (token !== options.token) {
          log.warn({ url: info.req.url }, "rejecting connection: bad token");
          cb(false, 401, "Unauthorized");
          return;
        }
        if (allowed && allowed.length > 0) {
          const origin = info.origin ?? "";
          const ok =
            allowed.includes(origin) ||
            origin.startsWith("chrome-extension://") ||
            origin.startsWith("moz-extension://");
          if (!ok) {
            log.warn({ origin }, "rejecting connection: bad origin");
            cb(false, 403, "Forbidden");
            return;
          }
        }
        cb(true);
      },
    });

    const clients = new Set<WebSocket>();
    // Buffer the latest message per (op + screen + path key). When a new
    // client connects (or reconnects after MV3 SW idle) we replay so no
    // edit is lost. Simple last-write-wins keeps the buffer bounded.
    const buffer = new Map<string, ServerMessage>();
    const bufferKey = (msg: ServerMessage): string | null => {
      switch (msg.op) {
        case "update_control":
        case "remove_control":
          return `${msg.op}:${msg.screen}/${msg.path.join("/")}`;
        case "update_screen":
          return `${msg.op}:${msg.screen}`;
        default:
          return null;
      }
    };

    wss.on("listening", () => {
      const addr = wss.address();
      const port = typeof addr === "object" && addr ? addr.port : options.port;
      log.info({ host: options.host, port }, "daemon listening");

      const server: PavibeServer = {
        port,
        broadcast(message) {
          const text = JSON.stringify(message);
          let delivered = 0;
          for (const client of clients) {
            if (client.readyState === client.OPEN) {
              client.send(text);
              delivered++;
            }
          }
          const key = bufferKey(message);
          if (!key) return;
          if (delivered === 0) buffer.set(key, message);
          else buffer.delete(key);
        },
        close() {
          return new Promise((closeResolve) => {
            for (const client of clients) client.close();
            wss.close(() => closeResolve());
          });
        },
      };

      resolveStart(server);
    });

    wss.on("error", rejectStart);

    wss.on("connection", (socket) => {
      log.info("extension connected");
      clients.add(socket);

      const hello: ServerMessage = {
        v: PROTOCOL_VERSION,
        op: "hello",
        daemonVersion: options.daemonVersion,
        workspace: options.workspace,
      };
      socket.send(JSON.stringify(hello));

      // Replay buffered changes — covers MV3 SW idle reconnects so edits
      // made while the extension was sleeping still apply. Clear after
      // replay; entries only end up here when no clients were connected
      // at emit time.
      if (buffer.size > 0) {
        log.info({ count: buffer.size }, "replaying buffered messages");
        for (const message of buffer.values()) {
          socket.send(JSON.stringify(message));
        }
        buffer.clear();
      }

      socket.on("message", (data) => {
        let parsed: ClientMessage;
        try {
          parsed = JSON.parse(data.toString()) as ClientMessage;
        } catch (err) {
          log.warn({ err }, "invalid JSON from client");
          return;
        }
        if (parsed.v !== PROTOCOL_VERSION) {
          log.warn({ got: parsed.v }, "protocol version mismatch");
          return;
        }
        log.debug({ op: parsed.op }, "client message");
        if (options.onClientMessage) {
          void Promise.resolve(options.onClientMessage(parsed)).catch((err) => {
            log.warn({ err, op: parsed.op }, "onClientMessage threw");
          });
        }
      });

      socket.on("close", () => {
        clients.delete(socket);
        log.info("extension disconnected");
      });
    });
  });
}

export function makeMessageId(): string {
  return randomUUID();
}
