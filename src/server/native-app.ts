import { createHmac, randomBytes } from "node:crypto";
import { request as http } from "node:http";
import { request as https } from "node:https";
import { isUuid } from "./validation.js";
import type { StoredSession } from "./session-store.js";

const key = randomBytes(32);
export const HBOX_PORT = 4269;

// Tokens expire with this HBOX process. Recovery uses ordinary inspection.
export function notificationToken(id: string): string {
  return createHmac("sha256", key).update(id).digest("hex");
}

export function launchEnvironment(id: string, wsl = false): NodeJS.ProcessEnv {
  const variables = {
    HBOX_INSTANCE_ID: id,
    HBOX_READY_URL: `http://127.0.0.1:${HBOX_PORT}/api/sessions/${id}/ready`,
    HBOX_READY_TOKEN: notificationToken(id),
  };
  const env: NodeJS.ProcessEnv = { ...process.env, ...variables };
  if (wsl) {
    env.WSLENV = [process.env.WSLENV, ...Object.keys(variables).map(k => k + "/u")]
      .filter(Boolean).join(":");
  }
  return env;
}

type Result =
  | { kind: "found"; instance: string; ready: boolean }
  | { kind: "absent" | "unknown" | "conflict" | "accepted" };

// Never follow a redirect with a control request. Only the headers matter.
export function contactApp(
  session: StoredSession, operation: "discover" | "inspect" | "stop",
): Promise<Result> {
  const url = new URL(session.definition.readyUrl!);
  const request = url.protocol === "https:" ? https : http;
  const stop = operation === "stop";
  return new Promise(resolve => {
    const req = request(url, {
      // A pooled connection can outlive the listening socket during shutdown.
      agent: false,
      method: stop ? "POST" : "GET",
      signal: AbortSignal.timeout(1500),
      headers: stop ? {
        "HBOX-Action": "stop",
        "HBOX-App-Id": session.definition.appId!,
        "HBOX-Instance-Id": session.attachedInstance!,
      } : {},
    }, response => {
      response.resume();
      const status = response.statusCode ?? 0;
      const ok = status >= 200 && status < 300;
      const instance = response.headers["hbox-instance-id"];
      if (stop) resolve({ kind: ok ? "accepted" : "unknown" });
      else if (response.headers["hbox-app-id"] !== session.definition.appId || !isUuid(instance))
        resolve({ kind: "conflict" });
      else resolve({ kind: "found", instance, ready: ok });
    });
    // Bound the wait for an unused port, but give a live app time to respond.
    if (operation === "discover") {
      const timer = setTimeout(() => {
        resolve({ kind: "absent" });
        req.destroy();
      }, 50);
      req.once("socket", socket => socket.once("connect", () => clearTimeout(timer)));
      req.once("close", () => clearTimeout(timer));
    }
    req.on("error", (error: NodeJS.ErrnoException) => {
      resolve({ kind: error.code === "ECONNREFUSED" ? "absent" : "unknown" });
    });
    req.end();
  });
}
