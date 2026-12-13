// Registration API for the mobile app. Every route except /healthz needs the shared bearer secret.

import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";

import { RegistrationInvalidError } from "./core.mjs";

const MAX_BODY_BYTES = 64 * 1024;

function authorized(request, secret) {
  const header = request.headers.authorization ?? "";
  const presented = header.startsWith("Bearer ") ? header.slice(7) : "";
  const a = NodeCrypto.createHash("sha256").update(presented).digest();
  const b = NodeCrypto.createHash("sha256").update(secret).digest();
  return presented.length > 0 && NodeCrypto.timingSafeEqual(a, b);
}

function readJson(request) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    request.on("data", (chunk) => {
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

function send(response, status, body) {
  response.statusCode = status;
  const text = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
    "cache-control": "no-store",
  });
  response.end(text);
}

export function createRegistrationServer({ core, secret, health, log = () => {} }) {
  return NodeHttp.createServer(async (request, response) => {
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
    try {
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
      const deviceMatch = /^\/v1\/devices\/([^/]+)$/.exec(pathname);
      if (request.method === "DELETE" && deviceMatch) {
        await core.unregisterDevice(decodeURIComponent(deviceMatch[1]));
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
    } catch (error) {
      if (error instanceof RegistrationInvalidError) {
        return send(response, 400, { error: "invalid_request", detail: error.message });
      }
      log("request failed", { path: pathname, error: String(error?.message ?? error) });
      return send(response, 500, { error: "internal" });
    }
  });
}
