import { createHmac, timingSafeEqual } from "crypto";

export type RealtimeTokenRole = "OWNER" | "EDITOR" | "VIEWER";

export interface RealtimeTokenPayload {
  userId: string;
  workspaceId: string;
  role: RealtimeTokenRole;
  iat: number;
  exp: number;
}

export const REALTIME_TOKEN_TTL_SECONDS = 60;

const VALID_ROLES = new Set<RealtimeTokenRole>(["OWNER", "EDITOR", "VIEWER"]);

export function getRealtimeAuthSecret(): string {
  const secret = process.env.REALTIME_AUTH_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error(
      "REALTIME_AUTH_SECRET must be set and at least 32 characters long."
    );
  }
  return secret;
}

function base64UrlEncode(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

function computeSignature(encodedPayload: string, secret: string): Buffer {
  return createHmac("sha256", secret).update(encodedPayload).digest();
}

export function signRealtimeToken(
  input: {
    userId: string;
    workspaceId: string;
    role: RealtimeTokenRole;
  },
  secret: string,
  ttlSeconds: number = REALTIME_TOKEN_TTL_SECONDS
): { token: string; expiresAt: number } {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const exp = nowSeconds + ttlSeconds;
  const payload: RealtimeTokenPayload = {
    userId: input.userId,
    workspaceId: input.workspaceId,
    role: input.role,
    iat: nowSeconds,
    exp,
  };

  const encodedPayload = base64UrlEncode(JSON.stringify(payload));
  const signature = base64UrlEncode(computeSignature(encodedPayload, secret));

  return {
    token: `${encodedPayload}.${signature}`,
    expiresAt: exp * 1000,
  };
}

export function verifyRealtimeToken(
  token: string,
  secret: string
): RealtimeTokenPayload {
  if (typeof token !== "string") {
    throw new Error("Missing realtime token");
  }

  const parts = token.split(".");
  if (parts.length !== 2) {
    throw new Error("Invalid realtime token format");
  }

  const [encodedPayload, encodedSignature] = parts;
  if (!encodedPayload || !encodedSignature) {
    throw new Error("Invalid realtime token format");
  }

  const expectedSig = computeSignature(encodedPayload, secret);
  let providedSig: Buffer;
  try {
    providedSig = Buffer.from(encodedSignature, "base64url");
  } catch {
    throw new Error("Invalid realtime token signature");
  }

  if (
    providedSig.length !== expectedSig.length ||
    !timingSafeEqual(providedSig, expectedSig)
  ) {
    throw new Error("Invalid realtime token signature");
  }

  let parsed: Partial<RealtimeTokenPayload>;
  try {
    parsed = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8"));
  } catch {
    throw new Error("Invalid realtime token payload");
  }

  if (
    typeof parsed.userId !== "string" ||
    !parsed.userId ||
    typeof parsed.workspaceId !== "string" ||
    !parsed.workspaceId ||
    typeof parsed.role !== "string" ||
    !VALID_ROLES.has(parsed.role as RealtimeTokenRole) ||
    typeof parsed.iat !== "number" ||
    typeof parsed.exp !== "number"
  ) {
    throw new Error("Malformed realtime token payload");
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  if (parsed.exp <= nowSeconds) {
    throw new Error("Realtime token expired");
  }

  return parsed as RealtimeTokenPayload;
}
