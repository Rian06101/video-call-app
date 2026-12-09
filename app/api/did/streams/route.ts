import { NextResponse } from "next/server";

// D-ID Streams（照片驱动的数字人实时视频）服务端代理。
// API Key 只放在服务端环境变量 DID_API_KEY，绝不暴露给浏览器；前端只负责 WebRTC 协商与播放。
// 未配置或任一环节失败时，前端会平滑降级为带呼吸/说话动画的亲人头像，保证手机和微信浏览器可用。

const DID_BASE = "https://api.d-id.com";
// D-ID 自带 TTS 的中文音色：没有配置 DID_VOICE_ID 时用它来驱动口型和说话。
const DEFAULT_DID_VOICE = "zh-CN-XiaoxiaoNeural";
// stream_id / session_id 只允许安全字符，避免拼接进 URL 时被注入。
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

function didAuthHeader() {
  const key = (process.env.DID_API_KEY ?? "").trim();
  return key ? `Basic ${key}` : "";
}

async function didFetch(path: string, init: RequestInit) {
  return fetch(`${DID_BASE}${path}`, {
    ...init,
    headers: {
      Authorization: didAuthHeader(),
      "Content-Type": "application/json",
    },
    cache: "no-store",
  });
}

function upstreamError(status: number, detail: string) {
  return NextResponse.json(
    { error: detail.slice(0, 300) || "D-ID 请求失败" },
    { status: status === 429 ? 429 : 502 },
  );
}

export async function POST(request: Request) {
  if (!didAuthHeader()) {
    return NextResponse.json({ error: "D-ID 未配置（缺少 DID_API_KEY）" }, { status: 503 });
  }

  let body: {
    action?: unknown;
    sourceUrl?: unknown;
    streamId?: unknown;
    sessionId?: unknown;
    answer?: unknown;
    candidate?: unknown;
    text?: unknown;
  };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "请求格式不正确" }, { status: 400 });
  }

  const action = typeof body.action === "string" ? body.action : "";
  const streamId = typeof body.streamId === "string" && ID_PATTERN.test(body.streamId) ? body.streamId : "";
  const sessionId = typeof body.sessionId === "string" && ID_PATTERN.test(body.sessionId) ? body.sessionId : "";

  if (action === "create") {
    const sourceUrl = typeof body.sourceUrl === "string" ? body.sourceUrl.trim() : "";
    if (!/^https?:\/\//.test(sourceUrl)) {
      return NextResponse.json({ error: "亲人头像地址无效（需公网可访问的图片链接）" }, { status: 400 });
    }
    const res = await didFetch("/talks/streams", {
      method: "POST",
      body: JSON.stringify({ source_url: sourceUrl }),
    });
    if (!res.ok) return upstreamError(res.status, await res.text().catch(() => ""));
    const data = (await res.json()) as {
      id?: string;
      session_id?: string;
      offer?: unknown;
      ice_servers?: unknown;
    };
    return NextResponse.json({
      id: data.id,
      session_id: data.session_id,
      offer: data.offer,
      ice_servers: data.ice_servers ?? [],
    });
  }

  if (!streamId || !sessionId) {
    return NextResponse.json({ error: "数字人会话参数缺失" }, { status: 400 });
  }

  if (action === "sdp") {
    const res = await didFetch(`/talks/streams/${streamId}/sdp`, {
      method: "POST",
      body: JSON.stringify({ answer: body.answer, session_id: sessionId }),
    });
    if (!res.ok) return upstreamError(res.status, await res.text().catch(() => ""));
    return NextResponse.json({ ok: true });
  }

  if (action === "ice") {
    const res = await didFetch(`/talks/streams/${streamId}/ice`, {
      method: "POST",
      body: JSON.stringify({ candidate: body.candidate, session_id: sessionId }),
    });
    if (!res.ok) return upstreamError(res.status, await res.text().catch(() => ""));
    return NextResponse.json({ ok: true });
  }

  if (action === "talk") {
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!text) return NextResponse.json({ error: "缺少要说的内容" }, { status: 400 });
    const voiceId = (process.env.DID_VOICE_ID ?? "").trim() || DEFAULT_DID_VOICE;
    const res = await didFetch(`/talks/streams/${streamId}`, {
      method: "POST",
      body: JSON.stringify({
        session_id: sessionId,
        script: {
          type: "text",
          input: text,
          provider: { type: "microsoft", voice_id: voiceId },
        },
        config: { stitch: true, fluent: true, pad_audio: 0 },
      }),
    });
    if (!res.ok) return upstreamError(res.status, await res.text().catch(() => ""));
    return NextResponse.json({ ok: true });
  }

  if (action === "close") {
    const res = await didFetch(
      `/talks/streams/${streamId}?session_id=${encodeURIComponent(sessionId)}`,
      { method: "DELETE" },
    );
    return NextResponse.json({ ok: res.ok });
  }

  return NextResponse.json({ error: "未知操作" }, { status: 400 });
}
