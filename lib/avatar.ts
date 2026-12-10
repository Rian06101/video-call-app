// 数字人（MuseTalk）服务端代理工具：所有请求只在 Next.js 服务端发起，避免浏览器跨域。

export function avatarServerBase(): string | null {
  const base = (process.env.AVATAR_SERVER_URL ?? "").trim().replace(/\/+$/, "");
  return base || null;
}

export function avatarWsUrl(base: string, wsPath: string) {
  const wsBase = base.replace(/^https:/i, "wss:").replace(/^http:/i, "ws:");
  return `${wsBase}${wsPath.startsWith("/") ? "" : "/"}${wsPath}`;
}

export type AvatarResponse = {
  ok?: boolean;
  pending?: boolean;
  ready?: boolean;
  modelReady?: boolean;
  wsPath?: string;
  error?: string;
};

// 返回 null 表示未配置 AVATAR_SERVER_URL 或网络失败，调用方应静默降级。
export async function callAvatarServer(
  path: string,
  body: Record<string, unknown>,
  timeoutMs = 10000,
): Promise<AvatarResponse | null> {
  const base = avatarServerBase();
  if (!base) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${base}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
      cache: "no-store",
    });
    const data = (await response.json().catch(() => null)) as AvatarResponse | null;
    return data;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// 后台创建房间后异步预热：提前下载照片并生成数字人特征，客户进房时秒开。
export async function warmAvatarRoom(roomCode: string, photoUrl: string) {
  await callAvatarServer("/avatar/init?async=1", { roomId: roomCode, photoUrl }, 4000);
}
