import { createHash, createHmac, timingSafeEqual } from "crypto";

export const ADMIN_COOKIE = "admin_session";

function digestEqual(a: string, b: string) {
  const left = createHash("sha256").update(a).digest();
  const right = createHash("sha256").update(b).digest();
  return timingSafeEqual(left, right);
}

export function passwordsMatch(input: string, expected: string) {
  return digestEqual(input, expected);
}

export function signAdminSession(password: string) {
  return createHmac("sha256", password).update("video-call-admin-v1").digest("hex");
}

export function isAdminSession(token: string | undefined, password: string | undefined) {
  if (!token || !password) return false;
  return digestEqual(token, signAdminSession(password));
}
