import type { IncomingMessage, ServerResponse } from "node:http";

/** Body limit for small control requests (commands, index actions, decisions). */
export const SMALL_BODY_BYTES = 64 * 1024;

export class BodyTooLarge extends Error {
  readonly status = 413;
  constructor() {
    super("request body too large");
  }
}

export class InvalidJson extends Error {
  readonly status = 400;
  constructor() {
    super("request body is not valid JSON");
  }
}

export type BodyError = BodyTooLarge | InvalidJson;

export const isBodyError = (err: unknown): err is BodyError => err instanceof BodyTooLarge || err instanceof InvalidJson;

/**
 * Reads and parses a JSON request body of at most `max` bytes; an empty body is `{}`. Throws {@link BodyTooLarge}
 * (413) or {@link InvalidJson} (400). An oversized body is drained, not buffered, so the client still gets the reply.
 */
export async function readJsonBody(req: IncomingMessage, max: number): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size <= max) chunks.push(chunk);
  }
  if (size > max) throw new BodyTooLarge();
  const text = Buffer.concat(chunks).toString("utf8");
  if (text.trim() === "") return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new InvalidJson();
  }
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}
