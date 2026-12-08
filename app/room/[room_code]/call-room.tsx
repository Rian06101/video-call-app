"use client";

import { memo, useEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import type { AgentManager } from "@d-id/client-sdk";
import { displayedSeconds, formatDuration, isRoomClosed } from "@/lib/format";
import { parseRoom } from "@/lib/parse-room";
import { getSupabaseBrowser, hasPublicSupabaseEnv } from "@/lib/supabase/browser";
import { INVALID_LINK_MESSAGE, STATUS_LABEL, type Room, type RoomStatus } from "@/lib/types";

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
  const [autoMode, setAutoMode] = useState(false);
  const [listening, setListening] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [subtitle, setSubtitle] = useState("");
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);

  const agentRef = useRef<AgentManager | null>(null);
  const agentVideoRef = useRef<HTMLVideoElement>(null);
  const localVideoRef = useRef<HTMLVideoElement>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const closedRef = useRef(false);

  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const pttRecRef = useRef<SpeechRecognitionLike | null>(null);
  const pttTextRef = useRef("");
  const finalRef = useRef("");
  const interimRef = useRef("");
  const autoModeRef = useRef(false);
  const agentSpeakingRef = useRef(false);
  const pendingResponseRef = useRef(false);
  const silenceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const restartTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const agentTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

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

  // 进入房间即开启本地摄像头小窗预览（低分辨率，不推流，无需麦克风）。
  useEffect(() => {
    if (phase !== "live") return;
    void startLocalPreview();
    return () => stopLocalPreview();
  }, [phase]);

  // 离开页面时兜底释放数字人连接、语音识别与本地轨道。
  useEffect(() => {
    return () => {
      closedRef.current = true;
      clearTimers();
      abortRecognition(recognitionRef);
      abortRecognition(pttRecRef);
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
    silenceTimerRef.current = null;
    restartTimerRef.current = null;
    agentTimerRef.current = null;
  }

  function abortRecognition(holder: RefObject<SpeechRecognitionLike | null>) {
    const rec = holder.current;
    holder.current = null;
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

  async function startLocalPreview() {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "user", width: 320, height: 240, frameRate: 15 },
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

  function resetTranscript() {
    finalRef.current = "";
    interimRef.current = "";
    setSubtitle("");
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
    abortRecognition(recognitionRef);
    setListening(false);
  }

  // 看门狗：手机浏览器静默断线后，200ms 内自动重启收音，避免“假死”。
  function scheduleRestart() {
    if (closedRef.current || !autoModeRef.current || agentSpeakingRef.current) return;
    if (restartTimerRef.current) clearTimeout(restartTimerRef.current);
    restartTimerRef.current = setTimeout(() => {
      restartTimerRef.current = null;
      startListening();
    }, RESTART_DELAY_MS);
  }

  // 开启自动收音：数字人不在说话时才启动，否则等它说完再启动。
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
      const current = (finalRef.current + interimRef.current).trim();
      if (current) {
        setSubtitle(current);
        // 每收到新词就重置 1.2 秒静音计时器；停顿到点即强制截断发送。
        scheduleSilenceSend();
      }
    };
    rec.onerror = (event) => {
      recognitionRef.current = null;
      if (event.error === "not-allowed" || event.error === "service-not-allowed") {
        autoModeRef.current = false;
        setAutoMode(false);
        setAgentError("麦克风权限被拒绝，无法使用自动语音对话，可改用下方文字输入。");
        setListening(false);
        return;
      }
      scheduleRestart();
    };
    rec.onend = () => {
      recognitionRef.current = null;
      const willRestart = !closedRef.current && autoModeRef.current && !agentSpeakingRef.current;
      if (willRestart) scheduleRestart();
      else setListening(false);
    };
    recognitionRef.current = rec;
    try {
      rec.start();
      setListening(true);
    } catch {
      recognitionRef.current = null;
      scheduleRestart();
    }
  }

  // 重置静音计时器：停顿超过 SILENCE_MS 即强制发送，不等浏览器 isFinal。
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
    setSending(true);
    lockAgent();
    try {
      await manager.chat(clean);
    } catch (error) {
      setAgentError(error instanceof Error ? error.message : "发送失败，请重试");
      unlockAgent();
    } finally {
      setSending(false);
    }
  }

  // 数字人开始说话：加锁暂停收音，并为本轮回复启动 8 秒兜底计时。
  function lockAgent() {
    pendingResponseRef.current = true;
    if (!agentSpeakingRef.current) {
      agentSpeakingRef.current = true;
      setSpeaking(true);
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
    setSpeaking(false);
    startListening();
  }

  // 由 SDK 回调驱动：数字人说话期间暂停收音，说完立刻恢复。
  function handleAgentSpeaking(next: boolean) {
    if (next) {
      if (!agentSpeakingRef.current) {
        agentSpeakingRef.current = true;
        setSpeaking(true);
        stopListening();
      }
      // 只有等待 chat() 回复时才启用兜底，避免被开场白提前解锁。
      refreshAgentTimer();
    } else {
      unlockAgent();
    }
  }

  function setAuto(next: boolean) {
    autoModeRef.current = next;
    setAutoMode(next);
    if (next) startListening();
    else stopListening();
  }

  // 备用「按住说话」：部分浏览器不支持原生语音识别时用文字输入兜底。
  function startPushToTalk() {
    if (closedRef.current) return;
    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) return;
    stopListening();
    const rec = new Ctor();
    rec.lang = SPEECH_LANG;
    rec.continuous = false;
    rec.interimResults = true;
    rec.onresult = (event) => {
      let text = "";
      for (let i = 0; i < event.results.length; i += 1) {
        text += event.results[i][0]?.transcript ?? "";
      }
      pttTextRef.current = text;
      setDraft(text);
    };
    rec.onerror = () => undefined;
    rec.onend = () => {
      pttRecRef.current = null;
    };
    pttRecRef.current = rec;
    try {
      rec.start();
    } catch {
      pttRecRef.current = null;
    }
  }

  function stopPushToTalk(send: boolean) {
    const rec = pttRecRef.current;
    pttRecRef.current = null;
    if (rec) {
      try {
        rec.stop();
      } catch {
        /* ignore */
      }
    }
    if (!send) {
      pttTextRef.current = "";
      setDraft("");
      return;
    }
    // 等最后一帧识别结果回来后再发送。
    setTimeout(() => {
      const text = pttTextRef.current.trim();
      pttTextRef.current = "";
      setDraft("");
      if (text) void sendToAgent(text);
      else startListening();
    }, 250);
  }

  async function stopAgent() {
    const manager = agentRef.current;
    agentRef.current = null;
    stopListening();
    abortRecognition(pttRecRef);
    clearTimers();
    pendingResponseRef.current = false;
    agentSpeakingRef.current = false;
    setSpeaking(false);
    if (manager) await manager.disconnect().catch(() => undefined);
    if (agentVideoRef.current) agentVideoRef.current.srcObject = null;
    setAgentPhase("idle");
    autoModeRef.current = false;
    setAutoMode(false);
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
    // 先在用户手势内立即播放，解锁音频上下文，再连接，减少首帧与音频缓冲延迟。
    void agentVideoRef.current?.play().catch(() => undefined);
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
      setAuto(true);
      await agentVideoRef.current?.play().catch(() => undefined);
    } catch (error) {
      setAgentPhase("idle");
      setAgentError(error instanceof Error ? error.message : "连接数字人失败");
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
  const connected = agentPhase === "connected";

  const hint = !connected
    ? "点击下方“开始通话”，即可与数字人视频对话"
    : speaking
      ? "数字人正在说话…"
      : listening
        ? "正在聆听，请直接说话…"
        : autoMode
          ? "等待数字人回应…"
          : "自动对话已关闭，可点击“自动对话”开启，或使用下方文字输入";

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
          <Countdown
            remaining={room?.remaining_seconds ?? 0}
            status={status}
            syncedAt={syncedAt}
          />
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

      <div className="relative flex flex-1 flex-col">
        <AgentStage
          agentVideoRef={agentVideoRef}
          localVideoRef={localVideoRef}
          connected={connected}
          connecting={agentPhase === "connecting"}
        />
        {subtitle ? (
          <div className="pointer-events-none absolute inset-x-0 bottom-0 flex justify-center px-4 pb-4 sm:pr-40">
            <p className="max-w-full truncate rounded-2xl bg-black/55 px-4 py-2 text-center text-sm text-white backdrop-blur">
              {subtitle}
            </p>
          </div>
        ) : null}
      </div>

      <div className="flex flex-wrap gap-3">
        <button
          type="button"
          onClick={() => void startAgent()}
          disabled={agentPhase !== "idle" || closedRef.current}
          className="h-12 flex-1 rounded-full bg-indigo-500 px-5 font-medium text-white transition hover:bg-indigo-400 disabled:opacity-60"
        >
          {agentPhase === "connecting" ? "连接中…" : connected ? "通话中" : "开始通话"}
        </button>
        <button
          type="button"
          onClick={() => setAuto(!autoMode)}
          disabled={!connected || !sttSupported}
          className={`h-12 flex-1 rounded-full px-5 font-medium transition disabled:opacity-60 ${
            autoMode ? "bg-emerald-500 text-white hover:bg-emerald-400" : "bg-white/10 text-white hover:bg-white/20"
          }`}
        >
          {autoMode ? "自动对话：开" : "自动对话：关"}
        </button>
      </div>

      <p className="text-center text-xs text-slate-500">{hint}</p>

      {connected ? (
        <div className="flex flex-col gap-2 rounded-3xl border border-white/10 bg-white/5 p-4">
          <div className="flex gap-2">
            <input
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && draft.trim()) {
                  const text = draft.trim();
                  setDraft("");
                  void sendToAgent(text);
                }
              }}
              placeholder="也可以直接输入文字与数字人对话"
              className="h-11 flex-1 rounded-xl border border-white/10 bg-slate-900 px-3 outline-none focus:border-indigo-400"
            />
            {draft.trim() ? (
              <button
                type="button"
                onClick={() => {
                  const text = draft.trim();
                  setDraft("");
                  void sendToAgent(text);
                }}
                disabled={sending}
                className="h-11 shrink-0 rounded-full bg-indigo-500 px-5 font-medium text-white transition hover:bg-indigo-400 disabled:opacity-60"
              >
                {sending ? "发送中…" : "发送"}
              </button>
            ) : sttSupported ? (
              <button
                type="button"
                onPointerDown={(event) => {
                  event.preventDefault();
                  startPushToTalk();
                }}
                onPointerUp={() => stopPushToTalk(true)}
                onPointerLeave={() => stopPushToTalk(true)}
                onPointerCancel={() => stopPushToTalk(false)}
                className="h-11 shrink-0 touch-none rounded-full bg-white/10 px-5 font-medium text-white transition select-none hover:bg-white/20"
              >
                按住说话
              </button>
            ) : (
              <button
                type="button"
                disabled
                className="h-11 shrink-0 rounded-full bg-white/10 px-5 font-medium text-white opacity-60"
              >
                发送
              </button>
            )}
          </div>
          <p className="text-xs text-slate-500">
            {sttSupported
              ? "自动对话开启后无需操作：说话内容实时显示在字幕条，停顿 1.2 秒即自动发送；也可直接输入文字。"
              : "当前浏览器不支持语音识别，请直接输入文字与数字人对话。"}
          </p>
        </div>
      ) : null}
    </main>
  );
}

