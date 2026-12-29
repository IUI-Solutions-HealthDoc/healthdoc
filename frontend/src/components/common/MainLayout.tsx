"use client";

import { useEffect, useRef, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { canRolesAccessPath, getDefaultRouteForRole, isPublicPath } from "@/lib/auth/routes";
import { workspaceRoles } from "@/lib/auth";
import { useAuth } from "@/providers/auth-provider";
import Sidebar from "./Sidebar";
import Navbar from "./Navbar";
import { HealthDocBrand } from "./HealthDocBrand";
import { useLocale } from "@/lib/i18n";

export default function MainLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const { t } = useLocale();
  const [open, setOpen] = useState(false);
  const pathname = usePathname();
  const router = useRouter();
  const { user, isAuthenticated, isLoading, logout } = useAuth();
  const isPublic = isPublicPath(pathname);
  const allowed = pathname === "/" || canRolesAccessPath(workspaceRoles(user), pathname);

  useEffect(() => {
    const desktop = window.matchMedia("(min-width: 1024px)");
    const sync = () => setOpen(desktop.matches);
    sync();
    desktop.addEventListener("change", sync);
    return () => desktop.removeEventListener("change", sync);
  }, []);

  // A page opened from a link starts at its top; Back returns to where the
  // reader was, which the browser restores by itself.
  const wentBack = useRef(false);
  useEffect(() => {
    const onPopState = () => {
      wentBack.current = true;
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);
  useEffect(() => {
    if (!wentBack.current && !window.location.hash) window.scrollTo(0, 0);
    wentBack.current = false;
  }, [pathname]);

  useEffect(() => {
    if (isLoading) return;
    if (isPublic) {
      // Only /login bounces an authenticated user onward. The wall display is
      // a destination in its own right — a nurse who opens it to check the
      // board should see the board, not be redirected to their workspace.
      if (pathname === "/login" && isAuthenticated && user?.role) {
        router.replace(getDefaultRouteForRole(user.role));
      }
      return;
    }
    if (!isAuthenticated) {
      router.replace(`/login?redirect=${encodeURIComponent(pathname)}`);
      return;
    }
    if (user?.role && !allowed) {
      router.replace(getDefaultRouteForRole(user.role));
    }
  }, [allowed, isAuthenticated, isLoading, isPublic, pathname, router, user?.role]);

  if (isPublic) return <>{children}</>;

  if (isLoading || !isAuthenticated || (user?.role && !allowed)) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-4 text-sm text-muted-foreground">
        <HealthDocBrand size={64} showName={false} preload />
        <span>{t("common.ui.loadingYourWorkspace")}</span>
      </div>
    );
  }

  if (!user?.role) {
    return (
      <div className="flex min-h-screen items-center justify-center px-4">
        <div className="surface-card max-w-lg p-8 text-center">
          <HealthDocBrand size={64} className="mb-5 justify-center" subtitle={t("common.ui.hims")} />
          <h1 className="text-xl font-semibold">{t("common.ui.noHealthdocRoleAssigned")}</h1>
          <p className="mt-3 text-sm text-muted-foreground">{t("common.ui.yourSignInIsValidBut")}</p>
          <button className="mt-6 underline" type="button" onClick={() => void logout()}>{t("nav.logout")}</button>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-background text-foreground">
      <a className="skip-link" href="#main-content">{t("common.ui.skipToMainContent")}</a>
      <Navbar open={open} setOpen={setOpen} />

      <Sidebar open={open} setOpen={setOpen} />

      <main
        id="main-content"
        tabIndex={-1}
        className={`min-h-[calc(100vh-64px)] px-6 pt-[84px] pb-6 transition-[margin] duration-300 ${open ? "lg:ml-[260px]" : "lg:ml-0"}`}
      >
        {children}
      </main>
    </div>
  );
}
