"use client";

import { useEffect, useRef, useState } from "react";
import type { AgentManager } from "@d-id/client-sdk";
import { displayedSeconds, formatDuration, isRoomClosed } from "@/lib/format";
import { parseRoom } from "@/lib/parse-room";
import { getSupabaseBrowser, hasPublicSupabaseEnv } from "@/lib/supabase/browser";
import { INVALID_LINK_MESSAGE, STATUS_LABEL, type Room } from "@/lib/types";

type Phase = "loading" | "live" | "blocked";
type AgentPhase = "idle" | "connecting" | "connected";

const BLOCKED = INVALID_LINK_MESSAGE;

export default function CallRoom({ roomCode }: { roomCode: string }) {
  const codeValid = /^[A-Z0-9]{8}$/.test(roomCode);
  const supabaseReady = hasPublicSupabaseEnv();
  const clientKey = process.env.NEXT_PUBLIC_DID_CLIENT_KEY ?? "";
  const defaultAgentId = process.env.NEXT_PUBLIC_DID_DEFAULT_AGENT_ID ?? "";

  const [phase, setPhase] = useState<Phase>(codeValid && supabaseReady ? "loading" : "blocked");
  const [message, setMessage] = useState(() => {
    if (!codeValid) return BLOCKED;
    if (!supabaseReady) return "缺少 Supabase 环境变量，无法校验房间。";
    return "";
  });
  const [room, setRoom] = useState<Room | null>(null);
  const [syncedAt, setSyncedAt] = useState(() => Date.now());
  const [now, setNow] = useState(() => Date.now());
  const [agentPhase, setAgentPhase] = useState<AgentPhase>("idle");
  const [agentError, setAgentError] = useState("");
  const [micMuted, setMicMuted] = useState(true);
  const [micBusy, setMicBusy] = useState(false);
  const [localError, setLocalError] = useState("");

  const agentRef = useRef<AgentManager | null>(null);
  const agentVideoRef = useRef<HTMLVideoElement>(null);
  const localVideoRef = useRef<HTMLVideoElement>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const closedRef = useRef(false);

  const agentId = room?.agent_id?.trim() || defaultAgentId;

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, []);

  // 拉取房间首屏并订阅 Realtime，响应后台的暂停/加时/结束。
  useEffect(() => {
    if (!codeValid || !supabaseReady) return;

    const supabase = getSupabaseBrowser();
    let cancelled = false;

    async function load() {
      const { data, error } = await supabase
        .from("rooms")
        .select("*")
        .eq("room_code", roomCode)
        .maybeSingle();
      if (cancelled) return;
      if (error) {
        setMessage(error.message);
        setPhase("blocked");
        return;
      }
      const next = parseRoom(data);
      if (!next || isRoomClosed(next.status, next.remaining_seconds)) {
        setMessage(BLOCKED);
        setPhase("blocked");
        return;
      }
      applyRoom(next);
      setPhase("live");
    }
    void load();

    const channel = supabase
      .channel(`room-${roomCode}`)
      .on(
        "postgres_changes",
        { event: "UPDATE", schema: "public", table: "rooms", filter: `room_code=eq.${roomCode}` },
        (payload) => {
          const next = parseRoom(payload.new);
          if (!next) return;
          applyRoom(next);
          if (isRoomClosed(next.status, next.remaining_seconds)) {
            void shutdown(BLOCKED);
          }
        },
      )
      .subscribe();

    return () => {
      cancelled = true;
      void supabase.removeChannel(channel);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [codeValid, roomCode, supabaseReady]);

  // 倒计时：状态为 active 时每秒 tick 一次，归零即结束通话。
  useEffect(() => {
    if (phase !== "live" || room?.status !== "active" || closedRef.current) return;

    const supabase = getSupabaseBrowser();
    let active = true;

    async function tick() {
      const { data, error } = await supabase.rpc("tick_room", { p_room_code: roomCode });
      if (!active || error) return;
      const next = parseRoom(data);
      if (!next) return;
      applyRoom(next);
      if (isRoomClosed(next.status, next.remaining_seconds)) {
        void shutdown("通话时间已用尽，已自动断开数字人。");
      }
    }

    void tick();
    const timer = setInterval(() => void tick(), 1000);
    return () => {
      active = false;
      clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, room?.status, roomCode]);

  // 进入房间即开启本地摄像头小窗预览（不推流，无需麦克风）。
  useEffect(() => {
    if (phase !== "live") return;
    void startLocalPreview();
    return () => stopLocalPreview();
  }, [phase]);

  // 离开页面时兜底释放数字人连接与本地轨道。
  useEffect(() => {
    return () => {
      closedRef.current = true;
      const manager = agentRef.current;
      agentRef.current = null;
      if (manager) void manager.disconnect();
      micStreamRef.current?.getTracks().forEach((track) => track.stop());
      micStreamRef.current = null;
      localStreamRef.current?.getTracks().forEach((track) => track.stop());
      localStreamRef.current = null;
    };
  }, []);

  // 统一写入房间快照：同时刷新同步时间戳，供倒计时插值使用。
  function applyRoom(next: Room) {
    setRoom(next);
    setSyncedAt(Date.now());
  }

  async function startLocalPreview() {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "user" },
        audio: false,
      });
      localStreamRef.current = stream;
      const element = localVideoRef.current;
      if (element) {
        element.srcObject = stream;
        await element.play().catch(() => undefined);
      }
    } catch (error) {
      setLocalError(error instanceof Error ? error.message : "无法开启本地摄像头");
    }
  }

  function stopLocalPreview() {
    const stream = localStreamRef.current;
    localStreamRef.current = null;
    stream?.getTracks().forEach((track) => track.stop());
    if (localVideoRef.current) localVideoRef.current.srcObject = null;
  }

  async function stopAgent() {
    const manager = agentRef.current;
    agentRef.current = null;
    micStreamRef.current?.getTracks().forEach((track) => track.stop());
    micStreamRef.current = null;
    if (manager) await manager.disconnect().catch(() => undefined);
    if (agentVideoRef.current) agentVideoRef.current.srcObject = null;
    setAgentPhase("idle");
    setMicMuted(true);
  }

  // 倒计时归零或管理员强制结束时调用：立即断开 D-ID 视频流并提示。
  async function shutdown(reason: string) {
    if (closedRef.current) return;
    closedRef.current = true;
    setPhase("blocked");
    setMessage(reason);
    await stopAgent();
    stopLocalPreview();
  }

  // 由用户手势触发，满足移动端解锁有声自动播放的条件。
  async function startAgent() {
    if (!agentId) {
      setAgentError("未配置 D-ID Agent ID，请在后台创建房间时填写，或设置 NEXT_PUBLIC_DID_DEFAULT_AGENT_ID。");
      return;
    }
    if (!clientKey) {
      setAgentError("未配置 NEXT_PUBLIC_DID_CLIENT_KEY，无法连接 D-ID 数字人。");
      return;
    }
    setAgentError("");
    setAgentPhase("connecting");
    try {
      const sdk = await import("@d-id/client-sdk");
      let manager = agentRef.current;
      if (!manager) {
        manager = await sdk.createAgentManager(agentId, {
          auth: { type: "key", clientKey },
          callbacks: {
            onSrcObjectReady: (stream) => {
              if (agentVideoRef.current) agentVideoRef.current.srcObject = stream;
            },
            onConnectionStateChange: (state) => {
              if (state === sdk.ConnectionState.Connected) setAgentPhase("connected");
            },
            onError: (error) => setAgentError(error.message),
          },
        });
        agentRef.current = manager;
      }
      await manager.connect();
      setAgentPhase("connected");
      await agentVideoRef.current?.play().catch(() => undefined);
    } catch (error) {
      setAgentPhase("idle");
      setAgentError(error instanceof Error ? error.message : "连接数字人失败");
    }
  }

  // 开关语音输入：Expressive 数字人通过 publishMicrophoneStream 把麦克风发给 agent。
  async function toggleMic() {
    const manager = agentRef.current;
    if (!manager) {
      setAgentError("请先点击“开始对话”，再开启麦克风。");
      return;
    }
    setMicBusy(true);
    setAgentError("");
    try {
      if (micMuted) {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        });
        micStreamRef.current = stream;
        await manager.publishMicrophoneStream(stream);
        setMicMuted(false);
      } else {
        await manager.unpublishMicrophoneStream();
        micStreamRef.current?.getTracks().forEach((track) => track.stop());
        micStreamRef.current = null;
        setMicMuted(true);
      }
    } catch (error) {
      micStreamRef.current?.getTracks().forEach((track) => track.stop());
      micStreamRef.current = null;
      const detail = error instanceof Error ? error.message : "麦克风操作失败";
      setAgentError(`${detail}（该数字人可能不支持麦克风输入）`);
    } finally {
      setMicBusy(false);
    }
  }

  if (phase === "loading") {
    return <main className="flex flex-1 items-center justify-center text-slate-300">正在校验通话链接…</main>;
  }

  if (phase === "blocked") {
    return (
      <main className="flex flex-1 items-center justify-center px-6">
        <div className="max-w-md rounded-3xl border border-white/10 bg-white/5 p-8 text-center">
          <h1 className="text-xl font-semibold">通话不可用</h1>
          <p className="mt-3 text-slate-300">{message || BLOCKED}</p>
        </div>
      </main>
    );
  }

  const status = room?.status ?? "pending";
  const shown = displayedSeconds(room?.remaining_seconds ?? 0, status, syncedAt, now);
  const connected = agentPhase === "connected";

  return (
    <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-4 px-4 py-5">
      <header className="rounded-3xl border border-white/10 bg-white/5 p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-2xl font-semibold">{room?.client_name ?? "客户"}</h1>
            <p className="mt-1 text-sm text-slate-400">
              {STATUS_LABEL[status]} · 房间 {roomCode} · 数字人 {agentId || "未配置"}
            </p>
          </div>
          <div className="text-right">
            <p className="text-sm text-slate-400">剩余时间</p>
            <p className="font-mono text-3xl text-amber-300">{formatDuration(shown)}</p>
          </div>
        </div>
        {status === "paused" ? (
          <p className="mt-4 rounded-2xl bg-amber-400/15 px-4 py-3 text-amber-200">
            管理员已暂停通话，计时已停止。
          </p>
        ) : null}
        {agentError ? (
          <p className="mt-4 rounded-2xl bg-rose-500/15 px-4 py-3 text-rose-200">{agentError}</p>
        ) : null}
        {localError ? (
          <p className="mt-4 rounded-2xl bg-rose-500/15 px-4 py-3 text-rose-200">本地摄像头：{localError}</p>
        ) : null}
      </header>

      <section className="relative flex min-h-[320px] flex-1 overflow-hidden rounded-3xl border border-white/10 bg-black">
        <video
          id="agent-video"
          ref={agentVideoRef}
          autoPlay
          playsInline
          className="h-full w-full object-cover"
        />
        {!connected ? (
          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 px-6 text-center text-slate-300">
            <span className="h-3 w-3 animate-pulse rounded-full bg-indigo-400" />
            {agentPhase === "connecting" ? "正在连接数字人…" : "点击下方“开始对话”与数字人视频对话"}
          </div>
        ) : null}
        <div className="absolute bottom-4 right-4 h-32 w-24 overflow-hidden rounded-2xl border border-white/20 bg-slate-900 sm:h-40 sm:w-28">
          <video ref={localVideoRef} autoPlay playsInline muted className="h-full w-full object-cover" />
        </div>
      </section>

      <div className="flex flex-wrap gap-3">
        <button
          type="button"
          onClick={() => void startAgent()}
          disabled={agentPhase !== "idle" || closedRef.current}
          className="h-12 flex-1 rounded-full bg-indigo-500 px-5 font-medium text-white transition hover:bg-indigo-400 disabled:opacity-60"
        >
          {agentPhase === "connecting" ? "连接中…" : connected ? "已连接" : "开始对话"}
        </button>
        <button
          type="button"
          onClick={() => void toggleMic()}
          disabled={!connected || micBusy}
          className={`h-12 flex-1 rounded-full px-5 font-medium transition disabled:opacity-60 ${
            micMuted ? "bg-white/10 text-white hover:bg-white/20" : "bg-emerald-500 text-white hover:bg-emerald-400"
          }`}
        >
          {micMuted ? "麦克风静音" : "麦克风已开启"}
        </button>
      </div>
      <p className="text-center text-xs text-slate-500">
        手机端请先点击“开始对话”以解锁有声自动播放；需要语音对话时再点击“麦克风静音”开启语音输入。
      </p>
    </main>
  );
}
