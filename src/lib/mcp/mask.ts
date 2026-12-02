import "server-only";

import { createHash } from "node:crypto";

/**
 * Privacy masking helpers for MCP analytics responses.
 *
 * Every tool output must pass customer identifiers through these functions.
 * Raw userIds, full names, full phone numbers, full emails, street addresses,
 * full pincodes, tracking numbers, payment/provider IDs, rawPayload, and notes
 * must NEVER be returned.
 */

export function customerKey(userId: string): string {
  const secret = process.env.MCP_SECRET ?? "";
  return createHash("sha256")
    .update(`${userId}${secret}`)
    .digest("hex")
    .slice(0, 12);
}

export function maskName(name: string | null | undefined): string | null {
  if (!name) return null;
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return null;
  if (parts.length === 1) return parts[0];
  const first = parts[0];
  const lastInitial = parts[parts.length - 1][0]?.toUpperCase();
  return lastInitial ? `${first} ${lastInitial}.` : first;
}

export function maskMobile(mobile: string | null | undefined): string | null {
  if (!mobile) return null;
  const digits = mobile.replace(/\D/g, "");
  if (digits.length < 4) return "******";
  const last4 = digits.slice(-4);
  const countryCode = digits.length > 10 ? digits.slice(0, digits.length - 10) : "91";
  return `${countryCode}******${last4}`;
}

export function maskEmail(email: string | null | undefined): string | null {
  if (!email) return null;
  const trimmed = email.trim();
  const atIndex = trimmed.indexOf("@");
  if (atIndex <= 0) return "***";
  const firstChar = trimmed[0];
  const domain = trimmed.slice(atIndex + 1);
  return `${firstChar}***@${domain}`;
}

export function maskLocation(
  city: string | null | undefined,
  state: string | null | undefined,
  pincode: string | null | undefined,
): {
  city: string | null;
  state: string | null;
  pincodePrefix: string | null;
} {
  const cleanPin = pincode ? pincode.replace(/\D/g, "") : "";
  return {
    city: city?.trim() || null,
    state: state?.trim() || null,
    pincodePrefix: cleanPin.length >= 3 ? cleanPin.slice(0, 3) : null,
  };
}
