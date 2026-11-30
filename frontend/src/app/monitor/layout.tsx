"use client";

import type { ReactNode } from "react";

import { ControlRoomLayout } from "@/features/monitor/ControlRoomShell";

// One provider for every control-room tab, so switching tabs keeps the district
// filter and the loaded figures.
export default function MonitorLayout({ children }: { children: ReactNode }) {
  return <ControlRoomLayout>{children}</ControlRoomLayout>;
}