// 倒计时独立子组件：避免每秒刷新触发房间页面（及其中的 <video>）重新渲染。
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
    <div className="text-right">
      <p className="text-sm text-slate-400">剩余时间</p>
      <p className="font-mono text-3xl text-amber-300">{formatDuration(shown)}</p>
    </div>
  );
}

// 视频舞台独立并 memo 化：props 稳定时不会因倒计时/字幕刷新而被重绘，避免打断视频帧。
const AgentStage = memo(function AgentStage({
  agentVideoRef,
  localVideoRef,
  connected,
  connecting,
}: {
  agentVideoRef: RefObject<HTMLVideoElement | null>;
  localVideoRef: RefObject<HTMLVideoElement | null>;
  connected: boolean;
  connecting: boolean;
}) {
  return (
    <section className="relative flex min-h-[320px] flex-1 overflow-hidden rounded-3xl border border-white/10 bg-black">
      <video
        id="agent-video"
        ref={agentVideoRef}
        autoPlay
        playsInline
        style={{ transform: "translateZ(0)" }}
        className="h-full w-full object-cover"
      />
      {!connected ? (
        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 px-6 text-center text-slate-300">
          <span className="h-3 w-3 animate-pulse rounded-full bg-indigo-400" />
          {connecting ? "正在连接数字人…" : "点击下方“开始通话”与数字人视频对话"}
        </div>
      ) : null}
      <div className="absolute bottom-4 right-4 h-32 w-24 overflow-hidden rounded-2xl border border-white/20 bg-slate-900 sm:h-40 sm:w-28">
        <video
          ref={localVideoRef}
          autoPlay
          playsInline
          muted
          style={{ transform: "translateZ(0)" }}
          className="h-full w-full object-cover"
        />
      </div>
    </section>
  );
});
