import { NextResponse } from "next/server";
import { transcribeAudio } from "@/lib/bailian";

// base64 编码后长度上限约 8MB，防止超长录音或恶意请求。
const MAX_AUDIO_LENGTH = 8 * 1024 * 1024;

// 语音识别端点：接收前端录制的 base64 音频（data URL），转写为文字返回。
// 供微信等不支持 Web Speech API 的浏览器做「按住说话」兜底；识别用的百炼 Key 仅在服务端使用。
// 房间配置校验已前移到前端首次加载，这里不再逐句查库，省掉一次数据库往返以压低首字延迟。
export async function POST(request: Request) {
  let body: { audio?: unknown };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "请求格式不正确" }, { status: 400 });
  }

  const audio = typeof body.audio === "string" ? body.audio : "";
  if (!audio.startsWith("data:audio/") || audio.length > MAX_AUDIO_LENGTH) {
    return NextResponse.json({ error: "录音数据无效" }, { status: 400 });
  }

  try {
    const text = await transcribeAudio(audio);
    return NextResponse.json({ text });
  } catch (error) {
    const message = error instanceof Error ? error.message : "语音识别失败";
    return NextResponse.json({ error: message }, { status: 502 });
  }
}
