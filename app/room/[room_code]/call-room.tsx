"use client";

import { memo, useEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import type { AgentManager } from "@d-id/client-sdk";
import { displayedSeconds, formatDuration, isRoomClosed } from "@/lib/format";
import { parseRoom } from "@/lib/parse-room";
import { getSupabaseBrowser, hasPublicSupabaseEnv } from "@/lib/supabase/browser";
import { INVALID_LINK_MESSAGE, type Room, type RoomStatus } from "@/lib/types";

type Phase = "loading" | "live" | "blocked";
type AgentPhase = "idle" | "connecting" | "connected";

const BLOCKED = INVALID_LINK_MESSAGE;
const SPEECH_LANG = "zh-CN";
// 客户停顿超过该时长即强制截断发送，不再等浏览器返回 isFinal。
const SILENCE_MS = 1200;
// 语音识别被浏览器静默结束后，延迟多久自动重启（看门狗）。
const RESTART_DELAY_MS = 200;
// chat() 发出后未收到数字人说话/结束回调的兜底解锁时长。
const AGENT_TIMEOUT_MS = 8000;
// 数字人首帧就绪后延迟多久开启本地小窗，避免抢占首帧带宽。
const LOCAL_START_DELAY_MS = 500;
// 连接超过该时长仍无视频轨道则提示用户重连（不直接结束通话）。
const CONNECT_TIMEOUT_MS = 20000;

// 浏览器语音识别（SpeechRecognition / webkitSpeechRecognition）的最小类型，
// 避免依赖可能缺失的 lib.dom 定义。
type SpeechAlternative = { transcript: string };
type SpeechResult = { isFinal: boolean; length: number; [index: number]: SpeechAlternative };
type SpeechEvent = { resultIndex: number; results: ArrayLike<SpeechResult> };
type SpeechErrorEvent = { error: string };
type SpeechRecognitionLike = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: SpeechEvent) => void) | null;
  onerror: ((event: SpeechErrorEvent) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
};
type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const scope = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return scope.SpeechRecognition ?? scope.webkitSpeechRecognition ?? null;
}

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
  const [agentPhase, setAgentPhase] = useState<AgentPhase>("idle");
  const [agentError, setAgentError] = useState("");
  const [localError, setLocalError] = useState("");
  const [connectTimedOut, setConnectTimedOut] = useState(false);
  const [autoMode, setAutoMode] = useState(false);
  const [swapped, setSwapped] = useState(false);

  const agentRef = useRef<AgentManager | null>(null);
  const agentVideoRef = useRef<HTMLVideoElement>(null);
  const localVideoRef = useRef<HTMLVideoElement>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const closedRef = useRef(false);

  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const finalRef = useRef("");
  const interimRef = useRef("");
  const autoModeRef = useRef(false);
  const agentSpeakingRef = useRef(false);
  const pendingResponseRef = useRef(false);
  const facingRef = useRef<"user" | "environment">("user");
  const firstFrameRef = useRef(false);
  const silenceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const restartTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const agentTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const connectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const localStartTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const agentId = room?.agent_id?.trim() || defaultAgentId;

  // 语音识别能力只在浏览器端探测（服务端与首帧固定为 false），避免 SSR 与客户端不一致。
  const sttSupported = useSyncExternalStore(
    () => () => undefined,
    () => Boolean(getSpeechRecognitionCtor()),
    () => false,
  );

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

  // 本地小窗不再随进入房间立即开启：等数字人首帧就绪后错峰启动，避免抢占首帧带宽。
  // 离开页面时兜底释放数字人连接、语音识别与本地轨道。
  useEffect(() => {
    return () => {
      closedRef.current = true;
      clearTimers();
      abortRecognition();
      const manager = agentRef.current;
      agentRef.current = null;
      if (manager) void manager.disconnect();
      localStreamRef.current?.getTracks().forEach((track) => track.stop());
      localStreamRef.current = null;
    };
  }, []);

  function clearTimers() {
    if (silenceTimerRef.current) clearTimeout(silenceTimerRef.current);
    if (restartTimerRef.current) clearTimeout(restartTimerRef.current);
    if (agentTimerRef.current) clearTimeout(agentTimerRef.current);
    if (connectTimerRef.current) clearTimeout(connectTimerRef.current);
    if (localStartTimerRef.current) clearTimeout(localStartTimerRef.current);
    silenceTimerRef.current = null;
    restartTimerRef.current = null;
    agentTimerRef.current = null;
    connectTimerRef.current = null;
    localStartTimerRef.current = null;
  }

  function abortRecognition() {
    const rec = recognitionRef.current;
    recognitionRef.current = null;
    if (!rec) return;
    rec.onresult = null;
    rec.onerror = null;
    rec.onend = null;
    try {
      rec.abort();
    } catch {
      /* ignore */
    }
  }

  // 统一写入房间快照：同时刷新同步时间戳，供倒计时插值使用。
  function applyRoom(next: Room) {
    setRoom(next);
    setSyncedAt(Date.now());
  }

  // 最低功耗采集本地前置摄像头（240x320/12fps），把算力与带宽全留给全屏数字人画面。
  async function startLocalPreview() {
    stopLocalPreview();
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: facingRef.current,
          width: { ideal: 240 },
          height: { ideal: 320 },
          frameRate: { max: 12 },
        },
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

  function switchCamera() {
    facingRef.current = facingRef.current === "user" ? "environment" : "user";
    void startLocalPreview();
  }

  function resetTranscript() {
    finalRef.current = "";
    interimRef.current = "";
  }

  // 停止自动收音并清除静音/重启计时器。
  function stopListening() {
    if (silenceTimerRef.current) {
      clearTimeout(silenceTimerRef.current);
      silenceTimerRef.current = null;
    }
    if (restartTimerRef.current) {
      clearTimeout(restartTimerRef.current);
      restartTimerRef.current = null;
    }
    abortRecognition();
  }

  // 看门狗：手机浏览器静默断线后，200ms 内自动重启收音，避免“听两句就不接话”。
  function scheduleRestart() {
    if (closedRef.current || !autoModeRef.current || agentSpeakingRef.current) return;
    if (restartTimerRef.current) clearTimeout(restartTimerRef.current);
    restartTimerRef.current = setTimeout(() => {
      restartTimerRef.current = null;
      startListening();
    }, RESTART_DELAY_MS);
  }

  // 后台静默收音：数字人不在说话时才启动，识别文本不渲染到界面。
  function startListening() {
    if (closedRef.current || !autoModeRef.current || agentSpeakingRef.current) return;
    if (recognitionRef.current) return;
    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) return;

    const rec = new Ctor();
    rec.lang = SPEECH_LANG;
    rec.continuous = true;
    rec.interimResults = true;
    rec.onresult = (event) => {
      let interim = "";
      for (let i = event.resultIndex; i < event.results.length; i += 1) {
        const result = event.results[i];
        const text = result[0]?.transcript ?? "";
        if (result.isFinal) finalRef.current += text;
        else interim += text;
      }
      interimRef.current = interim;
      // 每收到新词就重置 1.2 秒静音计时器；停顿到点即强制发送，不等 isFinal。
      if ((finalRef.current + interimRef.current).trim()) scheduleSilenceSend();
    };
    rec.onerror = (event) => {
      recognitionRef.current = null;
      if (event.error === "not-allowed" || event.error === "service-not-allowed") {
        autoModeRef.current = false;
        setAutoMode(false);
        return;
      }
      scheduleRestart();
    };
    rec.onend = () => {
      recognitionRef.current = null;
      const willRestart = !closedRef.current && autoModeRef.current && !agentSpeakingRef.current;
      if (willRestart) scheduleRestart();
    };
    recognitionRef.current = rec;
    try {
      rec.start();
    } catch {
      recognitionRef.current = null;
      scheduleRestart();
    }
  }

  // 重置静音计时器：停顿超过 SILENCE_MS 即后台静默发送。
  function scheduleSilenceSend() {
    if (silenceTimerRef.current) clearTimeout(silenceTimerRef.current);
    silenceTimerRef.current = setTimeout(() => {
      silenceTimerRef.current = null;
      const text = (finalRef.current + interimRef.current).trim();
      if (!text || agentSpeakingRef.current || closedRef.current) return;
      void sendToAgent(text);
    }, SILENCE_MS);
  }

  async function sendToAgent(text: string) {
    const manager = agentRef.current;
    const clean = text.trim();
    if (!manager || !clean || closedRef.current) return;
    resetTranscript();
    lockAgent();
    try {
      await manager.chat(clean);
    } catch (error) {
      setAgentError(error instanceof Error ? error.message : "发送失败，请重试");
      unlockAgent();
    }
  }

  // 数字人开始说话：加锁暂停收音，并为本轮回复启动 8 秒兜底计时。
  function lockAgent() {
    pendingResponseRef.current = true;
    if (!agentSpeakingRef.current) {
      agentSpeakingRef.current = true;
      stopListening();
    }
    refreshAgentTimer();
  }

  function refreshAgentTimer() {
    if (!pendingResponseRef.current) return;
    if (agentTimerRef.current) clearTimeout(agentTimerRef.current);
    agentTimerRef.current = setTimeout(() => {
      agentTimerRef.current = null;
      unlockAgent();
    }, AGENT_TIMEOUT_MS);
  }

  // 解锁并恢复收音（正常结束回调或 8 秒兜底触发）。
  function unlockAgent() {
    if (agentTimerRef.current) {
      clearTimeout(agentTimerRef.current);
      agentTimerRef.current = null;
    }
    pendingResponseRef.current = false;
    if (!agentSpeakingRef.current) return;
    agentSpeakingRef.current = false;
    startListening();
  }

  // 由 SDK 回调驱动：数字人说话期间暂停收音，说完立刻恢复。
  function handleAgentSpeaking(next: boolean) {
    if (next) {
      if (!agentSpeakingRef.current) {
        agentSpeakingRef.current = true;
        stopListening();
      }
      // 只有等待 chat() 回复时才启用兜底，避免被开场白提前解锁。
      refreshAgentTimer();
    } else {
      unlockAgent();
    }
  }

  // 麦克风静音/开启：控制后台自动收音。
  function toggleMic() {
    const next = !autoModeRef.current;
    autoModeRef.current = next;
    setAutoMode(next);
    if (next) startListening();
    else stopListening();
  }

  async function stopAgent() {
    const manager = agentRef.current;
    agentRef.current = null;
    stopListening();
    clearTimers();
    pendingResponseRef.current = false;
    agentSpeakingRef.current = false;
    firstFrameRef.current = false;
    setConnectTimedOut(false);
    if (manager) await manager.disconnect().catch(() => undefined);
    if (agentVideoRef.current) agentVideoRef.current.srcObject = null;
    setAgentPhase("idle");
    autoModeRef.current = false;
    setAutoMode(false);
  }

  // 倒计时归零、管理员强制结束或用户挂断时调用：立即断开 D-ID 视频流。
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
      setAgentError("未配置 D-ID Agent ID，请联系管理员。");
      return;
    }
    if (!clientKey) {
      setAgentError("未配置 D-ID 客户端 Key，请联系管理员。");
      return;
    }
    setAgentError("");
    setConnectTimedOut(false);
    firstFrameRef.current = false;
    setAgentPhase("connecting");
    // 先在用户手势内立即播放，解锁音频上下文，再连接，减少首帧与音频缓冲延迟。
    void agentVideoRef.current?.play().catch(() => undefined);
    // 优先连接数字人视频流；超时未拿到轨道则提示重连（不结束通话）。
    armConnectTimeout();
    try {
      const sdk = await import("@d-id/client-sdk");
      let manager = agentRef.current;
      if (!manager) {
        manager = await sdk.createAgentManager(agentId, {
          auth: { type: "key", clientKey },
          callbacks: {
            onSrcObjectReady: (stream) => {
              if (agentVideoRef.current) agentVideoRef.current.srcObject = stream;
              // 收到数字人首帧：撤销连接超时，并错峰启动本地小窗，避免抢占首帧带宽。
              firstFrameRef.current = true;
              if (connectTimerRef.current) {
                clearTimeout(connectTimerRef.current);
                connectTimerRef.current = null;
              }
              setConnectTimedOut(false);
              if (localStartTimerRef.current) clearTimeout(localStartTimerRef.current);
              localStartTimerRef.current = setTimeout(() => {
                localStartTimerRef.current = null;
                if (!closedRef.current) void startLocalPreview();
              }, LOCAL_START_DELAY_MS);
            },
            onConnectionStateChange: (state) => {
              if (state === sdk.ConnectionState.Connected) setAgentPhase("connected");
            },
            // 数字人开始/结束说话：用于暂停与恢复麦克风收音。
            onVideoStateChange: (state) => {
              handleAgentSpeaking(state === sdk.StreamingState.Start);
            },
            onAgentActivityStateChange: (state) => {
              if (
                state === sdk.AgentActivityState.Talking ||
                state === sdk.AgentActivityState.Loading ||
                state === sdk.AgentActivityState.ToolActive
              ) {
                handleAgentSpeaking(true);
              } else if (state === sdk.AgentActivityState.Idle) {
                handleAgentSpeaking(false);
              }
            },
            onError: (error) => setAgentError(error.message),
          },
        });
        agentRef.current = manager;
      }
      await manager.connect();
      setAgentPhase("connected");
      // 连接后自动进入连续语音对话：先说开场白，说完即开始收音。
      autoModeRef.current = true;
      setAutoMode(true);
      startListening();
      await agentVideoRef.current?.play().catch(() => undefined);
    } catch (error) {
      if (connectTimerRef.current) {
        clearTimeout(connectTimerRef.current);
        connectTimerRef.current = null;
      }
      setAgentPhase("idle");
      setAgentError(error instanceof Error ? error.message : "连接数字人失败");
    }
  }

  // 连接超时兜底：20 秒仍无视频轨道则居中提示“点击重新连接”，而不是直接结束通话。
  function armConnectTimeout() {
    if (connectTimerRef.current) clearTimeout(connectTimerRef.current);
    connectTimerRef.current = setTimeout(() => {
      connectTimerRef.current = null;
      if (!firstFrameRef.current && !closedRef.current) setConnectTimedOut(true);
    }, CONNECT_TIMEOUT_MS);
  }

  // 一键原地重连：断开旧连接后重新走连接流程。
  async function retryConnect() {
    setConnectTimedOut(false);
    const manager = agentRef.current;
    agentRef.current = null;
    if (manager) await manager.disconnect().catch(() => undefined);
    if (agentVideoRef.current) agentVideoRef.current.srcObject = null;
    await startAgent();
  }

  if (phase === "loading") {
    return (
      <main className="flex h-[100dvh] items-center justify-center bg-black text-slate-300">
        正在校验通话链接…
      </main>
    );
  }

  if (phase === "blocked") {
    return (
      <main className="flex h-[100dvh] items-center justify-center bg-black px-6">
        <div className="max-w-md rounded-3xl border border-white/10 bg-white/5 p-8 text-center">
          <h1 className="text-xl font-semibold">通话已结束</h1>
          <p className="mt-3 text-slate-300">{message || BLOCKED}</p>
        </div>
      </main>
    );
  }

  const status = room?.status ?? "pending";
  const connected = agentPhase === "connected";

  return (
    <main className="relative h-[100dvh] w-full overflow-hidden bg-black text-white">
      <CallStage
        agentVideoRef={agentVideoRef}
        localVideoRef={localVideoRef}
        swapped={swapped}
        connected={connected}
        connecting={agentPhase === "connecting"}
        onToggleSwap={() => setSwapped((value) => !value)}
      />

      {/* 顶部居中：极简倒计时 */}
      <div className="pointer-events-none absolute inset-x-0 top-0 flex justify-center pt-4">
        <Countdown remaining={room?.remaining_seconds ?? 0} status={status} syncedAt={syncedAt} />
      </div>

      {agentError || localError ? (
        <div className="pointer-events-none absolute inset-x-0 top-14 flex justify-center px-6">
          <p className="rounded-full bg-black/60 px-4 py-1 text-center text-xs text-rose-200">
            {agentError || `本地摄像头：${localError}`}
          </p>
        </div>
      ) : null}

      {/* 连接超时：居中提示一键原地重连，而非直接结束通话 */}
      {connectTimedOut && !connected ? (
        <div className="absolute inset-0 z-30 flex flex-col items-center justify-center gap-5 bg-black/55 px-6 text-center">
          <p className="text-sm text-white/85">网络波动，未能连上数字人画面</p>
          <button
            type="button"
            onClick={() => void retryConnect()}
            className="rounded-full bg-emerald-500 px-7 py-3 text-base font-medium text-white shadow-lg transition active:scale-95"
          >
            点击重新连接
          </button>
        </div>
      ) : null}

      {/* 底部居中：微信风格圆形悬浮按钮 */}
      <div className="absolute inset-x-0 bottom-0 flex items-end justify-center gap-10 pb-10">
        {connected ? (
          <>
            <RoundButton
              label={autoMode ? "静音" : "开启麦克风"}
              active={autoMode}
              disabled={!sttSupported}
              onClick={toggleMic}
            >
              {autoMode ? <IconMic /> : <IconMicOff />}
            </RoundButton>
            <RoundButton label="挂断" variant="danger" onClick={() => void shutdown("通话已结束。") }>
              <IconHangup />
            </RoundButton>
            <RoundButton label="切换摄像头" onClick={switchCamera}>
              <IconFlip />
            </RoundButton>
          </>
        ) : connectTimedOut ? null : (
          <button
            type="button"
            onClick={() => void startAgent()}
            disabled={agentPhase === "connecting"}
            className="flex h-20 w-20 items-center justify-center rounded-full bg-emerald-500 text-white shadow-lg transition active:scale-95 disabled:opacity-70"
            aria-label="接听"
          >
            {agentPhase === "connecting" ? (
              <span className="h-6 w-6 animate-spin rounded-full border-2 border-white/40 border-t-white" />
            ) : (
              <IconAnswer />
            )}
          </button>
        )}
      </div>
    </main>
  );
}

