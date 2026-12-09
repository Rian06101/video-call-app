"use client";

import { memo, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { displayedSeconds, formatDuration, isRoomClosed } from "@/lib/format";
import { buildSystemPrompt, HISTORY_ROUNDS } from "@/lib/persona";
import { parseRoom } from "@/lib/parse-room";
import { getSupabaseBrowser, hasPublicSupabaseEnv } from "@/lib/supabase/browser";
import { INVALID_LINK_MESSAGE, type Room, type RoomStatus } from "@/lib/types";

type Phase = "loading" | "profile" | "live" | "blocked";
// 通话中的语音状态：idle=待机（麦克风关闭），listening=听客户说，thinking=思考中，speaking=亲人说话。
type CallState = "idle" | "listening" | "thinking" | "speaking";
type ChatTurn = { role: "user" | "assistant"; content: string };

const BLOCKED = INVALID_LINK_MESSAGE;
// 接听后延迟多久开启本地小窗，先让收音启动，避免抢占资源。
const LOCAL_START_DELAY_MS = 500;
// 极短的静默 WAV：在“接听”手势内播放一次，解锁移动端音频自动播放权限（iOS Safari / 微信）。
const SILENT_AUDIO =
  "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQAAAAA=";
// 录音编码：微信/安卓多为 webm(opus)，iOS Safari 为 mp4。
const RECORD_MIMES = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"];
// 小于该字节数视为“没说话”，直接丢弃，避免白发一次识别请求。
const MIN_RECORD_BYTES = 1200;
// 本地保留的对话记忆条数（12 轮 = 24 条），与服务端一致。
const HISTORY_LIMIT = HISTORY_ROUNDS * 2;

// ===== Web Audio VAD 参数：用麦克风音量实时判断说话/停顿，替代不可靠的 Web Speech API =====
// VAD 检测间隔与启动阈值。
const VAD_INTERVAL_MS = 90;
const VAD_THRESHOLD = 0.02;
// 连续这么多帧超过阈值才判定“开始说话”，避免环境噪声误触发。
const VAD_START_FRAMES = 3;
// 静音停顿超过该时长即自动截断发送（0.65 秒，说话一停立刻发送，压低等待）。
const SILENCE_MS = 650;
// 单句最长录音时长，防止误触发导致超长录音。
const MAX_UTTERANCE_MS = 15000;

const STATUS_TEXT: Record<CallState, string> = {
  idle: "麦克风已关闭",
  listening: "正在听你说…",
  thinking: "正在回想…",
  speaking: "正在说话…",
};

// 浏览器是否支持 MediaRecorder + Web Audio（Safari 与微信内置浏览器均已支持）。
function hasVadSupport(): boolean {
  if (typeof window === "undefined") return false;
  return typeof window.MediaRecorder === "function" && Boolean(getAudioContextCtor());
}

function getAudioContextCtor(): typeof AudioContext | null {
  if (typeof window === "undefined") return null;
  const scope = window as unknown as {
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
  };
  return scope.AudioContext ?? scope.webkitAudioContext ?? null;
}

// 挑选当前浏览器支持的录音编码。
function pickRecorderMime(): string {
  if (typeof window === "undefined" || typeof window.MediaRecorder !== "function") return "";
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

// 客户资料（称呼/关系 + 专属回忆）：按 room_code 隔离存在本机，每个新房间都要求重新填写一次。
type SavedProfile = { relationship: string; memories: string };
const PROFILE_KEY_PREFIX = "call-room-profile:";

function readSavedProfile(roomCode: string): SavedProfile | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(`${PROFILE_KEY_PREFIX}${roomCode}`);
    if (!raw) return null;
    const data = JSON.parse(raw) as { relationship?: unknown; memories?: unknown };
    const relationship = typeof data.relationship === "string" ? data.relationship.trim() : "";
    const memories = typeof data.memories === "string" ? data.memories.trim() : "";
    // 没有称呼视为从未提交过，强制重新填写。
    if (!relationship) return null;
    return { relationship, memories };
  } catch {
    return null;
  }
}

function writeSavedProfile(roomCode: string, profile: SavedProfile) {
  try {
    window.localStorage.setItem(`${PROFILE_KEY_PREFIX}${roomCode}`, JSON.stringify(profile));
  } catch {
    /* 隐私模式等写入失败时仅保留内存配置 */
  }
}

