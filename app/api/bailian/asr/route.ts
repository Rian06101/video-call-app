import { NextResponse } from "next/server";
import { transcribeAudio } from "@/lib/bailian";
import { isRoomClosed } from "@/lib/format";
import { parseRoom } from "@/lib/parse-room";
import { getSupabaseServer } from "@/lib/supabase/server";
import { INVALID_LINK_MESSAGE } from "@/lib/types";

// base64 编码后长度上限约 8MB，防止超长录音或恶意请求。
const MAX_AUDIO_LENGTH = 8 * 1024 * 1024;

// 语音识别端点：接收前端录制的 base64 音频（data URL），转写为文字返回。
// 供微信等不支持 Web Speech API 的浏览器做「按住说话」兜底；识别用的百炼 Key 仅在服务端使用。
export async function POST(request: Request) {
  let body: { roomCode?: unknown; audio?: unknown };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "请求格式不正确" }, { status: 400 });
  }

  if (typeof body.roomCode !== "string" || !/^[A-Z0-9]{8}$/.test(body.roomCode)) {
    return NextResponse.json({ error: "房间码不正确" }, { status: 400 });
  }

  const audio = typeof body.audio === "string" ? body.audio : "";
  if (!audio.startsWith("data:audio/") || audio.length > MAX_AUDIO_LENGTH) {
    return NextResponse.json({ error: "录音数据无效" }, { status: 400 });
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

    const text = await transcribeAudio(audio);
    return NextResponse.json({ text });
  } catch (error) {
    const message = error instanceof Error ? error.message : "语音识别失败";
    return NextResponse.json({ error: message }, { status: 502 });
  }
}