function RoundButton({
  children,
  label,
  onClick,
  variant = "default",
  active = false,
  disabled = false,
}: {
  children: React.ReactNode;
  label: string;
  onClick: () => void;
  variant?: "default" | "danger";
  active?: boolean;
  disabled?: boolean;
}) {
  const tone =
    variant === "danger"
      ? "bg-rose-500 text-white"
      : active
        ? "bg-white text-slate-900"
        : "bg-white/20 text-white backdrop-blur";
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      className={`flex h-16 w-16 items-center justify-center rounded-full shadow-lg transition active:scale-95 disabled:opacity-50 ${tone}`}
    >
      {children}
    </button>
  );
}

// 倒计时独立子组件：避免每秒刷新触发主视频画面重新渲染导致卡顿。
function Countdown({
  remaining,
  status,
  syncedAt,
}: {
  remaining: number;
  status: RoomStatus;
  syncedAt: number;
}) {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, []);

  const shown = displayedSeconds(remaining, status, syncedAt, now);
  return (
    <span className="rounded-full bg-black/35 px-3 py-1 font-mono text-sm text-white/80 backdrop-blur">
      {formatDuration(shown)}
    </span>
  );
}

// 全屏舞台：主画面铺满屏幕，右上角小窗可点击切换大小屏；memo 化避免倒计时刷新时重绘。
const FULL_CLASS = "absolute inset-0 z-0 overflow-hidden bg-black";
const SMALL_CLASS =
  "absolute bottom-32 right-4 z-20 h-40 w-28 overflow-hidden rounded-2xl border border-white/25 bg-slate-900 shadow-xl sm:h-52 sm:w-40";

