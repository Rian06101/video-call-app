import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/api";
import { getDefaultVoiceId } from "@/lib/bailian";

// 后台表单默认值：音色 ID 来自服务端环境变量。
// 人设与专属记忆已改为由客户在房间页自行填写，后台不再提供默认值。
export async function GET() {
  const denied = await requireAdmin();
  if (denied) return denied;

  return NextResponse.json({
    defaultVoiceId: getDefaultVoiceId(),
  });
}
