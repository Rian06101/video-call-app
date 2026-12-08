"use client";

import { useEffect, useRef, useState, type RefObject } from "react";
import type {
  IAgoraRTC,
  IAgoraRTCClient,
  ICameraVideoTrack,
  IMicrophoneAudioTrack,
  IRemoteVideoTrack,
} from "agora-rtc-sdk-ng";
import { displayedSeconds, formatDuration, isRoomClosed } from "@/lib/format";
import { parseRoom } from "@/lib/parse-room";
import { getSupabaseBrowser, hasPublicSupabaseEnv } from "@/lib/supabase/browser";
import { INVALID_LINK_MESSAGE, STATUS_LABEL, type Room } from "@/lib/types";

type Phase = "loading" | "live" | "blocked";

type RemoteUser = {
  uid: string;
  hasVideo: boolean;
};

type CallSession = {
  client: IAgoraRTCClient;
  audio: IMicrophoneAudioTrack | null;
  video: ICameraVideoTrack | null;
};

const BLOCKED = INVALID_LINK_MESSAGE;

// 优先沿用当前选择；否则按正在使用的设备标签匹配；最后回落到第一个设备（手机端默认即可）。
function pickDeviceId(list: MediaDeviceInfo[], current: string, activeLabel: string | undefined) {
  if (current && list.some((device) => device.deviceId === current)) return current;
  const matched = activeLabel
    ? list.find((device) => device.label && device.label === activeLabel)
    : undefined;
  if (matched) return matched.deviceId;
  return list[0]?.deviceId ?? "";
}

// 给容器内 Agora 生成的 <video> 补齐移动端内联播放属性，避免 iOS/Safari 全屏或黑屏。
function applyInlineVideoAttrs(container: HTMLElement | null, mute: boolean) {
  if (!container) return;
  container.querySelectorAll("video").forEach((element) => {
    element.setAttribute("playsinline", "true");
    element.setAttribute("webkit-playsinline", "true");
    element.setAttribute("autoplay", "true");
    element.playsInline = true;
    if (mute) {
      element.setAttribute("muted", "true");
      element.muted = true;
    }
  });
}

