import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { ADMIN_COOKIE, isAdminSession } from "@/lib/admin-session";
import { parseRoom } from "@/lib/parse-room";
import type { Room } from "@/lib/types";
import { getSupabaseServer } from "@/lib/supabase/server";

export async function requireAdmin() {
  const password = process.env.ADMIN_PASSWORD;
  const jar = await cookies();
  const token = jar.get(ADMIN_COOKIE)?.value;
  if (!password || !isAdminSession(token, password)) {
    return NextResponse.json({ error: "未登录或密码已失效" }, { status: 401 });
  }
  return null;
}

export async function callRoomRpc(fn: string, args: Record<string, string | number | null>) {
  const supabase = getSupabaseServer();
  const { data, error } = await supabase.rpc(fn, args);
  if (error) {
    throw new Error(error.message);
  }
  const room = parseRoom(data);
  if (!room) {
    throw new Error("房间不存在");
  }
  return room;
}

export function roomJson(room: Room, status = 200) {
  return NextResponse.json({ room }, { status });
}
