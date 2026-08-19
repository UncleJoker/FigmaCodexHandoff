import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "Figma Codex Handoff",
  description: "同步 Figma 设计结构、资源与 Codex 实现上下文。",
  openGraph: {
    title: "Figma → Codex",
    description: "Internal Design Handoff",
    images: [{ url: "/figma-codex-handoff-og.png", width: 1200, height: 630, alt: "Figma 到 Codex 内网设计交付" }],
  },
  twitter: {
    card: "summary_large_image",
    title: "Figma → Codex",
    description: "Internal Design Handoff",
    images: ["/figma-codex-handoff-og.png"],
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="zh-CN">
      <body
        className={`${geistSans.variable} ${geistMono.variable} antialiased`}
      >
        {children}
      </body>
    </html>
  );
}