// 分批重试，等 React 渲染出远端容器后再 play()，避免拿不到 DOM 导致远端一直黑屏。
function playRemoteVideo(uid: string, track: IRemoteVideoTrack, attempt = 0) {
  const container = document.getElementById(`remote-${uid}`);
  if (!container) {
    if (attempt < 20) {
      window.setTimeout(() => playRemoteVideo(uid, track, attempt + 1), 50);
    }
    return;
  }
  track.play(container);
  applyInlineVideoAttrs(container, false);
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
  const [now, setNow] = useState(() => Date.now());
  const [remotes, setRemotes] = useState<RemoteUser[]>([]);
  const [micOn, setMicOn] = useState(true);
  const [camOn, setCamOn] = useState(true);
  const [joined, setJoined] = useState(false);
  const [mediaError, setMediaError] = useState("");
  const [cameras, setCameras] = useState<MediaDeviceInfo[]>([]);
  const [microphones, setMicrophones] = useState<MediaDeviceInfo[]>([]);
  const [camId, setCamId] = useState("");
  const [micId, setMicId] = useState("");
  const [switching, setSwitching] = useState<"cam" | "mic" | "">("");
  const [autoplayBlocked, setAutoplayBlocked] = useState(false);

  const roomRef = useRef<Room | null>(null);
  const sessionRef = useRef<CallSession | null>(null);
  const closedRef = useRef(false);
  const localVideoRef = useRef<HTMLDivElement>(null);
  const agoraRef = useRef<IAgoraRTC | null>(null);
  const deviceCleanupRef = useRef<(() => void) | null>(null);
  const republishingRef = useRef(false);
  const trackEndedRef = useRef<(() => void) | null>(null);
  const remoteVideoTracksRef = useRef<Map<string, IRemoteVideoTrack>>(new Map());

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    roomRef.current = room;
  }, [room]);

  function applyRoom(next: Room) {
    const current = roomRef.current;
    if (
      !current ||
      current.remaining_seconds !== next.remaining_seconds ||
      current.status !== next.status
    ) {
      setSyncedAt(Date.now());
    }
    roomRef.current = next;
    setRoom(next);
  }

  async function shutdown(reason: string) {
    if (closedRef.current) {
      setMessage(reason);
      setPhase("blocked");
      return;
    }
    closedRef.current = true;
    if (roomRef.current?.status === "active") {
      await getSupabaseBrowser()
        .rpc("tick_room", { p_room_code: roomCode })
        .then(() => undefined, () => undefined);
    }
    const session = sessionRef.current;
    sessionRef.current = null;
    try {
      session?.audio?.close();
      session?.video?.stop();
      session?.video?.close();
      session?.client.removeAllListeners();
      await session?.client.leave();
    } catch {
      // 断开时 SDK 可能已经离开频道。
    }
    setJoined(false);
    setMessage(reason);
    setPhase("blocked");
  }

  useEffect(() => {
    if (!codeValid || !supabaseReady) return;

    const supabase = getSupabaseBrowser();
    let cancelled = false;

    async function load() {
      const { data, error } = await supabase.from("rooms").select("*").eq("room_code", roomCode).maybeSingle();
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
    // 只在进入页面时建立监听。shutdown / applyRoom 读取的是 ref。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [codeValid, roomCode, supabaseReady]);

  useEffect(() => {
    if (phase !== "live" || closedRef.current) return;

    let cancelled = false;
    const remoteTracks = remoteVideoTracksRef.current;

    async function join() {
      const uid = Math.floor(Math.random() * 1_000_000_000) + 1;
      const tokenResponse = await fetch("/api/agora-token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ roomCode, uid }),
      });
      const tokenBody = (await tokenResponse.json()) as {
        token?: string;
        appId?: string;
        uid?: number;
        error?: string;
      };
      if (!tokenResponse.ok || !tokenBody.token || !tokenBody.appId || !tokenBody.uid) {
        throw new Error(tokenBody.error || "获取通话 Token 失败");
      }
      if (cancelled || closedRef.current) return;

      const AgoraRTC = (await import("agora-rtc-sdk-ng")).default;
      agoraRef.current = AgoraRTC;
      if (cancelled || closedRef.current) return;

      const client = AgoraRTC.createClient({ mode: "rtc", codec: "vp8" });
      let joinedChannel = false;

      // 移动端自动播放被拦截时，提示用户点击恢复画面。
      AgoraRTC.onAutoplayFailed = () => {
        setAutoplayBlocked(true);
      };

      client.on("user-published", async (user, mediaType) => {
        await client.subscribe(user, mediaType);
        const remoteUid = String(user.uid);
        if (mediaType === "video" && user.videoTrack) {
          remoteVideoTracksRef.current.set(remoteUid, user.videoTrack);
          setRemotes((current) => {
            const without = current.filter((item) => item.uid !== remoteUid);
            return [...without, { uid: remoteUid, hasVideo: true }];
          });
          playRemoteVideo(remoteUid, user.videoTrack);
        }
        if (mediaType === "audio") {
          user.audioTrack?.play();
        }
      });
      client.on("user-unpublished", (user, mediaType) => {
        if (mediaType !== "video") return;
        const remoteUid = String(user.uid);
        remoteVideoTracksRef.current.delete(remoteUid);
        setRemotes((current) => current.filter((item) => item.uid !== remoteUid));
      });
      client.on("user-left", (user) => {
        const remoteUid = String(user.uid);
        remoteVideoTracksRef.current.delete(remoteUid);
        setRemotes((current) => current.filter((item) => item.uid !== remoteUid));
      });

      try {
        await client.join(tokenBody.appId, roomCode, tokenBody.token, tokenBody.uid);
        joinedChannel = true;
        if (cancelled || closedRef.current) {
          await client.leave();
          return;
        }

        const audio = await AgoraRTC.createMicrophoneAudioTrack();
        let video: ICameraVideoTrack;
        try {
          // 手机端优先前置摄像头，避免默认后置或浏览器不支持 facingMode 时黑屏。
          video = await AgoraRTC.createCameraVideoTrack({ facingMode: "user" });
        } catch (error) {
          audio.close();
          throw error;
        }
        if (cancelled || closedRef.current) {
          audio.close();
          video.close();
          await client.leave();
          return;
        }

        // 只在入会时发布一次；后续设备切换与中断恢复走 restartLocalVideo，避免重复 publish 黑屏。
        await client.publish([audio, video]);
        sessionRef.current = { client, audio, video };
        attachTrackEnded(video);
        playLocalVideo();
        setJoined(true);

        // 切后台回到前台时，若摄像头轨道被系统回收则重新采集，否则重新挂载预览。
        const onVisibilityChange = () => {
          if (document.visibilityState !== "visible" || closedRef.current) return;
          const active = sessionRef.current;
          if (!active?.video) return;
          const mediaTrack = active.video.getMediaStreamTrack();
          if (!mediaTrack || mediaTrack.readyState === "ended") {
            void restartLocalVideo();
            return;
          }
          playLocalVideo();
        };
        document.addEventListener("visibilitychange", onVisibilityChange);

        // Agora 重新插入 <video> 时自动补齐内联播放属性。
        const container = localVideoRef.current;
        let observer: MutationObserver | null = null;
        if (container) {
          observer = new MutationObserver(() => applyInlineVideoAttrs(container, true));
          observer.observe(container, { childList: true, subtree: true });
        }

        // 设备热插拔（例如接入虚拟摄像头）时刷新可选列表。
        const onDeviceChanged = () => {
          void refreshDevices();
        };
        AgoraRTC.on("camera-changed", onDeviceChanged);
        AgoraRTC.on("microphone-changed", onDeviceChanged);
        deviceCleanupRef.current = () => {
          AgoraRTC.off("camera-changed", onDeviceChanged);
          AgoraRTC.off("microphone-changed", onDeviceChanged);
          document.removeEventListener("visibilitychange", onVisibilityChange);
          observer?.disconnect();
          detachTrackEnded();
        };
        await refreshDevices();

        const current = roomRef.current;
        if (current?.status === "pending") {
          const supabase = getSupabaseBrowser();
          const { data, error } = await supabase.rpc("activate_room", { p_room_code: roomCode });
          if (error) {
            setMediaError(error.message);
          } else {
            const activated = parseRoom(data);
            if (activated) applyRoom(activated);
          }
        }
      } catch (error) {
        if (joinedChannel && !sessionRef.current) {
          await client.leave().catch(() => undefined);
        }
        throw error;
      }
    }

    void join().catch((error: unknown) => {
      if (cancelled) return;
      const text = error instanceof Error ? error.message : "加入通话失败";
      if (text === BLOCKED) {
        void shutdown(BLOCKED);
        return;
      }
      setMediaError(text);
    });

    return () => {
      cancelled = true;
      deviceCleanupRef.current?.();
      deviceCleanupRef.current = null;
      if (agoraRef.current) {
        agoraRef.current.onAutoplayFailed = undefined;
      }
      agoraRef.current = null;
      remoteTracks.clear();
      republishingRef.current = false;
      setAutoplayBlocked(false);
      const session = sessionRef.current;
      sessionRef.current = null;
      if (!session) return;
      session.audio?.close();
      session.video?.stop();
      session.video?.close();
      session.client.removeAllListeners();
      void session.client.leave();
      setJoined(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, roomCode]);

  // 远端列表变化时重新挂载预览，兜底移动端浏览器在重渲染后移除 <video> 的情况。
  useEffect(() => {
    if (phase !== "live") return;
    remoteVideoTracksRef.current.forEach((track, uid) => {
      playRemoteVideo(uid, track);
    });
  }, [remotes, phase]);

  // 自动播放被拦截时，捕获任意屏幕点击后恢复播放。
  useEffect(() => {
    if (!autoplayBlocked) return;
    const handler = () => resumePlayback();
    document.addEventListener("click", handler, { once: true });
    return () => document.removeEventListener("click", handler);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoplayBlocked]);

  useEffect(() => {
    if (phase !== "live" || room?.status !== "active") return;

    const supabase = getSupabaseBrowser();
    const timer = setInterval(() => {
      void supabase.rpc("tick_room", { p_room_code: roomCode }).then(({ data, error }) => {
        if (error) return;
        const next = parseRoom(data);
        if (!next) return;
        applyRoom(next);
        if (isRoomClosed(next.status, next.remaining_seconds)) {
          void shutdown(BLOCKED);
        }
      });
    }, 1000);

    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, room?.status, roomCode]);

  useEffect(() => {
    if (phase !== "live" || !room) return;
    const shown = displayedSeconds(room.remaining_seconds, room.status, syncedAt, now);
    if (room.status === "active" && shown <= 0) {
      void shutdown(BLOCKED);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [now, phase, room, syncedAt]);

  function playLocalVideo() {
    sessionRef.current?.video?.play(localVideoRef.current ?? `local-${roomCode}`, { fit: "cover" });
    applyInlineVideoAttrs(localVideoRef.current, true);
  }

  function attachTrackEnded(track: ICameraVideoTrack) {
    detachTrackEnded();
    const handler = () => {
      void restartLocalVideo();
    };
    trackEndedRef.current = handler;
    track.on("track-ended", handler);
  }

  function detachTrackEnded() {
    const track = sessionRef.current?.video;
    const handler = trackEndedRef.current;
    if (track && handler) {
      track.off("track-ended", handler);
    }
    trackEndedRef.current = null;
  }

  // 摄像头被系统回收（来电、长时间切后台、虚拟摄像头抖动）后，重新采集并只发布一次。
  async function restartLocalVideo() {
    const session = sessionRef.current;
    const agora = agoraRef.current;
    if (!session || !agora || republishingRef.current || closedRef.current) return;
    republishingRef.current = true;
    setMediaError("");
    try {
      const previous = session.video;
      detachTrackEnded();
      const next = await agora.createCameraVideoTrack({ facingMode: "user" });
      await session.client.unpublish(previous ? [previous] : []);
      previous?.stop();
      previous?.close();
      session.video = next;
      attachTrackEnded(next);
      playLocalVideo();
      await session.client.publish(next);
      void refreshDevices();
    } catch (error) {
      setMediaError(error instanceof Error ? error.message : "摄像头中断，重新采集失败");
    } finally {
      republishingRef.current = false;
    }
  }

  // 用户手势后恢复本地与远端画面（自动播放被拦截时使用）。
  function resumePlayback() {
    setAutoplayBlocked(false);
    playLocalVideo();
    remoteVideoTracksRef.current.forEach((track, uid) => {
      playRemoteVideo(uid, track);
    });
  }

  async function refreshDevices() {
    const agora = agoraRef.current;
    if (!agora) return;
    try {
      const [cams, mics] = await Promise.all([agora.getCameras(), agora.getMicrophones()]);
      setCameras(cams);
      setMicrophones(mics);
      setCamId((current) => pickDeviceId(cams, current, sessionRef.current?.video?.getTrackLabel()));
      setMicId((current) => pickDeviceId(mics, current, sessionRef.current?.audio?.getTrackLabel()));
    } catch {
      // 设备枚举失败（例如权限被回收）时保留原有列表。
    }
  }

  async function switchCamera(deviceId: string) {
    const video = sessionRef.current?.video;
    if (!video || !deviceId) return;
    const previous = camId;
    setCamId(deviceId);
    setSwitching("cam");
    setMediaError("");
    try {
      await video.setDevice(deviceId);
    } catch (error) {
      setCamId(previous);
      setMediaError(error instanceof Error ? error.message : "切换摄像头失败");
    } finally {
      setSwitching("");
    }
  }

  async function switchMicrophone(deviceId: string) {
    const audio = sessionRef.current?.audio;
    if (!audio || !deviceId) return;
    const previous = micId;
    setMicId(deviceId);
    setSwitching("mic");
    setMediaError("");
    try {
      await audio.setDevice(deviceId);
    } catch (error) {
      setMicId(previous);
      setMediaError(error instanceof Error ? error.message : "切换麦克风失败");
    } finally {
      setSwitching("");
    }
  }

  async function toggleMic() {
    const audio = sessionRef.current?.audio;
    if (!audio) return;
    await audio.setEnabled(!micOn);
    setMicOn((value) => !value);
  }

  async function toggleCam() {
    const video = sessionRef.current?.video;
    if (!video) return;
    await video.setEnabled(!camOn);
    setCamOn((value) => !value);
  }

  if (phase === "loading") {
    return <main className="flex flex-1 items-center justify-center text-slate-300">正在校验通话链接…</main>;
  }

  if (phase === "blocked") {
    return (
      <main className="flex flex-1 items-center justify-center px-6">
        <div className="max-w-md rounded-3xl border border-white/10 bg-white/5 p-8 text-center">
          <h1 className="text-2xl font-semibold">{message || BLOCKED}</h1>
          <p className="mt-3 text-sm leading-6 text-slate-400">音视频连接已关闭，这个页面不能再加入频道。</p>
        </div>
      </main>
    );
  }

  const status = room?.status ?? "pending";
  const shown = room ? displayedSeconds(room.remaining_seconds, room.status, syncedAt, now) : 0;

  return (
    <main className="mx-auto flex w-full max-w-6xl flex-1 flex-col gap-4 px-4 py-4">
      <header className="rounded-3xl border border-white/10 bg-white/5 px-5 py-4">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <p className="text-sm text-slate-400">剩余通话时间</p>
            <p className="mt-1 font-mono text-5xl font-semibold tracking-tight text-amber-300">
              {formatDuration(shown)}
            </p>
          </div>
          <div className="text-right">
            <p className="text-lg font-medium">{room?.client_name}</p>
            <p className="mt-1 text-sm text-slate-400">
              {STATUS_LABEL[status]} · 房间 {roomCode}
            </p>
          </div>
        </div>
        {status === "paused" ? (
          <p className="mt-4 rounded-2xl bg-amber-400/15 px-4 py-3 text-amber-200">
            管理员已暂停通话，计时已停止。
          </p>
        ) : null}
        {mediaError ? <p className="mt-4 rounded-2xl bg-rose-500/15 px-4 py-3 text-rose-200">{mediaError}</p> : null}
        {autoplayBlocked ? (
          <button
            type="button"
            onClick={resumePlayback}
            className="mt-4 w-full rounded-2xl bg-indigo-500 px-4 py-3 text-center font-medium text-white transition hover:bg-indigo-400"
          >
            点击恢复画面
          </button>
        ) : null}
      </header>

      <section className="grid flex-1 gap-4 md:grid-cols-2">
        <VideoPane title="我" ready={joined} containerRef={localVideoRef} />
        <div className="flex min-h-72 flex-col gap-4">
          {remotes.length === 0 ? (
            <VideoPane title="对方" ready={false} placeholder="等待对方加入…" />
          ) : (
            remotes.map((remote) => (
              <div key={remote.uid} className="relative min-h-[260px] flex-1 overflow-hidden rounded-3xl bg-black">
                <div id={`remote-${remote.uid}`} className="h-full min-h-[260px] w-full" />
                <span className="absolute left-4 top-4 rounded-full bg-black/60 px-3 py-1 text-sm">对方 {remote.uid}</span>
              </div>
            ))
          )}
        </div>
      </section>

      <footer className="flex flex-col gap-4 rounded-3xl border border-white/10 bg-white/5 p-4">
        <div className="flex flex-wrap gap-3">
          <button
            type="button"
            onClick={() => void toggleMic()}
            disabled={!joined}
            className="h-11 rounded-full bg-white/10 px-5 disabled:opacity-40"
          >
            {micOn ? "关闭麦克风" : "打开麦克风"}
          </button>
          <button
            type="button"
            onClick={() => void toggleCam()}
            disabled={!joined}
            className="h-11 rounded-full bg-white/10 px-5 disabled:opacity-40"
          >
            {camOn ? "关闭摄像头" : "打开摄像头"}
          </button>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block text-sm text-slate-300" htmlFor="camera-select">
            切换摄像头
            <select
              id="camera-select"
              value={camId}
              onChange={(event) => void switchCamera(event.target.value)}
              disabled={!joined || cameras.length === 0 || switching === "cam"}
              className="mt-2 h-11 w-full rounded-xl border border-white/10 bg-slate-900 px-3 outline-none focus:border-indigo-400 disabled:opacity-50"
            >
              {cameras.length === 0 ? (
                <option value="">未检测到摄像头</option>
              ) : (
                cameras.map((device, index) => (
                  <option key={device.deviceId || `camera-${index}`} value={device.deviceId}>
                    {device.label || `摄像头 ${index + 1}`}
                  </option>
                ))
              )}
            </select>
          </label>
          <label className="block text-sm text-slate-300" htmlFor="microphone-select">
            切换麦克风
            <select
              id="microphone-select"
              value={micId}
              onChange={(event) => void switchMicrophone(event.target.value)}
              disabled={!joined || microphones.length === 0 || switching === "mic"}
              className="mt-2 h-11 w-full rounded-xl border border-white/10 bg-slate-900 px-3 outline-none focus:border-indigo-400 disabled:opacity-50"
            >
              {microphones.length === 0 ? (
                <option value="">未检测到麦克风</option>
              ) : (
                microphones.map((device, index) => (
                  <option key={device.deviceId || `microphone-${index}`} value={device.deviceId}>
                    {device.label || `麦克风 ${index + 1}`}
                  </option>
                ))
              )}
            </select>
          </label>
        </div>
      </footer>
    </main>
  );
}

function VideoPane({
  title,
  ready,
  placeholder,
  containerRef,
}: {
  title: string;
  ready: boolean;
  placeholder?: string;
  containerRef?: RefObject<HTMLDivElement | null>;
}) {
  return (
    <div className="relative min-h-[260px] flex-1 overflow-hidden rounded-3xl bg-black">
      <div ref={containerRef} className="h-full min-h-[260px] w-full" />
      <span className="absolute left-4 top-4 rounded-full bg-black/60 px-3 py-1 text-sm">{title}</span>
      {!ready ? (
        <p className="absolute inset-0 flex items-center justify-center text-slate-400">{placeholder ?? "正在连接摄像头…"}</p>
      ) : null}
    </div>
  );
}