const CallStage = memo(function CallStage({
  agentVideoRef,
  localVideoRef,
  swapped,
  connected,
  connecting,
  onToggleSwap,
}: {
  agentVideoRef: RefObject<HTMLVideoElement | null>;
  localVideoRef: RefObject<HTMLVideoElement | null>;
  swapped: boolean;
  connected: boolean;
  connecting: boolean;
  onToggleSwap: () => void;
}) {
  return (
    <>
      <div className={swapped ? SMALL_CLASS : FULL_CLASS}>
        <video
          id="agent-video"
          ref={agentVideoRef}
          autoPlay
          playsInline
          style={{ transform: "translateZ(0)" }}
          className="h-full w-full object-cover"
        />
        {!connected ? (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center px-6 text-center text-sm text-white/70">
            {connecting ? "正在连接数字人…" : "点击下方绿色按钮开始通话"}
          </div>
        ) : null}
      </div>
      <button
        type="button"
        onClick={onToggleSwap}
        aria-label="切换大小屏"
        className={swapped ? FULL_CLASS : SMALL_CLASS}
      >
        <video
          ref={localVideoRef}
          autoPlay
          playsInline
          muted
          style={{ transform: "translateZ(0)" }}
          className="h-full w-full object-cover"
        />
      </button>
    </>
  );
});

