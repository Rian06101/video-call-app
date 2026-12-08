import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "实时音视频通话",
  description: "带控时的声网视频通话与管理后台",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="zh-CN" className="h-full antialiased">
      <body className="min-h-full flex flex-col bg-slate-950 text-slate-100">{children}</body>
    </html>
  );
}
