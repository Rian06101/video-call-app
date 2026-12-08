import { NextResponse } from "next/server";
import { callRoomRpc, requireAdmin, roomJson } from "@/lib/api";

const ACTIONS = {
  toggle: "admin_toggle_pause",
  add_minute: "admin_add_minute",
  end: "admin_end_room",
} as const;

type ActionName = keyof typeof ACTIONS;

function isAction(value: unknown): value is ActionName {
  return value === "toggle" || value === "add_minute" || value === "end";
}

export async function POST(request: Request) {
  const denied = await requireAdmin();
  if (denied) return denied;

  let body: { roomCode?: unknown; action?: unknown };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "请求格式不正确" }, { status: 400 });
  }

  if (typeof body.roomCode !== "string" || !/^[A-Z0-9]{8}$/.test(body.roomCode)) {
    return NextResponse.json({ error: "房间码不正确" }, { status: 400 });
  }
  if (!isAction(body.action)) {
    return NextResponse.json({ error: "不支持的操作" }, { status: 400 });
  }

  try {
    const room = await callRoomRpc(ACTIONS[body.action], { p_room_code: body.roomCode });
    return roomJson(room);
  } catch (error) {
    const message = error instanceof Error ? error.message : "操作失败";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
