import { createHmac, timingSafeEqual } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

export class AskVaultError extends Error {
  constructor(message, { status, code, detail, requestId, cause } = {}) {
    super(message, { cause });
    this.name = "AskVaultError";
    this.status = status; // undefined when there was no answer
    this.code = code;
    this.detail = detail; // AskVault's own words
    this.requestId = requestId; // AskVault support asks for this
  }
}

export class AskVault {
  #apiKey;
  #options;

  constructor({ apiKey, ...options } = {}) {
    // The message does not repeat the key, so it cannot end up in a log.
    if (typeof apiKey !== "string" || !/^[\x21-\x7e]+$/.test(apiKey)) throw new TypeError("AskVault needs an apiKey without spaces or line breaks");
    this.#apiKey = apiKey;
    this.#options = { baseUrl: "https://api.askvault.co/v1", timeout: 60_000, maxRetries: 3, retryBase: 1000, ...options };
  }

  /** One question, one whole answer. */
  query(body) {
    return this.#json("POST", "/query", body);
  }
  /** Like query, but you can say who is asking, and the answer says whether a person is needed. */
  ask(body) {
    return this.#json("POST", "/agent/ask", body);
  }
  escalate(conversation_id, reason) {
    return this.#json("POST", "/agent/escalate", { conversation_id, reason });
  }
  rate(conversation_id, score, comment) {
    return this.#json("POST", "/agent/csat", { conversation_id, score, comment });
  }
  resolve(conversation_id, resolved) {
    return this.#json("POST", "/agent/resolve", { conversation_id, resolved });
  }
  capabilities() {
    return this.#json("GET", "/agent/capabilities");
  }

  /** The frames of an answer as they arrive. Throws when AskVault sends an error frame or the answer breaks off. */
  async *stream(body) {
    const { response, requestId } = await this.#send("POST", "/query/stream", body);
    const decoder = new TextDecoder();
    let buffer = "";
    let done = false;
    try {
      for await (const chunk of response.body) {
        buffer += decoder.decode(chunk, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop();
        for (const line of lines) {
          if (!line.startsWith("data:")) continue;
          const frame = JSON.parse(line.slice(5));
          if (frame.error) throw new AskVaultError(frame.error, { code: "stream_error", detail: frame.error, requestId });
          done ||= frame.done === true;
          yield frame;
        }
      }
    } catch (cause) {
      if (cause instanceof AskVaultError) throw cause;
      if (!done) throw new AskVaultError("The answer broke off", { code: "cut_off", requestId, cause });
    }
    if (!done) throw new AskVaultError("The answer ended without a last frame", { code: "cut_off", requestId });
  }

  async #json(method, path, body) {
    const { response, requestId } = await this.#send(method, path, body);
    try {
      return await response.json();
    } catch (cause) {
      throw new AskVaultError("AskVault's answer could not be read", { status: response.status, code: "not_read", requestId, cause });
    }
  }

  async #send(method, path, body) {
    const headers = { authorization: `Bearer ${this.#apiKey}` };
    if (body) headers["content-type"] = "application/json";
    const { baseUrl, timeout, maxRetries, retryBase } = this.#options;
    for (let attempt = 0; ; attempt++) {
      let error;
      try {
        const response = await fetch(baseUrl + path, { method, headers, body: body && JSON.stringify(body), redirect: "manual", signal: AbortSignal.timeout(timeout) });
        const requestId = response.headers.get("x-request-id") ?? undefined;
        if (response.ok) return { response, requestId };
        error = await failure(response, requestId);
      } catch (cause) {
        error = new AskVaultError(`No answer from AskVault: ${cause.message}`, { code: "no_answer", cause });
      }
      const { status, detail } = error;
      const perMinute = status === 429 && /per-minute/i.test(detail);
      // A lost answer to a question may have used a credit already, so only the caller can decide to ask again.
      const retryable = perMinute || [500, 502, 503, 504].includes(status) || (method === "GET" && !status);
      if (!retryable || attempt >= maxRetries) throw error;
      // AskVault sends no Retry-After. Its docs say to back off for up to a minute after the per-minute limit.
      await sleep(Math.min(60_000, retryBase * (perMinute ? 8 : 1) * 2 ** attempt) * (0.75 + Math.random() / 4));
    }
  }
}

async function failure(response, requestId) {
  const { status } = response;
  const text = await response.text().catch(() => "");
  let detail;
  try {
    ({ detail } = JSON.parse(text));
  } catch {} // a proxy's error page
  const words = typeof detail === "string" ? detail : (detail?.message ?? (detail ? JSON.stringify(detail) : ""));
  return new AskVaultError(words || `AskVault answered ${status}`, { status, code: detail?.error_code, detail: words, requestId });
}

/** Returns the event when the signature is right and fresh, and throws otherwise. rawBody is the body as it arrived. */
export function verifyWebhook(rawBody, headers, secret, { tolerance = 300 } = {}) {
  if (!secret) throw new TypeError("verifyWebhook needs the endpoint's secret");
  const refuse = (why) => {
    throw new AskVaultError(`Webhook refused: ${why}`, { code: "bad_signature" });
  };
  const header = (name) => String((typeof headers.get === "function" ? headers.get(name) : headers[name]) ?? "");
  const timestamp = header("x-askvault-timestamp");
  const signature = /^sha256=([0-9a-f]{64})$/i.exec(header("x-askvault-signature"));
  if (!signature || !/^\d+$/.test(timestamp)) refuse("the signature is missing or malformed");
  const expected = createHmac("sha256", secret).update(`${timestamp}.`).update(rawBody).digest();
  if (!timingSafeEqual(expected, Buffer.from(signature[1], "hex"))) refuse("the signature is wrong");
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > tolerance) refuse("it is too old");
  return JSON.parse(Buffer.from(rawBody).toString());
}
