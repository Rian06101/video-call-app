import { NextResponse } from "next/server";
import { callRoomRpc, requireAdmin } from "@/lib/api";
import { warmAvatarRoom } from "@/lib/avatar";
import { randomInt } from "crypto";

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function makeRoomCode() {
  let code = "";
  for (let i = 0; i < 8; i += 1) {
    code += ALPHABET[randomInt(ALPHABET.length)];
  }
  return code;
}

// 后台只负责“发卡”：客户备注、时长、音色、头像。人设与专属记忆一律留空，
// 由客户在房间页自己填写，业务上做到“后台纯发卡、客户自己填资料”。
export async function POST(request: Request) {
  const denied = await requireAdmin();
  if (denied) return denied;

  let body: {
    clientName?: unknown;
    minutes?: unknown;
    voiceId?: unknown;
    avatarUrl?: unknown;
  };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "请求格式不正确" }, { status: 400 });
  }

  const clientName = typeof body.clientName === "string" ? body.clientName.trim() : "";
  const voiceId = typeof body.voiceId === "string" ? body.voiceId.trim() : "";
  const avatarUrl = typeof body.avatarUrl === "string" ? body.avatarUrl.trim() : "";
  const minutes = typeof body.minutes === "number" ? body.minutes : Number(body.minutes);
  if (!clientName) {
    return NextResponse.json({ error: "请填写客户备注" }, { status: 400 });
  }
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 10080) {
    return NextResponse.json({ error: "可用分钟数需为 1 到 10080 的整数" }, { status: 400 });
  }

  let lastError: Error | null = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const room = await callRoomRpc("create_room", {
        p_room_code: makeRoomCode(),
        p_client_name: clientName,
        p_total_seconds: minutes * 60,
        p_voice_id: voiceId,
        // 人设与专属记忆留空，等客户在房间页自行填写。
        p_system_prompt: "",
        p_avatar_url: avatarUrl,
      });
      // 有头像时顺带让 4090 引擎预生成数字人特征，客户进房即可直接出画面。
      if (avatarUrl) await warmAvatarRoom(room.room_code, avatarUrl);
      return NextResponse.json({ room });
    } catch (error) {
      lastError = error instanceof Error ? error : new Error("创建房间失败");
      if (!/duplicate|unique/i.test(lastError.message)) break;
    }
  }

  return NextResponse.json({ error: lastError?.message ?? "创建房间失败" }, { status: 500 });
}
