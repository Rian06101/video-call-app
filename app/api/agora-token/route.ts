import { NextResponse } from "next/server";
import { RtcRole, RtcTokenBuilder } from "agora-token";
import { isRoomClosed } from "@/lib/format";
import { parseRoom } from "@/lib/parse-room";
import { getSupabaseServer } from "@/lib/supabase/server";
import { INVALID_LINK_MESSAGE } from "@/lib/types";

export async function POST(request: Request) {
  const appId = process.env.NEXT_PUBLIC_AGORA_APP_ID;
  const appCertificate = process.env.AGORA_APP_CERTIFICATE;
  if (!appId || !appCertificate) {
    return NextResponse.json({ error: "服务器未配置声网 App ID 或 Certificate" }, { status: 500 });
  }

  let body: { roomCode?: unknown; uid?: unknown };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "请求格式不正确" }, { status: 400 });
  }

  if (typeof body.roomCode !== "string" || !/^[A-Z0-9]{8}$/.test(body.roomCode)) {
    return NextResponse.json({ error: "房间码不正确" }, { status: 400 });
  }

  const uid = typeof body.uid === "number" ? body.uid : Number(body.uid);
  if (!Number.isInteger(uid) || uid < 1 || uid > 4294967295) {
    return NextResponse.json({ error: "uid 不正确" }, { status: 400 });
  }

  try {
    const supabase = getSupabaseServer();
    const { data, error } = await supabase
      .from("rooms")
      .select("*")
      .eq("room_code", body.roomCode)
      .maybeSingle();

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    const room = parseRoom(data);
    if (!room || isRoomClosed(room.status, room.remaining_seconds)) {
      return NextResponse.json({ error: INVALID_LINK_MESSAGE }, { status: 403 });
    }

    const expireSeconds = 23 * 60 * 60;
    const token = RtcTokenBuilder.buildTokenWithUid(
      appId,
      appCertificate,
      room.room_code,
      uid,
      RtcRole.PUBLISHER,
      expireSeconds,
      expireSeconds,
    );

    // 一次请求同时返回房间信息与 Token，避免前端再单独查一次房间（减少一轮往返）。
    return NextResponse.json({ token, appId, uid, channel: room.room_code, room });
  } catch (error) {
    const message = error instanceof Error ? error.message : "签发 Token 失败";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
