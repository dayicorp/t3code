// Registration API for the mobile app. Every route except /healthz needs the shared bearer secret.

import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";

import { RegistrationInvalidError, type Log, type RelayCore } from "./core.ts";

const MAX_BODY_BYTES = 64 * 1024;

function authorized(request: NodeHttp.IncomingMessage, secret: string): boolean {
  const header = request.headers.authorization ?? "";
  const presented = header.startsWith("Bearer ") ? header.slice(7) : "";
  const a = NodeCrypto.createHash("sha256").update(presented).digest();
  const b = NodeCrypto.createHash("sha256").update(secret).digest();
  return presented.length > 0 && NodeCrypto.timingSafeEqual(a, b);
}

function readJson(request: NodeHttp.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Array<Buffer> = [];
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new RegistrationInvalidError("body too large"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch {
        reject(new RegistrationInvalidError("body is not JSON"));
      }
    });
    request.on("error", reject);
  });
}

function send(response: NodeHttp.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
    "cache-control": "no-store",
  });
  response.end(text);
}

export function createRegistrationServer(options: {
  readonly core: RelayCore;
  readonly secret: string;
  readonly health: () => unknown;
  readonly log?: Log;
}): NodeHttp.Server {
  const { core, secret, health } = options;
  const log: Log = options.log ?? (() => {});
  const handle = async (
    request: NodeHttp.IncomingMessage,
    response: NodeHttp.ServerResponse,
    pathname: string,
  ): Promise<void> => {
    if (request.method === "GET" && pathname === "/healthz") {
      return send(response, 200, health());
    }
    if (!authorized(request, secret)) {
      return send(response, 401, { error: "unauthorized" });
    }
    if (request.method === "POST" && pathname === "/v1/devices") {
      await core.registerDevice(await readJson(request));
      return send(response, 200, { ok: true });
    }
    const deviceId = /^\/v1\/devices\/([^/]+)$/.exec(pathname)?.[1];
    if (request.method === "DELETE" && deviceId !== undefined) {
      await core.unregisterDevice(decodeURIComponent(deviceId));
      return send(response, 200, { ok: true });
    }
    if (request.method === "POST" && pathname === "/v1/live-activities") {
      await core.registerLiveActivity(await readJson(request));
      return send(response, 200, { ok: true });
    }
    if (request.method === "GET" && pathname === "/v1/agent-activity") {
      return send(response, 200, core.snapshot());
    }
    return send(response, 404, { error: "not_found" });
  };
  return NodeHttp.createServer((request, response) => {
    const { pathname } = new URL(request.url ?? "/", "http://relay.local");
    response.on("finish", () => {
      if (response.statusCode >= 400) {
        log("request refused", {
          method: request.method,
          path: pathname,
          status: response.statusCode,
        });
      }
    });
    handle(request, response, pathname).catch((error: unknown) => {
      if (error instanceof RegistrationInvalidError) {
        send(response, 400, { error: "invalid_request", detail: error.message });
        return;
      }
      log("request failed", { path: pathname, error: String((error as Error)?.message ?? error) });
      send(response, 500, { error: "internal" });
    });
  });
}
