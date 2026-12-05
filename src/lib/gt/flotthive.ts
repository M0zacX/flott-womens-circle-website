// Forwards successful Grand Table submissions to FlottHive ingest. Server-only — never import from client code.
// Contract: /workspace/repos/flotthive/docs/INGEST.md

const SITE_KEY = "fwc";

export type FlottHiveEnv = {
  FLOTTHIVE_INGEST_URL?: string;
  FLOTTHIVE_INGEST_SECRET?: string;
  GT_TEST_SUBJECTS?: string;
};

export type FlottHiveWaitUntil = { waitUntil(promise: Promise<unknown>): void };

export type ForwardSubmissionParams = {
  env: FlottHiveEnv;
  ctx?: FlottHiveWaitUntil;
  formKey: string;
  submissionId: string;
  data: Record<string, string>;
  createdAt: string;
  request: Request;
};

async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return Array.from(new Uint8Array(signature))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export async function signFlottHiveBody(secret: string, timestamp: number, rawBody: string): Promise<string> {
  return `v1=${await hmacSha256Hex(secret, `${timestamp}.${rawBody}`)}`;
}

export async function postToFlottHive(
  ingestUrl: string,
  secret: string,
  formKey: string,
  idempotencyKey: string,
  payload: unknown,
  signal?: AbortSignal
): Promise<Response> {
  const rawBody = JSON.stringify(payload);
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = await signFlottHiveBody(secret, timestamp, rawBody);

  return fetch(`${ingestUrl.replace(/\/+$/, "")}/api/ingest/${SITE_KEY}/${formKey}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-FH-Timestamp": String(timestamp),
      "X-FH-Signature": signature,
      "Idempotency-Key": idempotencyKey,
    },
    body: rawBody,
    signal,
  });
}

export type TicketFields = { ticketUrl?: string; ticketToken?: string };

const TICKET_TOKEN_RE = /^[a-f0-9]{40}$/;
const TICKET_URL_PREFIXES = ["https://app.flotthive.com/t/", "https://hive.flottwomenscircle.com/t/"];

/** Pure parser/validator for the ticket fields FlottHive returns on ingest. Returns the fields only
 * when ticket_token is 40 hex chars and ticket_url uses a known prefix and contains that token;
 * anything else yields {}. No I/O, so it can be unit-tested directly (scripts/test-qr-forward.mjs). */
export function parseTicketFields(json: unknown): TicketFields {
  if (!json || typeof json !== "object") return {};
  const { ticket_token: token, ticket_url: url } = json as Record<string, unknown>;
  if (typeof token !== "string" || typeof url !== "string") return {};
  if (!TICKET_TOKEN_RE.test(token)) return {};
  if (!TICKET_URL_PREFIXES.some((prefix) => url.startsWith(prefix))) return {};
  if (!url.includes(token)) return {};
  return { ticketUrl: url, ticketToken: token };
}

function buildIngestPayload(params: ForwardSubmissionParams, env: FlottHiveEnv) {
  return {
    data: params.data,
    submitted_at: params.createdAt,
    source_url: resolveSourceUrl(params.request),
    utm: extractUtm(params.request, params.data),
    is_test: env.GT_TEST_SUBJECTS === "true",
  };
}

/** base64-encode binary without blowing the call stack on multi-MB files. */
function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** Uploads a badge headshot to FlottHive's signed photo-ingest endpoint and returns the hosted URL,
 * or null on any failure (a missing photo must never block the registration). Authenticated by the
 * same per-site HMAC secret as form forwarding. */
export async function uploadPhotoToFlottHive(ingestUrl: string, secret: string, photo: File): Promise<string | null> {
  try {
    const bytes = new Uint8Array(await photo.arrayBuffer());
    const rawBody = JSON.stringify({ dataBase64: toBase64(bytes) });
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = await signFlottHiveBody(secret, timestamp, rawBody);
    const res = await fetch(`${ingestUrl.replace(/\/+$/, "")}/api/ingest/${SITE_KEY}/photo`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-FH-Timestamp": String(timestamp),
        "X-FH-Signature": signature,
      },
      body: rawBody,
    });
    if (!res.ok) {
      console.error(`FlottHive photo upload failed: ${res.status} ${res.statusText}`);
      return null;
    }
    const json = (await res.json()) as { url?: unknown };
    return typeof json.url === "string" ? json.url : null;
  } catch (error) {
    console.error("FlottHive photo upload failed", error);
    return null;
  }
}

function extractUtm(request: Request, data: Record<string, string>): Record<string, string> {
  const utm: Record<string, string> = {};
  const url = new URL(request.url);
  for (const [key, value] of url.searchParams) {
    if (key.startsWith("utm_")) utm[key] = value;
  }
  for (const [key, value] of Object.entries(data)) {
    if (key.startsWith("utm_")) utm[key] = value;
  }
  return utm;
}

function resolveSourceUrl(request: Request): string {
  const referer = request.headers.get("referer");
  if (referer) {
    try {
      const refererUrl = new URL(referer);
      if (refererUrl.protocol === "https:") return referer;
    } catch {
      // fall through to origin fallback
    }
  }
  return `${new URL(request.url).origin}/grand-table/`;
}

/** Fire-and-forget; a forwarding failure must never affect the submitter's response. */
export function forwardGrandTableSubmission(params: ForwardSubmissionParams): void {
  const { env, ctx } = params;
  const ingestUrl = env.FLOTTHIVE_INGEST_URL;
  const secret = env.FLOTTHIVE_INGEST_SECRET;

  if (!ingestUrl || !secret) {
    console.warn("FlottHive forwarding skipped: FLOTTHIVE_INGEST_URL/FLOTTHIVE_INGEST_SECRET not configured");
    return;
  }

  const payload = buildIngestPayload(params, env);

  const promise = postToFlottHive(ingestUrl, secret, params.formKey, params.submissionId, payload)
    .then((response) => {
      if (!response.ok) {
        console.error(`FlottHive forwarding failed: ${response.status} ${response.statusText}`);
      }
    })
    .catch((error) => {
      console.error("FlottHive forwarding failed", error);
    });

  if (ctx?.waitUntil) {
    ctx.waitUntil(promise);
  }
}

const FORWARD_TIMEOUT_MS = 6000;

/** Awaited forward used when the guest's response needs the ticket back immediately. Signs and POSTs
 * the same ingest body (same idempotency key, so a later retry returns the same ticket) but bounds
 * the wait with a 6s AbortController. Never throws: on timeout, network error or non-2xx it returns
 * {} and, for the timeout/error case, schedules the regular fire-and-forget forward via ctx.waitUntil
 * so FlottHive still ingests in the background. */
export async function forwardGrandTableSubmissionAwait(params: ForwardSubmissionParams): Promise<TicketFields> {
  const { env } = params;
  const ingestUrl = env.FLOTTHIVE_INGEST_URL;
  const secret = env.FLOTTHIVE_INGEST_SECRET;

  if (!ingestUrl || !secret) {
    console.warn("FlottHive forwarding skipped: FLOTTHIVE_INGEST_URL/FLOTTHIVE_INGEST_SECRET not configured");
    return {};
  }

  const payload = buildIngestPayload(params, env);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FORWARD_TIMEOUT_MS);

  try {
    const response = await postToFlottHive(ingestUrl, secret, params.formKey, params.submissionId, payload, controller.signal);
    if (!response.ok) {
      console.error(`FlottHive forwarding failed: ${response.status} ${response.statusText}`);
      return {};
    }
    const json = await response.json().catch(() => null);
    return parseTicketFields(json);
  } catch (error) {
    console.error("FlottHive forwarding failed (awaited)", error);
    // Timed out or failed before we got the ticket. Complete the forward in the background with the
    // same idempotency key so FlottHive still ingests it (ingest is idempotent on submissionId).
    forwardGrandTableSubmission(params);
    return {};
  } finally {
    clearTimeout(timer);
  }
}
