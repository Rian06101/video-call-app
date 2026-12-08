import type { RoomStatus } from "@/lib/types";

export function formatDuration(totalSeconds: number) {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const minutes = Math.floor(safe / 60);
  const seconds = safe % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

export function displayedSeconds(
  remaining: number,
  status: RoomStatus,
  syncedAt: number,
  now: number,
) {
  if (status !== "active") return Math.max(0, remaining);
  const lag = now - syncedAt;
  if (lag < 0 || lag >= 2000) return Math.max(0, remaining);
  return Math.max(0, remaining - Math.floor(lag / 1000));
}

export function isRoomClosed(status: RoomStatus, remainingSeconds: number) {
  return status === "ended" || remainingSeconds <= 0;
}
