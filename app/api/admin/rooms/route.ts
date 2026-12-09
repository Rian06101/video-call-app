import { NextResponse } from "next/server";
import { callRoomRpc, requireAdmin } from "@/lib/api";
import { randomInt } from "crypto";

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function makeRoomCode() {
  let code = "";
  for (let i = 0; i < 8; i += 1) {
    code += ALPHABET[randomInt(ALPHABET.length)];
  }
  return code;
}

export async function POST(request: Request) {
  const denied = await requireAdmin();
  if (denied) return denied;

  let body: {
    clientName?: unknown;
    minutes?: unknown;
    voiceId?: unknown;
    systemPrompt?: unknown;
    avatarUrl?: unknown;
    memories?: unknown;
  };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "请求格式不正确" }, { status: 400 });
  }

  const clientName = typeof body.clientName === "string" ? body.clientName.trim() : "";
  const voiceId = typeof body.voiceId === "string" ? body.voiceId.trim() : "";
  const systemPrompt = typeof body.systemPrompt === "string" ? body.systemPrompt.trim() : "";
  const avatarUrl = typeof body.avatarUrl === "string" ? body.avatarUrl.trim() : "";
  const memories = typeof body.memories === "string" ? body.memories.trim() : "";
  const minutes = typeof body.minutes === "number" ? body.minutes : Number(body.minutes);
  if (!clientName) {
    return NextResponse.json({ error: "请填写客户备注" }, { status: 400 });
  }
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 10080) {
    return NextResponse.json({ error: "可用分钟数需为 1 到 10080 的整数" }, { status: 400 });
  }

  let lastError: Error | null = null;
  // 自动兼容旧库：若数据库尚未执行新版 SQL（create_room 缺少 p_memories 参数），
  // 则自动降级为不带专属记忆创建，保证后台创建房间不被阻断。
  let includeMemories = true;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const args: Record<string, string | number | null> = {
        p_room_code: makeRoomCode(),
        p_client_name: clientName,
        p_total_seconds: minutes * 60,
        p_voice_id: voiceId,
        p_system_prompt: systemPrompt,
        p_avatar_url: avatarUrl,
      };
      if (includeMemories) args.p_memories = memories;
      const room = await callRoomRpc("create_room", args);
      return NextResponse.json({ room });
    } catch (error) {
      lastError = error instanceof Error ? error : new Error("创建房间失败");
      if (includeMemories && /p_memories|could not find the function|schema cache/i.test(lastError.message)) {
        includeMemories = false;
        continue;
      }
      if (!/duplicate|unique/i.test(lastError.message)) break;
    }
  }

  return NextResponse.json({ error: lastError?.message ?? "创建房间失败" }, { status: 500 });
}
