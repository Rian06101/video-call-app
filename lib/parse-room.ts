import { ROOM_STATUSES, type Room, type RoomStatus } from "@/lib/types";

function isStatus(value: unknown): value is RoomStatus {
  return typeof value === "string" && ROOM_STATUSES.includes(value as RoomStatus);
}

export function parseRoom(data: unknown): Room | null {
  const row = Array.isArray(data) ? data[0] : data;
  if (!row || typeof row !== "object") return null;

  const candidate = row as Record<string, unknown>;
  if (typeof candidate.id !== "string") return null;
  if (typeof candidate.room_code !== "string") return null;
  if (typeof candidate.client_name !== "string") return null;
  if (typeof candidate.total_seconds !== "number") return null;
  if (typeof candidate.remaining_seconds !== "number") return null;
  if (!isStatus(candidate.status)) return null;
  if (typeof candidate.created_at !== "string") return null;

  return {
    id: candidate.id,
    room_code: candidate.room_code,
    client_name: candidate.client_name,
    voice_id: typeof candidate.voice_id === "string" ? candidate.voice_id : null,
    system_prompt: typeof candidate.system_prompt === "string" ? candidate.system_prompt : null,
    memories: typeof candidate.memories === "string" ? candidate.memories : null,
    avatar_url: typeof candidate.avatar_url === "string" ? candidate.avatar_url : null,
    total_seconds: candidate.total_seconds,
    remaining_seconds: candidate.remaining_seconds,
    status: candidate.status,
    created_at: candidate.created_at,
    last_tick_at: typeof candidate.last_tick_at === "string" ? candidate.last_tick_at : null,
  };
}
