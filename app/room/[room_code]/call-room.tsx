"use client";

import { memo, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { displayedSeconds, formatDuration, isRoomClosed } from "@/lib/format";
import { parseRoom } from "@/lib/parse-room";
import { getSupabaseBrowser, hasPublicSupabaseEnv } from "@/lib/supabase/browser";
import { INVALID_LINK_MESSAGE, type Room, type RoomStatus } from "@/lib/types";

type Phase = "loading" | "live" | "blocked";
// 通话中的语音状态：idle=待机（麦克风关闭），listening=听客户说，thinking=思考中，speaking=亲人说话。
type CallState = "idle" | "listening" | "thinking" | "speaking";
type ChatTurn = { role: "user" | "assistant"; content: string };

const BLOCKED = INVALID_LINK_MESSAGE;
const SPEECH_LANG = "zh-CN";
// 客户停顿超过该时长即强制断句发送，不再等浏览器返回 isFinal。
const SILENCE_MS = 1200;
// 语音识别被浏览器静默结束后，延迟多久自动重启（看门狗）。
const RESTART_DELAY_MS = 200;
// 接听后延迟多久开启本地小窗，先让识别启动，避免抢占资源。
const LOCAL_START_DELAY_MS = 500;
// 极短的静默 WAV：在“接听”手势内播放一次，解锁移动端音频自动播放权限（iOS Safari / 微信）。
const SILENT_AUDIO =
  "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQAAAAA=";
// “按住说话”兜底录音：优先明确指定编码，微信/安卓多为 webm，iOS 为 mp4。
const RECORD_MIMES = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"];
// 单次“按住说话”最长时间，防止误触导致超长录音。
const MAX_RECORD_MS = 15000;
// 小于该字节数视为“没说话”，直接提示重录，避免白发一次识别请求。
const MIN_RECORD_BYTES = 1200;

const STATUS_TEXT: Record<CallState, string> = {
  idle: "麦克风已关闭",
  listening: "正在听你说…",
  thinking: "正在回想…",
  speaking: "正在说话…",
};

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

// 浏览器是否支持 MediaRecorder 录音（微信内置浏览器同样支持，作为语音识别兜底）。
function hasMediaRecorder(): boolean {
  if (typeof window === "undefined") return false;
  return typeof window.MediaRecorder === "function" && typeof window.Blob === "function";
}

// 挑选当前浏览器支持的录音编码。
function pickRecorderMime(): string {
  if (!hasMediaRecorder()) return "";
  for (const mime of RECORD_MIMES) {
    if (window.MediaRecorder.isTypeSupported(mime)) return mime;
  }
  return "";
}

// 把录音 Blob 转成 base64 data URL，供后端语音识别接口使用。
function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(typeof reader.result === "string" ? reader.result : "");
    reader.onerror = () => resolve("");
    reader.readAsDataURL(blob);
  });
}

