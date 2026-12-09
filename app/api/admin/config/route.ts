import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/api";
import { getDefaultVoiceId } from "@/lib/bailian";
import { DEFAULT_SYSTEM_PROMPT } from "@/lib/persona";

// 后台表单默认值：音色 ID 来自服务端环境变量，人设提示词是共享常量。
export async function GET() {
  const denied = await requireAdmin();
  if (denied) return denied;

  return NextResponse.json({
    defaultVoiceId: getDefaultVoiceId(),
    defaultSystemPrompt: DEFAULT_SYSTEM_PROMPT,
  });
}
