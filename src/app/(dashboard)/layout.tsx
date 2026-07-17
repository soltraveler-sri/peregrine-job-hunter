import { redirect } from "next/navigation";
import { isAuthed } from "@/lib/dashboard-auth";
import { SteeringPanel } from "@/components/steer";
import { DashboardSteeringProvider } from "@/steerable/client";

/**
 * Defense-in-depth behind src/proxy.ts: the proxy only checks cookie
 * presence (edge-fast, preserves ?next= deep links); this layout verifies
 * the actual session token before any dashboard data renders.
 */
export const dynamic = "force-dynamic";

export default async function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  if (!(await isAuthed())) redirect("/login");
  // SteeringPanel MUST live in this persistent layout, not in DashboardShell:
  // pages render their own shell, so a shell-mounted panel unmounts on every
  // client navigation — destroying conversation, activity trail, and pending
  // cross-surface continuations by construction (2026-07-11 browser E2E).
  return (
    <DashboardSteeringProvider>
      {children}
      <SteeringPanel />
    </DashboardSteeringProvider>
  );
}
