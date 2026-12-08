import Link from "next/link";

export default function Home() {
  return (
    <main className="flex flex-1 items-center justify-center px-6 py-16">
      <div className="w-full max-w-xl rounded-3xl border border-white/10 bg-white/5 p-8 shadow-2xl">
        <p className="text-sm font-medium tracking-wide text-indigo-300">Agora + Supabase</p>
        <h1 className="mt-3 text-3xl font-semibold tracking-tight">实时音视频通话与控时</h1>
        <p className="mt-4 leading-7 text-slate-300">
          管理员创建房间并生成独立链接。客户打开链接后加入通话，剩余时间按秒扣减，后台可以暂停、加时或立即结束。
        </p>
        <Link
          href="/admin"
          className="mt-8 inline-flex h-11 items-center justify-center rounded-full bg-indigo-500 px-5 font-medium text-white hover:bg-indigo-400"
        >
          进入管理后台
        </Link>
      </div>
    </main>
  );
}
