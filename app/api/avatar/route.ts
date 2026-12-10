import { NextResponse } from "next/server";
import { avatarServerBase, avatarWsUrl, callAvatarServer } from "@/lib/avatar";

// 数字人服务代理：浏览器只与本域名通信，由服务端转发到 4090 引擎，规避 CORS。
// 引擎不可用/未配置时统一返回 ok:false，通话页会平滑降级为呼吸头像。

type Body = {
  action?: unknown;
  roomId?: unknown;
  photoUrl?: unknown;
  audio?: unknown;
};

const ROOM_RE = /^[A-Za-z0-9_-]{1,64}$/;

function bad(error: string, status = 400) {
  return NextResponse.json({ ok: false, error }, { status });
}

export async function POST(request: Request) {
  const base = avatarServerBase();
  if (!base) return NextResponse.json({ ok: false, error: "avatar_not_configured" });

  let body: Body;
  try {
    body = (await request.json()) as Body;
  } catch {
    return bad("bad_request");
  }

  const action = typeof body.action === "string" ? body.action : "";
  const roomId = typeof body.roomId === "string" ? body.roomId.trim() : "";
  if (!ROOM_RE.test(roomId)) return bad("invalid_room");

  if (action === "init") {
    const photoUrl = typeof body.photoUrl === "string" ? body.photoUrl.trim() : "";
    if (!photoUrl) return bad("photo_required");
    const data = await callAvatarServer("/avatar/init?async=1", { roomId, photoUrl }, 8000);
    return NextResponse.json({ ok: Boolean(data?.ok), pending: Boolean(data?.pending) });
  }

  if (action === "status") {
    const data = await callAvatarServer("/avatar/status", { roomId }, 8000);
    const wsPath = typeof data?.wsPath === "string" ? data.wsPath : "";
    return NextResponse.json({
      ok: true,
      ready: data?.ready === true,
      modelReady: data?.modelReady === true,
      wsUrl: wsPath ? avatarWsUrl(base, wsPath) : "",
    });
  }

  if (action === "speak") {
    const audio = typeof body.audio === "string" ? body.audio : "";
    if (!audio || audio.length > 8_000_000) return bad("invalid_audio");
    const data = await callAvatarServer("/avatar/speak", { roomId, audio }, 20000);
    return NextResponse.json({ ok: Boolean(data?.ok) });
  }

  if (action === "flush" || action === "close") {
    const path = action === "close" ? "/avatar/close" : "/avatar/flush";
    const data = await callAvatarServer(path, { roomId }, 8000);
    return NextResponse.json({ ok: Boolean(data?.ok) });
  }

  return bad("unknown_action");
}