// 统一调用服务端 D-ID 代理：API Key 只在服务端，前端只做 WebRTC 协商/说话指令。
async function didRequest(action: string, payload: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const response = await fetch("/api/did/streams", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action, ...payload }),
  });
  if (!response.ok) throw new Error(`D-ID ${action} 失败(${response.status})`);
  return (await response.json()) as Record<string, unknown>;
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
  // 数字人视频是否已就绪：就绪后主画面切换为 D-ID 实时视频，否则显示动画头像。
  const [avatarVideoOn, setAvatarVideoOn] = useState(false);
  const [callState, setCallState] = useState<CallState>("idle");
  const [errorMsg, setErrorMsg] = useState("");
  const [localError, setLocalError] = useState("");
  // 麦克风是否开启（VAD 自动收音）；录音中；是否切到打字；打字草稿；识别/思考进行中。
  const [micOn, setMicOn] = useState(false);
  const [recording, setRecording] = useState(false);
  const [textMode, setTextMode] = useState(false);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  // 资料填写表单：称呼/关系（必填）与专属回忆（选填）。
  const [profileRelationship, setProfileRelationship] = useState("");
  const [profileMemories, setProfileMemories] = useState("");
  const [profileError, setProfileError] = useState("");

  const audioRef = useRef<HTMLAudioElement>(null);
  const localVideoRef = useRef<HTMLVideoElement>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const closedRef = useRef(false);
  const facingRef = useRef<"user" | "environment">("user");
  const playResolveRef = useRef<(() => void) | null>(null);
  const localStartTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const historyRef = useRef<ChatTurn[]>([]);
  // 房间配置缓存（客户填写的身份称呼 / 专属回忆 / 音色）：资料提交后固定，之后随每轮请求上传。
  const roomConfigRef = useRef<{ systemPrompt: string; memories: string; voiceId: string } | null>(null);
  // 资料是否已提交：提交前允许跟随房间行更新；提交后不再被每秒的 tick 覆盖。
  const profileSubmittedRef = useRef(false);

  // 麦克风 + VAD
  const micOnRef = useRef(false);
  const micStreamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const analyseSourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const vadBufRef = useRef<Uint8Array<ArrayBuffer> | null>(null);
  const vadTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const noiseFloorRef = useRef(0.01);
  const speechFramesRef = useRef(0);
  const silenceSinceRef = useRef(0);
  const utteranceStartRef = useRef(0);

  // 单句录音
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const recordingRef = useRef(false);
  const discardRef = useRef(false);
  const manualSendRef = useRef(false);

  // 请求与播放
  const busyRef = useRef(false);
  const playingRef = useRef(false);
  const playQueueRef = useRef<string[]>([]);
  const playGenRef = useRef(0);
  const streamAbortRef = useRef<AbortController | null>(null);
  // 对话轮次代次号：打断/新一轮会自增，用于让被打断的旧轮次不再改动状态。
  const turnGenRef = useRef(0);

  // 照片驱动数字人（D-ID Streams WebRTC）：会话连接、声音输出节点与“正在说话”状态。
  const avatarVideoRef = useRef<HTMLVideoElement>(null);
  const didSessionRef = useRef<{
    pc: RTCPeerConnection;
    streamId: string;
    sessionId: string;
    ctx: AudioContext | null;
    audioSource: MediaStreamAudioSourceNode | null;
  } | null>(null);
  const avatarSpeakingRef = useRef(false);
  const avatarSpeakTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // 录音能力只在浏览器端探测（服务端与首帧固定为 false），避免 SSR 与客户端不一致。
  const canRecord = useSyncExternalStore(
    () => () => undefined,
    () => hasVadSupport(),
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
      // 本房间本设备已提交过资料才直接进通话；否则必须先停留在资料填写页。
      const saved = readSavedProfile(roomCode);
      if (saved) {
        roomConfigRef.current = {
          systemPrompt: buildSystemPrompt(saved.relationship, saved.memories),
          memories: saved.memories,
          voiceId: next.voice_id ?? "",
        };
        profileSubmittedRef.current = true;
        setPhase("live");
      } else {
        // 预填后台可能已写入的专属回忆，称呼仍要求客户明确填写。
        setProfileMemories(next.memories ?? "");
        setPhase("profile");
      }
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

  // 离开页面时兜底释放 VAD、播放队列、数字人连接与本地摄像头。
  useEffect(() => {
    const el = audioRef.current;
    return () => {
      closedRef.current = true;
      clearTimers();
      finishUtterance(true);
      teardownAudio();
      streamAbortRef.current?.abort();
      interruptPlayback();
      teardownDigitalHuman(false);
      if (el) {
        el.pause();
        el.removeAttribute("src");
      }
      localStreamRef.current?.getTracks().forEach((track) => track.stop());
      localStreamRef.current = null;
    };
  }, []);

  function clearTimers() {
    if (localStartTimerRef.current) clearTimeout(localStartTimerRef.current);
    if (vadTimerRef.current) clearInterval(vadTimerRef.current);
    localStartTimerRef.current = null;
    vadTimerRef.current = null;
  }

  // 统一写入房间快照：同时刷新同步时间戳，供倒计时插值使用。
  function applyRoom(next: Room) {
    setRoom(next);
    setSyncedAt(Date.now());
    // 资料提交前跟随房间行缓存；提交后以客户填写的资料为准，避免 tick 每秒覆盖。
    if (!profileSubmittedRef.current) {
      roomConfigRef.current = {
        systemPrompt: next.system_prompt ?? "",
        memories: next.memories ?? "",
        voiceId: next.voice_id ?? "",
      };
    }
  }

  // 根据“麦克风 / 请求 / 播放 / 数字人说话”四个状态推导出展示状态。
  function refreshState() {
    if (closedRef.current) return;
    if (playingRef.current || avatarSpeakingRef.current) setCallState("speaking");
    else if (busyRef.current) setCallState("thinking");
    else if (micOnRef.current) setCallState("listening");
    else setCallState("idle");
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

  // 在“接听”手势内用静默音频解锁播放权限。
  function unlockAudio() {
    const el = audioRef.current;
    if (!el) return;
    el.src = SILENT_AUDIO;
    void el.play().catch(() => undefined);
  }

  // ===== 麦克风 + VAD =====

  // 释放 AudioContext、采集节点与麦克风流。
  function teardownAudio() {
    if (vadTimerRef.current) {
      clearInterval(vadTimerRef.current);
      vadTimerRef.current = null;
    }
    analyseSourceRef.current?.disconnect();
    analyseSourceRef.current = null;
    analyserRef.current = null;
    vadBufRef.current = null;
    const ctx = audioCtxRef.current;
    audioCtxRef.current = null;
    if (ctx) void ctx.close().catch(() => undefined);
    micStreamRef.current?.getTracks().forEach((track) => track.stop());
    micStreamRef.current = null;
  }

  // 开启麦克风：建立 VAD 分析链并启动检测循环。
  async function startMic() {
    if (closedRef.current || micOnRef.current) return;
    setErrorMsg("");
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      if (closedRef.current) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      const Ctor = getAudioContextCtor();
      if (!Ctor) {
        stream.getTracks().forEach((track) => track.stop());
        setTextMode(true);
        return;
      }
      const ctx = new Ctor();
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      source.connect(analyser);
      void ctx.resume().catch(() => undefined);

      micStreamRef.current = stream;
      audioCtxRef.current = ctx;
      analyseSourceRef.current = source;
      analyserRef.current = analyser;
      noiseFloorRef.current = 0.01;
      speechFramesRef.current = 0;
      silenceSinceRef.current = 0;

      micOnRef.current = true;
      setMicOn(true);
      refreshState();
      if (!vadTimerRef.current) vadTimerRef.current = setInterval(vadTick, VAD_INTERVAL_MS);
    } catch {
      setErrorMsg("无法使用麦克风，请检查浏览器权限或改用打字");
      setTextMode(true);
    }
  }

  // 关闭麦克风：停止检测并释放采集资源。
  function stopMic() {
    micOnRef.current = false;
    setMicOn(false);
    finishUtterance(true);
    teardownAudio();
    refreshState();
  }

  function toggleMic() {
    if (micOnRef.current) stopMic();
    else void startMic();
  }

  // VAD 循环：按音量判断说话起点/停顿终点，自动录一句就走一次识别。
  function vadTick() {
    if (closedRef.current || !micOnRef.current) return;
    const analyser = analyserRef.current;
    if (!analyser) return;
    let buf = vadBufRef.current;
    if (!buf || buf.length !== analyser.fftSize) {
      buf = new Uint8Array(analyser.fftSize);
      vadBufRef.current = buf;
    }
    analyser.getByteTimeDomainData(buf);

    let sum = 0;
    for (let i = 0; i < buf.length; i += 1) {
      const v = (buf[i] - 128) / 128;
      sum += v * v;
    }
    const rms = Math.sqrt(sum / buf.length);

    // 亲人正在说话或处理请求时暂停采集，避免把自己的声音当成客户说话（防回音）。
    if (busyRef.current || playingRef.current || avatarSpeakingRef.current) {
      speechFramesRef.current = 0;
      if (recordingRef.current) finishUtterance(true);
      return;
    }

    const threshold = Math.max(VAD_THRESHOLD, noiseFloorRef.current * 3);
    if (rms < threshold) {
      // 缓慢跟踪环境噪声基线，适配不同设备/环境的底噪。
      noiseFloorRef.current = noiseFloorRef.current * 0.98 + rms * 0.02;
    }

    if (!recordingRef.current) {
      if (rms >= threshold) {
        speechFramesRef.current += 1;
        if (speechFramesRef.current >= VAD_START_FRAMES) startUtterance();
      } else {
        speechFramesRef.current = 0;
      }
      return;
    }

    // 录音中：音量持续低于阈值达 SILENCE_MS 即自动截断发送。
    const now = Date.now();
    if (rms >= threshold) {
      silenceSinceRef.current = 0;
    } else if (silenceSinceRef.current === 0) {
      silenceSinceRef.current = now;
    } else if (now - silenceSinceRef.current >= SILENCE_MS) {
      finishUtterance(false);
      return;
    }
    if (now - utteranceStartRef.current >= MAX_UTTERANCE_MS) finishUtterance(false);
  }

  // 开始录制一句：复用常驻麦克风流，新建一个 MediaRecorder。
  function startUtterance() {
    if (recordingRef.current || closedRef.current) return;
    const stream = micStreamRef.current;
    if (!stream) return;
    const mime = pickRecorderMime();
    let recorder: MediaRecorder;
    try {
      recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    } catch {
      return;
    }
    recorderRef.current = recorder;
    chunksRef.current = [];
    discardRef.current = false;
    recorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) chunksRef.current.push(event.data);
    };
    recorder.onstop = () => {
      const baseMime = (recorder.mimeType || mime || "audio/webm").split(";")[0];
      const blob = new Blob(chunksRef.current, { type: baseMime });
      chunksRef.current = [];
      recorderRef.current = null;
      recordingRef.current = false;
      setRecording(false);
      const manual = manualSendRef.current;
      manualSendRef.current = false;
      void handleUtterance(blob, discardRef.current, manual);
    };
    recordingRef.current = true;
    setRecording(true);
    utteranceStartRef.current = Date.now();
    silenceSinceRef.current = 0;
    speechFramesRef.current = 0;
    try {
      recorder.start();
    } catch {
      recordingRef.current = false;
      setRecording(false);
    }
  }

  // 结束当前录音；discard=true 时丢弃不发送。
  function finishUtterance(discard: boolean) {
    if (discard) discardRef.current = true;
    speechFramesRef.current = 0;
    silenceSinceRef.current = 0;
    const recorder = recorderRef.current;
    if (recorder && recorder.state !== "inactive") {
      try {
        recorder.stop();
      } catch {
        /* ignore */
      }
    }
  }

  // 录音结束：太短则丢弃，否则转 data URL 交给后端识别。
  async function handleUtterance(blob: Blob, discard: boolean, manual: boolean) {
    if (closedRef.current || discard) return;
    if (blob.size < MIN_RECORD_BYTES) {
      if (manual) setErrorMsg("说话时间太短，请多说几个字");
      return;
    }
    const dataUrl = await blobToDataUrl(blob);
    if (!dataUrl || closedRef.current) return;
    await recognizeAndReply(dataUrl, !manual);
  }

  // 把录音发给后端识别，拿到文字后交给流式回复。
  async function recognizeAndReply(dataUrl: string, silent: boolean) {
    if (closedRef.current) return;
    const gen = turnGenRef.current;
    busyRef.current = true;
    setBusy(true);
    setErrorMsg("");
    refreshState();
    try {
      const response = await fetch("/api/bailian/asr", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ roomCode, audio: dataUrl }),
      });
      const body = (await response.json()) as { text?: string; error?: string };
      // 识别期间若已被打断（代次变化）或通话结束，则丢弃这次结果，避免打断后仍触发回复。
      if (closedRef.current || turnGenRef.current !== gen) return;
      if (!response.ok || !body.text) {
        // 自动收音（可能只是环境噪声）失败时静默忽略，避免频繁打扰。
        if (!silent) setErrorMsg(body.error || "没有听清，请再说一次");
        return;
      }
      await runTurn(body.text);
    } catch {
      if (!closedRef.current && turnGenRef.current === gen && !silent) {
        setErrorMsg("识别失败，请重试或改用打字");
      }
    } finally {
      // runTurn 内部已负责收尾；仅当本轮未被接手（无后续回复）时才复位状态。
      if (turnGenRef.current === gen) {
        busyRef.current = false;
        setBusy(false);
        refreshState();
      }
    }
  }

  // 听→想→说：把文字发给流式端点，边收句子边入队播放（首句一到就开口）。
  async function runTurn(text: string) {
    const clean = text.trim();
    if (!clean || closedRef.current) return;
    // 新一轮即开启新代次，被它接手的旧轮次不得再改动状态。
    const gen = (turnGenRef.current += 1);
    busyRef.current = true;
    setBusy(true);
    setErrorMsg("");
    refreshState();
    // 打断上一轮还在播的语音，避免重叠。
    interruptPlayback();

    const history = historyRef.current.slice(-HISTORY_LIMIT);
    historyRef.current.push({ role: "user", content: clean });
    historyRef.current = historyRef.current.slice(-HISTORY_LIMIT);

    const controller = new AbortController();
    streamAbortRef.current = controller;
    let reply = "";

    try {
      const response = await fetch("/api/bailian/turn", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ roomCode, text: clean, history, config: roomConfigRef.current ?? undefined }),
        signal: controller.signal,
      });
      if (!response.ok) {
        const detail = (await response.json().catch(() => null)) as { error?: string } | null;
        setErrorMsg(detail?.error || "亲人暂时没听清，请再说一次");
        return;
      }
      // 非流式 JSON 响应只可能是「无效杂音已被拦截」，静默忽略，绝不乱回复。
      const contentType = response.headers.get("content-type") ?? "";
      if (!contentType.includes("ndjson")) {
        await response.json().catch(() => null);
        return;
      }
      if (!response.body) {
        setErrorMsg("亲人暂时没听清，请再说一次");
        return;
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let newlineIndex = buffer.indexOf("\n");
        while (newlineIndex >= 0) {
          const line = buffer.slice(0, newlineIndex).trim();
          buffer = buffer.slice(newlineIndex + 1);
          newlineIndex = buffer.indexOf("\n");
          if (!line) continue;
          let event: { type?: string; audio?: string; text?: string; reply?: string; message?: string };
          try {
            event = JSON.parse(line) as typeof event;
          } catch {
            continue;
          }
          if (event.type === "audio" && event.audio) {
            const sentence = typeof event.text === "string" ? event.text : "";
            // 数字人已就绪时按句驱动它张嘴说话；否则用高情感 TTS 音频本地播放。
            if (sentence && didSessionRef.current) speakWithAvatar(sentence, event.audio);
            else enqueueAudio(event.audio);
          } else if (event.type === "done" && typeof event.reply === "string") reply = event.reply;
          else if (event.type === "error") setErrorMsg(event.message || "生成回复失败");
        }
      }
    } catch (error) {
      if ((error as Error)?.name !== "AbortError" && !closedRef.current) {
        setErrorMsg("网络异常，请再说一次");
      }
    } finally {
      if (reply) {
        historyRef.current.push({ role: "assistant", content: reply });
        historyRef.current = historyRef.current.slice(-HISTORY_LIMIT);
      }
      if (streamAbortRef.current === controller) streamAbortRef.current = null;
      // 仅当仍是当前代次时才复位状态；被打断的旧轮次不得覆盖新一轮。
      if (turnGenRef.current === gen) {
        busyRef.current = false;
        setBusy(false);
        refreshState();
      }
    }
  }

  // ===== 播放队列：逐句到达即入队，按序无缝播放 =====

  function enqueueAudio(dataUrl: string) {
    playQueueRef.current.push(dataUrl);
    if (!playingRef.current) void drainQueue();
  }

  // 顺序播放队列里的每一段短句语音；被打断时（代次变化）立即退出。
  async function drainQueue() {
    if (playingRef.current) return;
    playingRef.current = true;
    const gen = playGenRef.current + 1;
    playGenRef.current = gen;
    refreshState();
    while (!closedRef.current && playGenRef.current === gen && playQueueRef.current.length > 0) {
      const url = playQueueRef.current.shift();
      if (!url) break;
      await playAudio(url);
    }
    // 若已被打断，交由新的播放循环接管。
    if (playGenRef.current !== gen) return;
    playingRef.current = false;
    refreshState();
  }

  // 播放单段音频；结束/出错/被打断时 resolve。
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
        if (playResolveRef.current === finish) playResolveRef.current = null;
        resolve();
      };
      playResolveRef.current = finish;
      el.addEventListener("ended", finish);
      el.addEventListener("error", finish);
      el.src = dataUrl;
      const playback = el.play();
      if (playback) playback.catch(() => finish());
    });
  }

  // 停止播放并清空队列（用于打断/挂断）。
  function interruptPlayback() {
    playGenRef.current += 1;
    playQueueRef.current = [];
    playingRef.current = false;
    const el = audioRef.current;
    if (el) {
      el.pause();
      el.removeAttribute("src");
    }
    playResolveRef.current?.();
    playResolveRef.current = null;
    refreshState();
  }

  // “打断”按钮：中断在途请求与正在播放的语音，回到收音。
  function interruptAll() {
    // 让被打断的旧轮次（识别/请求）失效，不再改动状态。
    turnGenRef.current += 1;
    streamAbortRef.current?.abort();
    streamAbortRef.current = null;
    busyRef.current = false;
    setBusy(false);
    stopAvatarSpeaking();
    interruptPlayback();
    refreshState();
  }

  // “立即发送”：不等静音，直接结束录音并送去识别。
  function sendUtteranceNow() {
    if (!recordingRef.current) return;
    manualSendRef.current = true;
    finishUtterance(false);
  }

  // 打字发送兜底。
  function submitDraft() {
    const text = draft.trim();
    if (!text || busyRef.current) return;
    setDraft("");
    void runTurn(text);
  }

  // 录音 / 打字 切换：切到打字时关麦，切回录音时重新开麦。
  function toggleTextMode() {
    const next = !textMode;
    setTextMode(next);
    setDraft("");
    if (next) {
      if (micOnRef.current) stopMic();
    } else if (canRecord) {
      void startMic();
    }
  }

  // 资料表单提交：保存“称呼/关系 + 专属回忆”，立即进入通话并开始倒计时。
  function submitProfile() {
    const relationship = profileRelationship.trim();
    if (!relationship) {
      setProfileError("请先填写 TA 是你的谁，或你怎么称呼 TA。");
      return;
    }
    const memories = profileMemories.trim();
    roomConfigRef.current = {
      systemPrompt: buildSystemPrompt(relationship, memories),
      memories,
      voiceId: room?.voice_id ?? "",
    };
    profileSubmittedRef.current = true;
    writeSavedProfile(roomCode, { relationship, memories });
    setProfileError("");
    setPhase("live");
    answer();
  }

  // ===== 照片驱动数字人（D-ID Streams WebRTC）=====

  function stopAvatarSpeaking() {
    if (avatarSpeakTimerRef.current) {
      clearTimeout(avatarSpeakTimerRef.current);
      avatarSpeakTimerRef.current = null;
    }
    avatarSpeakingRef.current = false;
  }

  // D-ID 在服务端按顺序排队播报，前端按文本长度粗略标记“正在说话”，用于状态提示与防回音。
  function pulseAvatarSpeaking(text: string) {
    if (avatarSpeakTimerRef.current) clearTimeout(avatarSpeakTimerRef.current);
    avatarSpeakingRef.current = true;
    refreshState();
    const duration = Math.min(15000, Math.max(1500, text.length * 190));
    avatarSpeakTimerRef.current = setTimeout(() => {
      avatarSpeakTimerRef.current = null;
      avatarSpeakingRef.current = false;
      refreshState();
    }, duration);
  }

  function teardownDigitalHuman(closeRemote = true) {
    const session = didSessionRef.current;
    didSessionRef.current = null;
    setAvatarVideoOn(false);
    stopAvatarSpeaking();
    if (!session) return;
    try {
      session.audioSource?.disconnect();
    } catch {
      /* ignore */
    }
    void session.ctx?.close().catch(() => undefined);
    try {
      session.pc.ontrack = null;
      session.pc.onicecandidate = null;
      session.pc.onconnectionstatechange = null;
      session.pc.close();
    } catch {
      /* ignore */
    }
    const el = avatarVideoRef.current;
    if (el) el.srcObject = null;
    if (closeRemote) {
      void didRequest("close", { streamId: session.streamId, sessionId: session.sessionId }).catch(
        () => undefined,
      );
    }
  }

  // 用房间里的亲人头像创建 D-ID 实时数字人，建立 WebRTC 播放流；失败则保持头像动画降级。
  async function startDigitalHuman(sourceUrl: string) {
    if (didSessionRef.current || closedRef.current) return;
    if (typeof window === "undefined" || typeof window.RTCPeerConnection !== "function") return;

    // 在「接听 / 保存并开始通话」的用户手势内创建并唤醒 AudioContext，
    // 数字人的声音直接走这里输出，绕开 iOS / 微信对异步自动播放的限制。
    const Ctor = getAudioContextCtor();
    let ctx: AudioContext | null = null;
    try {
      ctx = Ctor ? new Ctor() : null;
      void ctx?.resume().catch(() => undefined);
    } catch {
      ctx = null;
    }

    try {
      const created = await didRequest("create", { sourceUrl });
      const streamId = typeof created.id === "string" ? created.id : "";
      const sessionId = typeof created.session_id === "string" ? created.session_id : "";
      const offer = created.offer as RTCSessionDescriptionInit | null | undefined;
      if (!streamId || !sessionId || !offer?.sdp) throw new Error("D-ID 会话参数不完整");
      if (closedRef.current) {
        void didRequest("close", { streamId, sessionId }).catch(() => undefined);
        void ctx?.close().catch(() => undefined);
        return;
      }

      const iceServers = Array.isArray(created.ice_servers) ? (created.ice_servers as RTCIceServer[]) : [];
      const pc = new window.RTCPeerConnection({ iceServers });
      const session = {
        pc,
        streamId,
        sessionId,
        ctx,
        audioSource: null as MediaStreamAudioSourceNode | null,
      };
      didSessionRef.current = session;

      pc.ontrack = (event) => {
        const [stream] = event.streams;
        if (!stream) return;
        const el = avatarVideoRef.current;
        if (el) {
          if (el.srcObject !== stream) el.srcObject = stream;
          // 有 AudioContext 时声音走 Web Audio、视频保持静音；没有则退回视频元素自带音轨。
          el.muted = !ctx;
          void el.play().catch(() => undefined);
        }
        if (event.track.kind === "audio" && ctx && !session.audioSource) {
          try {
            session.audioSource = ctx.createMediaStreamSource(stream);
            session.audioSource.connect(ctx.destination);
          } catch {
            /* 无法接管音频时至少保留画面 */
          }
        }
        setAvatarVideoOn(true);
      };
      pc.onicecandidate = (event) => {
        if (!event.candidate) return;
        void didRequest("ice", {
          streamId,
          sessionId,
          candidate: event.candidate.toJSON(),
        }).catch(() => undefined);
      };
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === "failed" || pc.connectionState === "closed") {
          if (didSessionRef.current?.pc === pc) teardownDigitalHuman();
        }
      };

      await pc.setRemoteDescription(offer);
      const answerDesc = await pc.createAnswer();
      await pc.setLocalDescription(answerDesc);
      await didRequest("sdp", {
        streamId,
        sessionId,
        answer: { type: answerDesc.type, sdp: answerDesc.sdp },
      });
    } catch (error) {
      console.warn("数字人视频加载失败，已降级为亲人头像动画", error);
      const hadSession = didSessionRef.current !== null;
      teardownDigitalHuman();
      // 会话还没建立就失败时，手动释放手势内创建的 AudioContext，避免泄漏。
      if (!hadSession) void ctx?.close().catch(() => undefined);
    }
  }

  // 把一句回复交给数字人张嘴说出；驱动失败则降级为本地音频，保证客户仍能听到。
  function speakWithAvatar(text: string, audio: string) {
    const session = didSessionRef.current;
    if (!session) {
      enqueueAudio(audio);
      return;
    }
    pulseAvatarSpeaking(text);
    void didRequest("talk", { streamId: session.streamId, sessionId: session.sessionId, text }).catch(
      () => {
        if (didSessionRef.current !== session) return;
        teardownDigitalHuman();
        enqueueAudio(audio);
      },
    );
  }

  // 预热音频通路：手势内解锁 <audio> 自动播放并唤醒 Web Audio，避免首句被吞或起播卡顿。
  function prewarmPlayback() {
    unlockAudio();
    const Ctor = getAudioContextCtor();
    if (!Ctor) return;
    try {
      const ctx = new Ctor();
      void ctx.resume().catch(() => undefined);
      setTimeout(() => void ctx.close().catch(() => undefined), 1500);
    } catch {
      /* ignore */
    }
  }

  // 接听：在用户手势内解锁音频、开启麦克风（VAD）与本地小窗，并激活房间开始控时。
  function answer() {
    if (closedRef.current || connected) return;
    setErrorMsg("");
    prewarmPlayback();
    setConnected(true);
    void activateRoom();
    if (canRecord) {
      void startMic();
    } else {
      setTextMode(true);
      refreshState();
    }
    // 有亲人头像时启动照片驱动的数字人视频；未配置或失败自动停留在头像动画。
    if (room?.avatar_url) {
      void startDigitalHuman(room.avatar_url);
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

  // 倒计时归零、管理员强制结束或用户挂断时调用：立即停止录音、播放并断开。
  function shutdown(reason: string) {
    if (closedRef.current) return;
    closedRef.current = true;
    setPhase("blocked");
    setMessage(reason);
    clearTimers();
    streamAbortRef.current?.abort();
    streamAbortRef.current = null;
    busyRef.current = false;
    finishUtterance(true);
    teardownAudio();
    interruptPlayback();
    teardownDigitalHuman();
    const el = audioRef.current;
    if (el) {
      el.pause();
      el.removeAttribute("src");
    }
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
  const hint = !canRecord
    ? "当前浏览器不支持录音，请用下方打字发送"
    : !micOn
      ? "点击下方麦克风开启对话"
      : recording
        ? "正在聆听，说完停顿一下我就回应"
        : callState === "thinking"
          ? "正在回想…"
          : callState === "speaking"
            ? "正在说话，点「打断」可插话"
            : "对着手机说话即可，停顿后自动发送";

  return (
    <main className="relative h-[100dvh] w-full overflow-hidden bg-black text-white">
      <AvatarStage
        avatarUrl={room?.avatar_url ?? ""}
        callState={callState}
        connected={connected}
        videoRef={avatarVideoRef}
        videoOn={avatarVideoOn}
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

      {/* 底部兜底：VAD 自动收音之外，仍保留「立即发送」与「打字」两条手动通道 */}
      {connected ? (
        <div className="absolute inset-x-0 bottom-24 z-20 mx-auto flex w-full max-w-md items-center gap-2 px-4">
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
                disabled={!draft.trim() || busy}
                className="shrink-0 rounded-full bg-emerald-500 px-5 py-3 text-sm font-semibold text-white shadow-lg transition active:scale-95 disabled:opacity-50"
              >
                发送
              </button>
            </>
          ) : recording ? (
            <button
              type="button"
              onClick={sendUtteranceNow}
              className="flex-1 rounded-full bg-emerald-500 py-3 text-sm font-semibold text-white shadow-lg transition active:scale-[0.99]"
            >
              立即发送
            </button>
          ) : (
            <p className="flex-1 truncate rounded-full bg-black/45 px-4 py-3 text-center text-xs text-white/75">
              {hint}
            </p>
          )}
          {canRecord ? (
            <button
              type="button"
              onClick={toggleTextMode}
              className="shrink-0 rounded-full bg-white/20 px-4 py-3 text-sm text-white backdrop-blur transition active:scale-95"
            >
              {showTextInput ? "录音" : "打字"}
            </button>
          ) : null}
        </div>
      ) : null}

      {/* 底部居中：微信风格圆形悬浮按钮 */}
      <div className="absolute inset-x-0 bottom-0 z-20 flex items-end justify-center gap-6 pb-10">
        {connected ? (
          <>
            {canRecord ? (
              <RoundButton
                label={micOn ? "关闭麦克风" : "开启麦克风"}
                active={micOn}
                onClick={toggleMic}
              >
                {micOn ? <IconMic /> : <IconMicOff />}
              </RoundButton>
            ) : null}
            {busy || callState === "speaking" ? (
              <RoundButton label="打断" variant="warn" onClick={interruptAll}>
                <IconStop />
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

      <audio ref={audioRef} playsInline preload="auto" className="hidden" />

      {/* 资料填写遮罩：本房间本设备未提交过称呼/回忆时强制停留在此，填完才接通并开始计时。 */}
      {phase === "profile" ? (
        <div className="absolute inset-0 z-50 overflow-y-auto bg-black text-white">
          <div className="flex min-h-full items-center justify-center px-4 py-8">
            <form
              onSubmit={(event) => {
                event.preventDefault();
                submitProfile();
              }}
              className="w-full max-w-md rounded-3xl border border-white/10 bg-white/5 p-6"
            >
              <h1 className="text-xl font-semibold">先告诉我，TA 是谁？</h1>
              <p className="mt-2 text-sm text-slate-300">
                这些资料只保存在本机，用来让「TA」记得你们的关系和共同回忆。填完点下方按钮才会接通并开始计时。
              </p>

              <label className="mt-6 block text-sm text-slate-300" htmlFor="profile-relationship">
                TA 是你的谁 / 你怎么称呼 TA
                <input
                  id="profile-relationship"
                  value={profileRelationship}
                  onChange={(event) => setProfileRelationship(event.target.value)}
                  placeholder="例如：妈妈、奶奶、老朋友老张"
                  autoComplete="off"
                  className="mt-2 w-full rounded-xl border border-white/10 bg-white/10 px-4 py-3 text-base text-white placeholder:text-white/35 focus:border-emerald-400/60 focus:outline-none"
                />
              </label>

              <label className="mt-4 block text-sm text-slate-300" htmlFor="profile-memories">
                你们的专属回忆与特殊经历（选填）
                <textarea
                  id="profile-memories"
                  value={profileMemories}
                  onChange={(event) => setProfileMemories(event.target.value)}
                  rows={4}
                  placeholder="例如：最爱吃红烧肉，口头禅是「慢慢来」，最近刚搬了新家…"
                  className="mt-2 w-full resize-none rounded-xl border border-white/10 bg-white/10 px-4 py-3 text-base text-white placeholder:text-white/35 focus:border-emerald-400/60 focus:outline-none"
                />
              </label>

              {profileError ? <p className="mt-3 text-xs text-rose-300">{profileError}</p> : null}

              <button
                type="submit"
                disabled={!profileRelationship.trim()}
                className="mt-6 w-full rounded-full bg-emerald-500 py-3 text-sm font-semibold text-white shadow-lg transition active:scale-[0.99] disabled:opacity-50"
              >
                保存并开始通话
              </button>
            </form>
          </div>
        </div>
      ) : null}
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
  variant?: "default" | "danger" | "warn";
  active?: boolean;
  disabled?: boolean;
}) {
  const tone =
    variant === "danger"
      ? "bg-rose-500 text-white"
      : variant === "warn"
        ? "bg-amber-500 text-white"
        : active
          ? "bg-white text-slate-900"
          : "bg-white/20 text-white backdrop-blur";
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      className={`flex h-14 w-14 items-center justify-center rounded-full shadow-lg transition active:scale-95 disabled:opacity-50 sm:h-16 sm:w-16 ${tone}`}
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

// 通话主画面：优先播放照片驱动的数字人实时视频；未就绪时显示带呼吸/波纹动画的亲人头像。
// memo 化避免倒计时每秒刷新导致重绘。
const AvatarStage = memo(function AvatarStage({
  avatarUrl,
  callState,
  connected,
  videoRef,
  videoOn,
}: {
  avatarUrl: string;
  callState: CallState;
  connected: boolean;
  videoRef: React.RefObject<HTMLVideoElement | null>;
  videoOn: boolean;
}) {
  const speaking = callState === "speaking";
  const activeBars = callState === "listening" || speaking;
  // 接通但未说话时，头像缓慢呼吸，避免画面完全静止（数字人视频就绪后不需要）。
  const idleBreathing = connected && !speaking && !videoOn;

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
          } ${idleBreathing ? "animate-[avatar-breathe_4.5s_ease-in-out_infinite]" : ""}`}
        >
          {avatarUrl ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={avatarUrl}
              alt="亲人头像"
              className={`h-full w-full object-cover transition-opacity duration-700 ${
                videoOn ? "opacity-0" : "opacity-100"
              }`}
            />
          ) : (
            <div className="flex h-full w-full items-center justify-center">
              <IconAvatar />
            </div>
          )}
          {/* D-ID 实时视频常驻 DOM（静音），就绪后淡入覆盖头像；声音由 Web Audio 输出。 */}
          <video
            ref={videoRef}
            muted
            playsInline
            autoPlay
            className={`absolute inset-0 h-full w-full object-cover transition-opacity duration-700 ${
              videoOn ? "opacity-100" : "opacity-0"
            }`}
          />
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

function IconStop() {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" className="h-6 w-6">
      <rect x="6" y="6" width="12" height="12" rx="2.5" />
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
