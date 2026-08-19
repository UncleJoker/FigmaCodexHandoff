import type { Metadata } from "next";
import { HandoffDashboard } from "./HandoffDashboard";

export const metadata: Metadata = {
  title: "Figma Codex Handoff",
  description: "面向开发团队的 Figma 设计交付与 Codex 上下文中心。",
};

export default function Home() {
  return <HandoffDashboard />;
}
