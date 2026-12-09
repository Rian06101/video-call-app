import { NextResponse } from "next/server";
import { generateReply, synthesizeSpeech, type ChatTurn } from "@/lib/bailian";
import { isRoomClosed } from "@/lib/format";
import { parseRoom } from "@/lib/parse-room";
import { DEFAULT_SYSTEM_PROMPT } from "@/lib/persona";
import { getSupabaseServer } from "@/lib/supabase/server";
import { INVALID_LINK_MESSAGE } from "@/lib/types";

// 只保留最近 6 轮（12 条）合法的对话消息，避免被超长历史拖慢。
function sanitizeHistory(value: unknown): ChatTurn[] {
  if (!Array.isArray(value)) return [];
  const turns: ChatTurn[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const role = (item as { role?: unknown }).role;
    const content = (item as { content?: unknown }).content;
    if ((role === "user" || role === "assistant") && typeof content === "string" && content.trim()) {
      turns.push({ role, content: content.trim().slice(0, 500) });
    }
  }
  return turns.slice(-12);
}

// 听->想->说 的一体化端点：前端把识别到的文字发来，这里生成短句并合成语音一起返回。
// 百炼 API Key 只在此服务端使用，绝不返回给前端。
export async function POST(request: Request) {
  let body: { roomCode?: unknown; text?: unknown; history?: unknown };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "请求格式不正确" }, { status: 400 });
  }

  if (typeof body.roomCode !== "string" || !/^[A-Z0-9]{8}$/.test(body.roomCode)) {
    return NextResponse.json({ error: "房间码不正确" }, { status: 400 });
  }

  const text = typeof body.text === "string" ? body.text.trim() : "";
  if (!text) {
    return NextResponse.json({ error: "没有识别到语音内容" }, { status: 400 });
  }
  const history = sanitizeHistory(body.history);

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

    const systemPrompt = room.system_prompt?.trim() || DEFAULT_SYSTEM_PROMPT;
    const reply = await generateReply(systemPrompt, history, text);
    const { base64, mime } = await synthesizeSpeech(reply, room.voice_id ?? "");

    return NextResponse.json({ reply, audio: `data:${mime};base64,${base64}` });
  } catch (error) {
    const message = error instanceof Error ? error.message : "生成回复失败";
    return NextResponse.json({ error: message }, { status: 502 });
  }
}