export default function CallRoom({ roomCode }: { roomCode: string }) {
  const codeValid = /^[A-Z0-9]{8}$/.test(roomCode);
  const supabaseReady = hasPublicSupabaseEnv();

  const [phase, setPhase] = useState<Phase>(codeValid && supabaseReady ? "loading" : "blocked");
  const [message, setMessage] = useState(() => {
    if (!codeValid) return BLOCKED;
    if (!supabaseReady) return "缺少 Supabase 环境变量，无法校验房间。";
    return "";
  });
  const [room, setRoom] = useState<Room | null>(null);
  const [syncedAt, setSyncedAt] = useState(() => Date.now());
  const [connected, setConnected] = useState(false);
  const [callState, setCallState] = useState<CallState>("idle");
  const [errorMsg, setErrorMsg] = useState("");
  const [localError, setLocalError] = useState("");
  // 兜底输入：录音状态、是否切到打字、文字草稿、识别请求进行中。
  const [recording, setRecording] = useState(false);
  const [textMode, setTextMode] = useState(false);
  const [draft, setDraft] = useState("");
  const [asrBusy, setAsrBusy] = useState(false);

  const audioRef = useRef<HTMLAudioElement>(null);
  const localVideoRef = useRef<HTMLVideoElement>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const closedRef = useRef(false);

  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const finalRef = useRef("");
  const interimRef = useRef("");
  const historyRef = useRef<ChatTurn[]>([]);
  const listeningRef = useRef(false);
  const speakingRef = useRef(false);
  const requestingRef = useRef(false);
  const facingRef = useRef<"user" | "environment">("user");
  const playResolveRef = useRef<(() => void) | null>(null);
  const silenceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const restartTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const localStartTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const recordStreamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const recordActiveRef = useRef(false);
  const recordCancelRef = useRef(false);
  // 录音前若在自动收音，则录音结束后恢复，保证两种模式平滑切换。
  const resumeAfterRef = useRef(false);
  const recordTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // 语音识别能力只在浏览器端探测（服务端与首帧固定为 false），避免 SSR 与客户端不一致。
  const sttSupported = useSyncExternalStore(
    () => () => undefined,
    () => Boolean(getSpeechRecognitionCtor()),
    () => false,
  );

  // 录音兜底能力探测同理。
  const canRecord = useSyncExternalStore(
    () => () => undefined,
    () => hasMediaRecorder(),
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

  // 倒计时：状态为 active 时每秒 tick 一次，归零即结束通话（严格保留原有控时逻辑）。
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
        void shutdown("通话时间已用尽，已自动断开。");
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

  // 离开页面时兜底释放语音识别、音频播放与本地摄像头。
  useEffect(() => {
    const el = audioRef.current;
    return () => {
      closedRef.current = true;
      clearTimers();
      abortRecognition();
      stopRecording();
      cleanupRecordStream();
      playResolveRef.current?.();
      if (el) {
        el.pause();
        el.removeAttribute("src");
      }
      localStreamRef.current?.getTracks().forEach((track) => track.stop());
      localStreamRef.current = null;
    };
  }, []);

  function clearTimers() {
    if (silenceTimerRef.current) clearTimeout(silenceTimerRef.current);
    if (restartTimerRef.current) clearTimeout(restartTimerRef.current);
    if (localStartTimerRef.current) clearTimeout(localStartTimerRef.current);
    if (recordTimerRef.current) clearTimeout(recordTimerRef.current);
    silenceTimerRef.current = null;
    restartTimerRef.current = null;
    localStartTimerRef.current = null;
    recordTimerRef.current = null;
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

  // 最低功耗采集本地前置摄像头，把算力与带宽留给语音闭环。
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

  // 在“接听”手势内用静默音频解锁播放权限。
  function unlockAudio() {
    const el = audioRef.current;
    if (!el) return;
    el.src = SILENT_AUDIO;
    void el.play().catch(() => undefined);
  }

  // 停止收音并清除静音/重启计时器。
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
    if (closedRef.current || !listeningRef.current || speakingRef.current || requestingRef.current) return;
    if (restartTimerRef.current) clearTimeout(restartTimerRef.current);
    restartTimerRef.current = setTimeout(() => {
      restartTimerRef.current = null;
      startListening();
    }, RESTART_DELAY_MS);
  }

  // 自动收音：亲人不在说话、也没有请求在途时才启动。
  function startListening() {
    if (closedRef.current || !listeningRef.current || speakingRef.current || requestingRef.current) return;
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
      // 每收到新词就重置 1.2 秒静音计时器；停顿到点即断句发送，不等 isFinal。
      if ((finalRef.current + interimRef.current).trim()) scheduleSilenceSend();
    };
    rec.onerror = (event) => {
      recognitionRef.current = null;
      if (event.error === "not-allowed" || event.error === "service-not-allowed") {
        listeningRef.current = false;
        setCallState("idle");
        setErrorMsg("麦克风权限被拒绝，请在浏览器设置中允许后刷新重试");
        return;
      }
      scheduleRestart();
    };
    rec.onend = () => {
      recognitionRef.current = null;
      scheduleRestart();
    };
    recognitionRef.current = rec;
    try {
      rec.start();
    } catch {
      recognitionRef.current = null;
      scheduleRestart();
    }
  }

  // 重置静音计时器：停顿超过 SILENCE_MS 即断句发送。
  function scheduleSilenceSend() {
    if (silenceTimerRef.current) clearTimeout(silenceTimerRef.current);
    silenceTimerRef.current = setTimeout(() => {
      silenceTimerRef.current = null;
      if (closedRef.current || speakingRef.current || requestingRef.current) return;
      const text = (finalRef.current + interimRef.current).trim();
      if (!text) return;
      void sendTurn(text);
    }, SILENCE_MS);
  }

  // 听→想→说：把识别到的文字发给后端生成回复并合成语音，然后播放。
  async function sendTurn(text: string) {
    const clean = text.trim();
    if (!clean || closedRef.current || requestingRef.current) return;
    requestingRef.current = true;
    resetTranscript();
    // 处理期间暂停收音，避免把亲人声音当成客户说话（防回音）。
    stopListening();
    setCallState("thinking");

    const history = historyRef.current.slice(-12);
    historyRef.current.push({ role: "user", content: clean });

    try {
      const response = await fetch("/api/bailian/turn", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ roomCode, text: clean, history }),
      });
      const body = (await response.json()) as { reply?: string; audio?: string; error?: string };
      if (closedRef.current) return;
      if (!response.ok || !body.reply || !body.audio) {
        setErrorMsg(body.error || "亲人暂时没听清，请再说一次");
        return;
      }
      historyRef.current.push({ role: "assistant", content: body.reply });
      historyRef.current = historyRef.current.slice(-12);
      await playAudio(body.audio);
    } catch {
      if (!closedRef.current) setErrorMsg("网络异常，请再说一次");
    } finally {
      requestingRef.current = false;
      if (!closedRef.current) {
        // 播放结束（或出错）后：开着麦克风就自动恢复监听，否则回到待机等手动发送。
        if (listeningRef.current && !speakingRef.current) {
          setCallState("listening");
          startListening();
        } else {
          setCallState("idle");
        }
      }
    }
  }

  // 播放合成语音：播放期间暂停收音，结束后自动恢复。
  function playAudio(dataUrl: string) {
    return new Promise<void>((resolve) => {
      const el = audioRef.current;
      if (!el) {
        resolve();
        return;
      }
      const finish = () => {
        el.removeEventListener("ended", finish);
        el.removeEventListener("error", finish);
        playResolveRef.current = null;
        speakingRef.current = false;
        resolve();
      };
      playResolveRef.current = finish;
      speakingRef.current = true;
      setCallState("speaking");
      el.addEventListener("ended", finish);
      el.addEventListener("error", finish);
      el.src = dataUrl;
      const playback = el.play();
      if (playback) playback.catch(() => finish());
    });
  }

  // ===== 兜底输入：按住说话（服务端识别）或直接打字发送，微信内置浏览器也能用 =====

  function cleanupRecordStream() {
    recordStreamRef.current?.getTracks().forEach((track) => track.stop());
    recordStreamRef.current = null;
  }

  // 结束本次录音；onstop 里再决定是发送还是丢弃。
  function stopRecording() {
    if (recordTimerRef.current) {
      clearTimeout(recordTimerRef.current);
      recordTimerRef.current = null;
    }
    const recorder = recorderRef.current;
    if (recorder && recorder.state !== "inactive") {
      try {
        recorder.stop();
      } catch {
        /* ignore */
      }
    }
  }

  // 手指滑出按钮时取消本次录音，不发送。
  function cancelRecording() {
    recordCancelRef.current = true;
    stopRecording();
  }

  // 录音结束：太短则提示重录，否则转 data URL 交给后端识别。
  async function handleRecordingStop(blob: Blob) {
    try {
      if (closedRef.current) return;
      if (recordCancelRef.current) {
        recordCancelRef.current = false;
        return;
      }
      if (blob.size < MIN_RECORD_BYTES) {
        setErrorMsg("说话时间太短，请按住多说一会儿再松开");
        return;
      }
      const dataUrl = await blobToDataUrl(blob);
      if (!dataUrl) {
        setErrorMsg("录音失败，请重试或改用打字");
        return;
      }
      await transcribeAndDispatch(dataUrl);
    } finally {
      restoreListening();
    }
  }

  // 把录音发给后端识别，拿到文字后复用听→想→说闭环。
  async function transcribeAndDispatch(dataUrl: string) {
    if (closedRef.current) return;
    setAsrBusy(true);
    setCallState("thinking");
    try {
      const response = await fetch("/api/bailian/asr", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ roomCode, audio: dataUrl }),
      });
      const body = (await response.json()) as { text?: string; error?: string };
      if (closedRef.current) return;
      if (!response.ok || !body.text) {
        setErrorMsg(body.error || "没有听清，请再说一次");
        return;
      }
      await sendTurn(body.text);
    } catch {
      if (!closedRef.current) setErrorMsg("识别失败，请重试或改用打字");
    } finally {
      setAsrBusy(false);
    }
  }

  // 录音/识别结束后：原来开着麦克风就恢复自动收音，否则回到待机等下一次手动发送。
  function restoreListening() {
    if (closedRef.current) return;
    if (resumeAfterRef.current) {
      resumeAfterRef.current = false;
      listeningRef.current = true;
      setCallState("listening");
      startListening();
    } else {
      setCallState("idle");
    }
  }

  // 按住说话：开始录音。录音期间暂停自动收音，避免和 Web Speech 抢麦克风。
  async function startRecording() {
    if (closedRef.current || recordActiveRef.current || requestingRef.current) return;
    setErrorMsg("");
    if (listeningRef.current) {
      resumeAfterRef.current = true;
      listeningRef.current = false;
      stopListening();
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (closedRef.current) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      recordStreamRef.current = stream;
      const mime = pickRecorderMime();
      const recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
      recorderRef.current = recorder;
      chunksRef.current = [];
      recordCancelRef.current = false;

      recorder.ondataavailable = (event) => {
        if (event.data && event.data.size > 0) chunksRef.current.push(event.data);
      };
      recorder.onstop = () => {
        const baseMime = (recorder.mimeType || mime || "audio/webm").split(";")[0];
        const blob = new Blob(chunksRef.current, { type: baseMime });
        chunksRef.current = [];
        recorderRef.current = null;
        cleanupRecordStream();
        recordActiveRef.current = false;
        setRecording(false);
        void handleRecordingStop(blob);
      };

      recordActiveRef.current = true;
      setRecording(true);
      recorder.start();
      recordTimerRef.current = setTimeout(() => stopRecording(), MAX_RECORD_MS);
    } catch {
      cleanupRecordStream();
      recordActiveRef.current = false;
      setRecording(false);
      restoreListening();
      setErrorMsg("无法使用麦克风录音，请改用下方「打字」发送");
    }
  }

  // 打字发送兜底。
  function submitDraft() {
    const text = draft.trim();
    if (!text || requestingRef.current) return;
    setDraft("");
    void sendTurn(text);
  }

  // 麦克风开关：控制自动收音。
  function toggleMic() {
    if (listeningRef.current) {
      listeningRef.current = false;
      setCallState("idle");
      stopListening();
      return;
    }
    listeningRef.current = true;
    setCallState("listening");
    startListening();
  }

  // 接听：在用户手势内解锁音频、开启收音与本地小窗，并激活房间开始控时。
  function answer() {
    if (closedRef.current || connected) return;
    setErrorMsg("");
    unlockAudio();
    setConnected(true);
    void activateRoom();
    // 支持自动语音识别才开麦；微信内置浏览器等不支持时保持待机，改用底部兜底输入。
    if (sttSupported) {
      setCallState("listening");
      listeningRef.current = true;
      startListening();
    } else {
      setCallState("idle");
      listeningRef.current = false;
    }
    if (localStartTimerRef.current) clearTimeout(localStartTimerRef.current);
    localStartTimerRef.current = setTimeout(() => {
      localStartTimerRef.current = null;
      if (!closedRef.current) void startLocalPreview();
    }, LOCAL_START_DELAY_MS);
  }

  // 把 pending 房间置为 active，让倒计时真正开始（后台暂停状态不会被覆盖）。
  async function activateRoom() {
    try {
      const supabase = getSupabaseBrowser();
      const { data } = await supabase.rpc("activate_room", { p_room_code: roomCode });
      const next = parseRoom(data);
      if (next) applyRoom(next);
    } catch {
      /* 忽略：失败时仍由后台控制 */
    }
  }

  // 倒计时归零、管理员强制结束或用户挂断时调用：立即停止录音、停止播放并断开。
  function shutdown(reason: string) {
    if (closedRef.current) return;
    closedRef.current = true;
    listeningRef.current = false;
    setPhase("blocked");
    setMessage(reason);
    stopListening();
    stopRecording();
    cleanupRecordStream();
    clearTimers();
    const el = audioRef.current;
    if (el) {
      el.pause();
      el.removeAttribute("src");
    }
    speakingRef.current = false;
    playResolveRef.current?.();
    stopLocalPreview();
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
  // 没有录音能力（或用户切到打字）时直接展示文字输入框。
  const showTextInput = textMode || !canRecord;

  return (
    <main className="relative h-[100dvh] w-full overflow-hidden bg-black text-white">
      <AvatarStage
        avatarUrl={room?.avatar_url ?? ""}
        callState={callState}
        connected={connected}
      />

      {/* 顶部居中：极简倒计时 */}
      <div className="pointer-events-none absolute inset-x-0 top-0 flex justify-center pt-4">
        <Countdown remaining={room?.remaining_seconds ?? 0} status={status} syncedAt={syncedAt} />
      </div>

      {errorMsg || localError ? (
        <div className="pointer-events-none absolute inset-x-0 top-14 z-30 flex justify-center px-6">
          <p className="rounded-full bg-black/60 px-4 py-1 text-center text-xs text-rose-200">
            {errorMsg || `本地摄像头：${localError}`}
          </p>
        </div>
      ) : null}

      {/* 右上角自己小窗，点击切换摄像头 */}
      {connected ? (
        <button
          type="button"
          onClick={switchCamera}
          aria-label="切换摄像头"
          className={SMALL_CLASS}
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
      ) : null}

      {/* 底部兜底：按住说话走后端识别，或直接打字发送（微信内置浏览器同样可用） */}
      {connected ? (
        <div className="absolute inset-x-0 bottom-28 z-20 mx-auto flex w-full max-w-md flex-col items-center gap-2 px-4">
          {!sttSupported ? (
            <p className="rounded-full bg-black/55 px-3 py-1 text-center text-[11px] text-amber-200">
              当前浏览器不支持自动语音识别，请用下方「按住说话」或「打字」发送
            </p>
          ) : null}
          <div className="flex w-full items-center gap-2">
            {showTextInput ? (
              <>
                <input
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") submitDraft();
                  }}
                  placeholder="打字告诉亲人你想说的话…"
                  className="min-w-0 flex-1 rounded-full bg-white/90 px-4 py-3 text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none"
                />
                <button
                  type="button"
                  onClick={submitDraft}
                  disabled={!draft.trim() || asrBusy}
                  className="shrink-0 rounded-full bg-emerald-500 px-5 py-3 text-sm font-semibold text-white shadow-lg transition active:scale-95 disabled:opacity-50"
                >
                  发送
                </button>
              </>
            ) : (
              <button
                type="button"
                onPointerDown={(event) => {
                  event.preventDefault();
                  void startRecording();
                }}
                onPointerUp={(event) => {
                  event.preventDefault();
                  stopRecording();
                }}
                onPointerLeave={() => {
                  if (recordActiveRef.current) cancelRecording();
                }}
                onPointerCancel={() => {
                  if (recordActiveRef.current) cancelRecording();
                }}
                onContextMenu={(event) => event.preventDefault()}
                disabled={asrBusy}
                style={{ touchAction: "none" }}
                className={`flex-1 select-none rounded-full py-3 text-sm font-semibold text-white shadow-lg transition active:scale-[0.99] disabled:opacity-50 ${
                  recording ? "bg-rose-500" : "bg-emerald-600"
                }`}
              >
                {asrBusy ? "正在识别…" : recording ? "松开发送" : "按住说话"}
              </button>
            )}
            {canRecord ? (
              <button
                type="button"
                onClick={() => {
                  setTextMode((value) => !value);
                  setDraft("");
                }}
                className="shrink-0 rounded-full bg-white/20 px-4 py-3 text-sm text-white backdrop-blur transition active:scale-95"
              >
                {showTextInput ? "录音" : "打字"}
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* 底部居中：微信风格圆形悬浮按钮 */}
      <div className="absolute inset-x-0 bottom-0 z-20 flex items-end justify-center gap-10 pb-10">
        {connected ? (
          <>
            {sttSupported ? (
              <RoundButton
                label={callState !== "idle" ? "静音" : "开启麦克风"}
                active={callState !== "idle"}
                onClick={toggleMic}
              >
                {callState !== "idle" ? <IconMic /> : <IconMicOff />}
              </RoundButton>
            ) : null}
            <RoundButton label="挂断" variant="danger" onClick={() => shutdown("通话已结束。")}>
              <IconHangup />
            </RoundButton>
            <RoundButton label="切换摄像头" onClick={switchCamera}>
              <IconFlip />
            </RoundButton>
          </>
        ) : (
          <button
            type="button"
            onClick={answer}
            className="flex h-20 w-20 items-center justify-center rounded-full bg-emerald-500 text-white shadow-lg transition active:scale-95"
            aria-label="接听"
          >
            <IconAnswer />
          </button>
        )}
      </div>

      <audio ref={audioRef} playsInline className="hidden" />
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

// 倒计时独立子组件：避免每秒刷新触发主画面重新渲染导致卡顿。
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

const SMALL_CLASS =
  "absolute bottom-52 right-4 z-20 h-40 w-28 overflow-hidden rounded-2xl border border-white/25 bg-slate-900 shadow-xl sm:h-52 sm:w-40";

// 通话主画面：居中展示亲人头像，说话时加柔和呼吸光圈，等待时加声波律动，memo 化避免倒计时刷新重绘。
const AvatarStage = memo(function AvatarStage({
  avatarUrl,
  callState,
  connected,
}: {
  avatarUrl: string;
  callState: CallState;
  connected: boolean;
}) {
  const speaking = callState === "speaking";
  const activeBars = callState === "listening" || speaking;

  return (
    <div className="absolute inset-0 z-0 flex flex-col items-center justify-center overflow-hidden bg-gradient-to-b from-slate-900 via-slate-950 to-black">
      <div className="relative flex h-[60vmin] max-h-80 w-[60vmin] max-w-80 items-center justify-center">
        {/* 说话时的柔和呼吸光圈 */}
        {speaking ? (
          <>
            <span className="absolute inset-0 rounded-full bg-emerald-400/25 animate-[breathe_2.4s_ease-in-out_infinite]" />
            <span className="absolute inset-6 rounded-full bg-emerald-300/20 animate-[breathe_2.4s_ease-in-out_infinite] [animation-delay:0.6s]" />
          </>
        ) : null}
        <div
          className={`relative h-full w-full overflow-hidden rounded-full border-2 bg-slate-800 shadow-2xl transition-colors ${
            speaking ? "border-emerald-300/70" : "border-white/15"
          }`}
        >
          {avatarUrl ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={avatarUrl} alt="亲人头像" className="h-full w-full object-cover" />
          ) : (
            <div className="flex h-full w-full items-center justify-center">
              <IconAvatar />
            </div>
          )}
        </div>
      </div>

      <div className="mt-8 flex flex-col items-center gap-3">
        {connected ? (
          <>
            <WaveBars active={activeBars} speaking={speaking} />
            <p className="text-sm text-white/85">{STATUS_TEXT[callState]}</p>
          </>
        ) : (
          <p className="text-sm text-white/70">点击下方绿色按钮开始通话</p>
        )}
      </div>
    </div>
  );
});

// 声波柱：亲人说话时翠绿律动，等待客户说话时白色律动。
function WaveBars({ active, speaking }: { active: boolean; speaking: boolean }) {
  return (
    <div className="flex h-6 items-end gap-1">
      {[0, 1, 2, 3, 4].map((index) => (
        <span
          key={index}
          className={`w-1 origin-bottom rounded-full ${speaking ? "bg-emerald-300" : "bg-white/60"} ${
            active ? "animate-[soundwave_1s_ease-in-out_infinite]" : ""
          }`}
          style={{ height: "100%", animationDelay: `${index * 0.12}s` }}
        />
      ))}
    </div>
  );
}

function IconAvatar() {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" className="h-24 w-24 text-white/25">
      <path d="M12 12a5 5 0 1 0 0-10 5 5 0 0 0 0 10Zm0 2c-4.4 0-8 2.5-8 5.5V22h16v-2.5c0-3-3.6-5.5-8-5.5Z" />
    </svg>
  );
}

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
