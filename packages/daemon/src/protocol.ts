/**
 * WebSocket protocol between the daemon and the browser extension.
 * Versioned via the `v` field. Bump on breaking changes.
 */
export const PROTOCOL_VERSION = 1 as const;

export type OperationPhase =
  | "idle"
  | "pulling"
  | "writing"
  | "applying"
  | "done"
  | "error";

export type ServerMessage =
  | {
      v: typeof PROTOCOL_VERSION;
      op: "hello";
      daemonVersion: string;
      workspace: string;
    }
  | {
      v: typeof PROTOCOL_VERSION;
      op: "update_control";
      id: string;
      screen: string;
      path: string[];
      yaml: string;
    }
  | {
      v: typeof PROTOCOL_VERSION;
      op: "update_screen";
      id: string;
      screen: string;
      yaml: string;
    }
  | {
      v: typeof PROTOCOL_VERSION;
      op: "remove_control";
      id: string;
      screen: string;
      path: string[];
    }
  | {
      v: typeof PROTOCOL_VERSION;
      op: "ping";
    }
  | {
      v: typeof PROTOCOL_VERSION;
      op: "validation_error";
      id: string;
      screen: string;
      path: string[];
      issues: { property: string; message: string; excerpt: string }[];
    }
  | {
      v: typeof PROTOCOL_VERSION;
      op: "operation_status";
      operationId: string;
      phase: OperationPhase;
      message?: string;
      screenCount?: number;
    }
  | {
      v: typeof PROTOCOL_VERSION;
      op: "push_app";
      id: string;
      operationId: string;
      yaml: string;
      screenCount: number;
    }
  | {
      /**
       * Pre-push cleanup: tell the extension to delete every Studio screen
       * whose name is NOT in `keepScreens`. The daemon emits this once,
       * before the batch of `update_screen`s in a push, so each subsequent
       * paste lands in a clean tree without name collisions on the screen
       * or its child controls.
       */
      v: typeof PROTOCOL_VERSION;
      op: "clean_screens";
      id: string;
      operationId: string;
      keepScreens: string[];
    };

export type ClientMessage =
  | {
      v: typeof PROTOCOL_VERSION;
      op: "ack";
      id: string;
    }
  | {
      v: typeof PROTOCOL_VERSION;
      op: "error";
      id?: string;
      reason: string;
    }
  | {
      v: typeof PROTOCOL_VERSION;
      op: "studio_state";
      isOpen: boolean;
      appName?: string;
    }
  | {
      v: typeof PROTOCOL_VERSION;
      op: "pong";
    }
  | {
      // Reverse sync: extension reports a control's current YAML from Studio.
      // The daemon writes it to disk and updates its snapshot so the file
      // change does not echo back as a forward update.
      v: typeof PROTOCOL_VERSION;
      op: "studio_change";
      screen: string;
      path: string[];
      yaml: string;
    }
  | {
      // One-shot pull: the extension captured the full app YAML by copying
      // Studio's "App" tree row. The daemon parses it and writes one file
      // per screen.
      v: typeof PROTOCOL_VERSION;
      op: "studio_pull";
      operationId: string;
      yaml: string;
      source?: string;
    }
  | {
      v: typeof PROTOCOL_VERSION;
      op: "local_push_request";
      operationId: string;
    };

export type AnyMessage = ServerMessage | ClientMessage;

export function isServerMessage(msg: AnyMessage): msg is ServerMessage {
  return (
    msg.op === "hello" ||
    msg.op === "update_control" ||
    msg.op === "update_screen" ||
    msg.op === "remove_control" ||
    msg.op === "ping" ||
    msg.op === "validation_error" ||
    msg.op === "operation_status" ||
    msg.op === "push_app" ||
    msg.op === "clean_screens"
  );
}

export function isClientMessage(msg: AnyMessage): msg is ClientMessage {
  return (
    msg.op === "ack" ||
    msg.op === "error" ||
    msg.op === "studio_state" ||
    msg.op === "pong" ||
    msg.op === "studio_change" ||
    msg.op === "studio_pull" ||
    msg.op === "local_push_request"
  );
}
