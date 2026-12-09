"use client";

import { useEffect, useState, useSyncExternalStore, type FormEvent } from "react";
import { displayedSeconds, formatDuration } from "@/lib/format";
import { parseRoom } from "@/lib/parse-room";
import { getSupabaseBrowser, hasPublicSupabaseEnv } from "@/lib/supabase/browser";
import { STATUS_LABEL, type Room, type RoomStatus } from "@/lib/types";

type ActionName = "toggle" | "add_minute" | "end";

export default function AdminPage() {
  const [ready, setReady] = useState(false);
  const [authed, setAuthed] = useState(false);
  const [password, setPassword] = useState("");
  const [loginError, setLoginError] = useState("");
  const [submittingLogin, setSubmittingLogin] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void fetch("/api/admin/session")
      .then((response) => {
        if (!cancelled) setAuthed(response.ok);
      })
      .finally(() => {
        if (!cancelled) setReady(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  async function login(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSubmittingLogin(true);
    setLoginError("");
    try {
      const response = await fetch("/api/admin/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password }),
      });
      const body = (await response.json()) as { error?: string };
      if (!response.ok) {
        setLoginError(body.error || "登录失败");
        return;
      }
      setPassword("");
      setAuthed(true);
    } catch {
      setLoginError("网络异常，请重试");
    } finally {
      setSubmittingLogin(false);
    }
  }

  async function logout() {
    await fetch("/api/admin/logout", { method: "POST" });
    setAuthed(false);
  }

  if (!ready) {
    return <main className="flex flex-1 items-center justify-center text-slate-300">正在检查登录状态…</main>;
  }

  if (!authed) {
    return (
      <main className="flex flex-1 items-center justify-center px-6">
        <form onSubmit={login} className="w-full max-w-md rounded-3xl border border-white/10 bg-white/5 p-8">
          <h1 className="text-2xl font-semibold">管理员登录</h1>
          <p className="mt-2 text-sm text-slate-400">密码来自环境变量 ADMIN_PASSWORD。</p>
          <label className="mt-6 block text-sm text-slate-300" htmlFor="admin-password">
            密码
          </label>
          <input
            id="admin-password"
            type="password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            className="mt-2 h-11 w-full rounded-xl border border-white/10 bg-slate-900 px-3 outline-none focus:border-indigo-400"
            autoComplete="current-password"
            required
          />
          {loginError ? <p className="mt-3 text-sm text-rose-300">{loginError}</p> : null}
          <button
            type="submit"
            disabled={submittingLogin}
            className="mt-6 h-11 w-full rounded-full bg-indigo-500 font-medium text-white hover:bg-indigo-400 disabled:opacity-60"
          >
            {submittingLogin ? "登录中…" : "进入后台"}
          </button>
        </form>
      </main>
    );
  }

  return <Dashboard onLogout={() => void logout()} />;
}

function Dashboard({ onLogout }: { onLogout: () => void }) {
  const [rooms, setRooms] = useState<Room[]>([]);
  const [loadError, setLoadError] = useState("");
  const [clientName, setClientName] = useState("");
  const [minutes, setMinutes] = useState("30");
  const [voiceId, setVoiceId] = useState("");
  const [systemPrompt, setSystemPrompt] = useState("");
  const [avatarUrl, setAvatarUrl] = useState("");
  const [memories, setMemories] = useState("");
  const [creating, setCreating] = useState(false);
  const [formError, setFormError] = useState("");
  const [createdUrl, setCreatedUrl] = useState("");
  const [copied, setCopied] = useState(false);
  const [pendingAction, setPendingAction] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const origin = useSyncExternalStore(
    () => () => undefined,
    () => window.location.origin,
    () => "",
  );
  const envError = hasPublicSupabaseEnv() ? "" : "缺少 NEXT_PUBLIC_SUPABASE_URL 或 NEXT_PUBLIC_SUPABASE_ANON_KEY";

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, []);

  // 预填音色 ID 与人设提示词的默认值（音色来自服务端环境变量）。
  useEffect(() => {
    let cancelled = false;
    void fetch("/api/admin/config")
      .then((response) => (response.ok ? response.json() : null))
      .then((data: { defaultVoiceId?: string; defaultSystemPrompt?: string } | null) => {
        if (cancelled || !data) return;
        if (data.defaultVoiceId) setVoiceId((current) => current || data.defaultVoiceId || "");
        if (data.defaultSystemPrompt) setSystemPrompt((current) => current || data.defaultSystemPrompt || "");
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (envError) return;

    const supabase = getSupabaseBrowser();
    let cancelled = false;

    async function load() {
      const { data, error } = await supabase.from("rooms").select("*").order("created_at", { ascending: false });
      if (cancelled) return;
      if (error) {
        setLoadError(error.message);
        return;
      }
      setRooms((data ?? []).map(parseRoom).filter((room): room is Room => room !== null));
    }

    void load();

    const channel = supabase
      .channel("admin-rooms")
      .on("postgres_changes", { event: "*", schema: "public", table: "rooms" }, (payload) => {
        if (payload.eventType === "DELETE") {
          const removed = parseRoom(payload.old);
          if (!removed) return;
          setRooms((current) => current.filter((room) => room.id !== removed.id));
          return;
        }
        const next = parseRoom(payload.new);
        if (!next) return;
        setRooms((current) => {
          const exists = current.some((room) => room.id === next.id);
          const merged = exists ? current.map((room) => (room.id === next.id ? next : room)) : [next, ...current];
          return merged.sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
        });
      })
      .subscribe();

    return () => {
      cancelled = true;
      void supabase.removeChannel(channel);
    };
  }, [envError]);

  async function createRoom(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setCreating(true);
    setFormError("");
    setCopied(false);
    try {
      const response = await fetch("/api/admin/rooms", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clientName, minutes: Number(minutes), voiceId, systemPrompt, avatarUrl, memories }),
      });
      const body = (await response.json()) as { room?: Room; error?: string };
      if (!response.ok || !body.room) {
        setFormError(body.error || "创建失败");
        return;
      }
      const room = parseRoom(body.room) ?? body.room;
      setRooms((current) => [room, ...current.filter((item) => item.id !== room.id)]);
      setCreatedUrl(`${window.location.origin}/room/${room.room_code}`);
      setClientName("");
      setAvatarUrl("");
      setMemories("");
    } catch {
      setFormError("网络异常，请重试");
    } finally {
      setCreating(false);
    }
  }

  async function copyLink() {
    await navigator.clipboard.writeText(createdUrl);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2000);
  }

  async function runAction(room: Room, action: ActionName) {
    const key = `${room.id}:${action}`;
    setPendingAction(key);
    setLoadError("");
    try {
      const response = await fetch("/api/admin/rooms/action", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ roomCode: room.room_code, action }),
      });
      const body = (await response.json()) as { room?: Room; error?: string };
      if (!response.ok || !body.room) {
        setLoadError(body.error || "操作失败");
        return;
      }
      const next = parseRoom(body.room) ?? body.room;
      setRooms((current) => current.map((item) => (item.id === next.id ? next : item)));
    } catch {
      setLoadError("网络异常，请重试");
    } finally {
      setPendingAction("");
    }
  }

  return (
    <main className="mx-auto flex w-full max-w-6xl flex-1 flex-col gap-6 px-4 py-6">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">通话管理后台</h1>
          <p className="mt-1 text-sm text-slate-400">创建独立房间链接，并实时暂停、加时或结束通话。</p>
        </div>
        <button type="button" onClick={onLogout} className="h-10 rounded-full border border-white/15 px-4 text-sm">
          退出登录
        </button>
      </header>

      <form onSubmit={createRoom} className="rounded-3xl border border-white/10 bg-white/5 p-5">
        <h2 className="text-lg font-medium">创建房间</h2>
        <div className="mt-4 grid gap-4 md:grid-cols-[1fr_160px_auto]">
          <label className="block text-sm text-slate-300">
            客户备注
            <input
              value={clientName}
              onChange={(event) => setClientName(event.target.value)}
              className="mt-2 h-11 w-full rounded-xl border border-white/10 bg-slate-900 px-3 outline-none focus:border-indigo-400"
              placeholder="例如：张先生 方案沟通"
              required
            />
          </label>
          <label className="block text-sm text-slate-300">
            可用分钟数
            <input
              type="number"
              min={1}
              max={10080}
              step={1}
              value={minutes}
              onChange={(event) => setMinutes(event.target.value)}
              className="mt-2 h-11 w-full rounded-xl border border-white/10 bg-slate-900 px-3 outline-none focus:border-indigo-400"
              required
            />
          </label>
          <button
            type="submit"
            disabled={creating}
            className="h-11 self-end rounded-full bg-indigo-500 px-5 font-medium text-white hover:bg-indigo-400 disabled:opacity-60"
          >
            {creating ? "生成中…" : "生成链接"}
          </button>
        </div>
        <div className="mt-4 grid gap-4 md:grid-cols-2">
          <label className="block text-sm text-slate-300">
            专属音色 ID（可选）
            <input
              value={voiceId}
              onChange={(event) => setVoiceId(event.target.value)}
              className="mt-2 h-11 w-full rounded-xl border border-white/10 bg-slate-900 px-3 outline-none focus:border-indigo-400"
              placeholder="留空则用 DEFAULT_VOICE_ID"
            />
          </label>
          <label className="block text-sm text-slate-300">
            亲人头像 URL（可选）
            <input
              value={avatarUrl}
              onChange={(event) => setAvatarUrl(event.target.value)}
              className="mt-2 h-11 w-full rounded-xl border border-white/10 bg-slate-900 px-3 outline-none focus:border-indigo-400"
              placeholder="https://…（留空则显示默认头像）"
            />
          </label>
        </div>
        <label className="mt-4 block text-sm text-slate-300">
          亲人身份与人设提示词（可选）
          <textarea
            value={systemPrompt}
            onChange={(event) => setSystemPrompt(event.target.value)}
            rows={3}
            className="mt-2 w-full rounded-xl border border-white/10 bg-slate-900 px-3 py-2 leading-6 outline-none focus:border-indigo-400"
            placeholder="留空则用默认人设提示词"
          />
        </label>
        <label className="mt-4 block text-sm text-slate-300">
          客户专属记忆与特殊经历（可选）
          <textarea
            value={memories}
            onChange={(event) => setMemories(event.target.value)}
            rows={4}
            className="mt-2 w-full rounded-xl border border-white/10 bg-slate-900 px-3 py-2 leading-6 outline-none focus:border-indigo-400"
            placeholder="例如：乳名叫“妞妞”；最爱吃奶奶做的红烧肉；女儿小名朵朵；忌讳提老伴已过世；最近感冒刚好；口头禅是“这日子可真美”……"
          />
          <span className="mt-1 block text-xs text-slate-500">
            通话时亲人会像老家人一样自然提起这些往事与细节，增强真实亲切感。
          </span>
        </label>
        {formError ? <p className="mt-3 text-sm text-rose-300">{formError}</p> : null}
        {createdUrl ? (
          <div className="mt-4 flex flex-col gap-3 rounded-2xl bg-slate-900 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
            <a href={createdUrl} className="break-all text-indigo-300">
              {createdUrl}
            </a>
            <button type="button" onClick={() => void copyLink()} className="h-10 shrink-0 rounded-full bg-white/10 px-4">
              {copied ? "已复制" : "复制链接"}
            </button>
          </div>
        ) : null}
      </form>

      <section className="rounded-3xl border border-white/10 bg-white/5 p-5">
        <h2 className="text-lg font-medium">房间监控</h2>
        {envError || loadError ? <p className="mt-3 text-sm text-rose-300">{envError || loadError}</p> : null}
        {rooms.length === 0 ? <p className="mt-4 text-sm text-slate-400">还没有房间。</p> : null}
        <div className="mt-4 overflow-x-auto">
          <table className="w-full min-w-[760px] text-left text-sm">
            <thead className="text-slate-400">
              <tr>
                <th className="pb-3 font-medium">客户</th>
                <th className="pb-3 font-medium">状态</th>
                <th className="pb-3 font-medium">剩余时间</th>
                <th className="pb-3 font-medium">链接</th>
                <th className="pb-3 font-medium">操作</th>
              </tr>
            </thead>
            <tbody>
              {rooms.map((room) => (
                <RoomRow
                  key={room.id}
                  room={room}
                  now={now}
                  origin={origin}
                  pendingAction={pendingAction}
                  onAction={runAction}
                />
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </main>
  );
}

function RoomRow({
  room,
  now,
  origin,
  pendingAction,
  onAction,
}: {
  room: Room;
  now: number;
  origin: string;
  pendingAction: string;
  onAction: (room: Room, action: ActionName) => void;
}) {
  const nextStamp = `${room.status}:${room.remaining_seconds}`;
  const [stamp, setStamp] = useState(nextStamp);
  const [syncedAt, setSyncedAt] = useState(now);
  if (stamp !== nextStamp) {
    setStamp(nextStamp);
    setSyncedAt(now);
  }

  const shown = displayedSeconds(room.remaining_seconds, room.status, syncedAt, now);
  const ended = room.status === "ended";
  const link = `${origin}/room/${room.room_code}`;

  return (
    <tr className="border-t border-white/10 align-top">
      <td className="py-4 pr-4">
        <p className="font-medium">{room.client_name}</p>
        <p className="mt-1 text-slate-500">{room.room_code}</p>
      </td>
      <td className="py-4 pr-4">
        <StatusPill status={room.status} />
      </td>
      <td className="py-4 pr-4 font-mono text-lg text-amber-300">{formatDuration(shown)}</td>
      <td className="py-4 pr-4">
        <a href={link} className="break-all text-indigo-300">
          /room/{room.room_code}
        </a>
      </td>
      <td className="py-4">
        <div className="flex flex-wrap gap-2">
          <ActionButton
            disabled={ended || pendingAction === `${room.id}:toggle`}
            onClick={() => onAction(room, "toggle")}
          >
            {room.status === "paused" ? "恢复" : "暂停"}
          </ActionButton>
          <ActionButton
            disabled={ended || pendingAction === `${room.id}:add_minute`}
            onClick={() => onAction(room, "add_minute")}
          >
            加时 1 分钟
          </ActionButton>
          <ActionButton
            disabled={ended || pendingAction === `${room.id}:end`}
            onClick={() => onAction(room, "end")}
            danger
          >
            立即结束并踢出
          </ActionButton>
        </div>
      </td>
    </tr>
  );
}

function StatusPill({ status }: { status: RoomStatus }) {
  const color =
    status === "active"
      ? "bg-emerald-400/15 text-emerald-200"
      : status === "paused"
        ? "bg-amber-400/15 text-amber-200"
        : status === "ended"
          ? "bg-rose-400/15 text-rose-200"
          : "bg-slate-400/15 text-slate-200";
  return <span className={`rounded-full px-3 py-1 ${color}`}>{STATUS_LABEL[status]}</span>;
}

function ActionButton({
  children,
  onClick,
  disabled,
  danger,
}: {
  children: string;
  onClick: () => void;
  disabled: boolean;
  danger?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={`h-9 rounded-full px-3 disabled:opacity-40 ${danger ? "bg-rose-500/80 text-white" : "bg-white/10"}`}
    >
      {children}
    </button>
  );
}