function IconMic() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" className="h-6 w-6">
      <rect x="9" y="3" width="6" height="11" rx="3" />
      <path d="M5 11a7 7 0 0 0 14 0" />
      <path d="M12 18v3" />
    </svg>
  );
}

function IconMicOff() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" className="h-6 w-6">
      <rect x="9" y="3" width="6" height="11" rx="3" />
      <path d="M5 11a7 7 0 0 0 14 0" />
      <path d="M12 18v3" />
      <path d="M4 4l16 16" />
    </svg>
  );
}

function IconHangup() {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" className="h-6 w-6">
      <path d="M12 9c-4.4 0-8.2 1.4-10.6 3.7-.3.3-.4.7-.3 1.1l.8 3c.1.5.6.8 1.1.7l3.4-.7c.4-.1.7-.4.8-.8l.3-1.6c1.3-.4 2.8-.6 4.5-.6s3.2.2 4.5.6l.3 1.6c.1.4.4.7.8.8l3.4.7c.5.1 1-.2 1.1-.7l.8-3c.1-.4 0-.8-.3-1.1C20.2 10.4 16.4 9 12 9z" />
    </svg>
  );
}

function IconAnswer() {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" className="h-8 w-8">
      <path d="M12 9c-4.4 0-8.2 1.4-10.6 3.7-.3.3-.4.7-.3 1.1l.8 3c.1.5.6.8 1.1.7l3.4-.7c.4-.1.7-.4.8-.8l.3-1.6c1.3-.4 2.8-.6 4.5-.6s3.2.2 4.5.6l.3 1.6c.1.4.4.7.8.8l3.4.7c.5.1 1-.2 1.1-.7l.8-3c.1-.4 0-.8-.3-1.1C20.2 10.4 16.4 9 12 9z" />
    </svg>
  );
}

function IconFlip() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="h-6 w-6"
    >
      <path d="M20 11a8 8 0 0 0-14-5l-2 2" />
      <path d="M4 13a8 8 0 0 0 14 5l2-2" />
      <path d="M4 8v3h3" />
      <path d="M20 16v-3h-3" />
    </svg>
  );
}
