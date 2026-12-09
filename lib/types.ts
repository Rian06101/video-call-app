export const ROOM_STATUSES = ["pending", "active", "paused", "ended"] as const;

export type RoomStatus = (typeof ROOM_STATUSES)[number];

export type Room = {
  id: string;
  room_code: string;
  client_name: string;
  voice_id: string | null;
  system_prompt: string | null;
  // 客户专属记忆与特殊经历：创建房间时由管理员填写，通话时注入大模型上下文。
  memories: string | null;
  avatar_url: string | null;
  total_seconds: number;
  remaining_seconds: number;
  status: RoomStatus;
  created_at: string;
  last_tick_at: string | null;
};

export const STATUS_LABEL: Record<RoomStatus, string> = {
  pending: "未开始",
  active: "通话中",
  paused: "已暂停",
  ended: "已结束",
};

export const INVALID_LINK_MESSAGE = "通话链接已失效或时间已用尽";
