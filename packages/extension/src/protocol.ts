// Mirror of packages/daemon/src/protocol.ts. Keep in sync — checked in CI.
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
      v: typeof PROTOCOL_VERSION;
      op: "studio_change";
      screen: string;
      path: string[];
      yaml: string;
    }
  | {
      // One-shot pull of the entire app from Studio. This is the raw YAML
      // captured by copying the Studio tree's "App" row.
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
