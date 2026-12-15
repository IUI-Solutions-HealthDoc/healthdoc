"use client";

import { ConsentDashboard } from "@/features/consent";

export default function Page() {
  return (
    // A div, not <main>: the app shell already renders the page's <main>
    // landmark, and a nested one confuses screen-reader navigation.
    <div style={{ padding: "2rem", maxWidth: 1280, margin: "0 auto" }}>
      <ConsentDashboard />
    </div>
  );
}
