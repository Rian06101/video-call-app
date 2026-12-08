import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { ADMIN_COOKIE, isAdminSession } from "@/lib/admin-session";

export async function GET() {
  const password = process.env.ADMIN_PASSWORD;
  const jar = await cookies();
  const token = jar.get(ADMIN_COOKIE)?.value;
  if (!password || !isAdminSession(token, password)) {
    return NextResponse.json({ ok: false }, { status: 401 });
  }
  return NextResponse.json({ ok: true });
}
