"use client";

import { useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import { Lock, ShieldCheck, Scale, AlertTriangle, AlertCircle } from "lucide-react";
// Capital B: the file is components/ui/Button.tsx. The lowercase import
// resolved on a case-insensitive macOS filesystem and failed in Linux CI.
import { Button } from "@/components/ui/Button";
import { HealthDocBrand } from "@/components/common/HealthDocBrand";
import {
  isKeycloakConfigured,
  loginWithKeycloak,
} from "@/lib/auth/keycloak";
import { getDefaultRouteForRole } from "@/lib/auth/routes";
import { safeReturnUrl } from "@/lib/auth/return-url";
import { useAuth } from "@/providers/auth-provider";
import { useLocale } from "@/lib/i18n";
import { usePageTitle } from "@/lib/use-page-title";

export function LoginScreen() {
  const { t } = useLocale();
  usePageTitle(t("auth.ui.clinicalPortalSignIn"));
  const searchParams = useSearchParams();
  const { user, isAuthenticated, isLoading } = useAuth();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const keycloakConfigured = isKeycloakConfigured();
  const sessionExpired = searchParams.get("reason") === "session-expired";

  useEffect(() => {
    if (!isLoading && isAuthenticated && user?.role) {
      const fallback = getDefaultRouteForRole(user.role);
      const target = safeReturnUrl(searchParams.get("redirect"), window.location.origin, fallback);
      window.location.replace(new URL(target).pathname === "/login" ? fallback : target);
    }
  }, [isAuthenticated, isLoading, user?.role, searchParams]);


  async function handleLogin() {
    setBusy(true);
    setError(null);
    try {
      const target = safeReturnUrl(searchParams.get("redirect"), window.location.origin);
      await loginWithKeycloak(new URL(target).pathname === "/login" ? "/" : target);
    } catch {
      setError("Sign-in is unavailable. Please try again or contact your administrator.");
      setBusy(false);
    }
  }

  return (
    <div className="surface-card rounded-2xl border border-border/80 bg-card p-8 shadow-xl shadow-slate-900/5 transition-all">
      <div className="flex flex-col items-center text-center">
        <HealthDocBrand
          size={64}
          preload
          className="items-center"
          nameClassName="brand-gradient text-3xl font-bold tracking-tight"
          subtitle={t("auth.ui.enterpriseHims")}
        />
        <h1 className="mt-5 text-2xl font-bold tracking-tight text-foreground">{t("auth.ui.clinicalPortalSignIn")}</h1>
        <p className="mt-1.5 text-sm text-muted-foreground">{t("auth.ui.authenticateUsingYourAuthorizedHospitalCredentials")}</p>
      </div>

      <div className="mt-6 space-y-4">
        {sessionExpired && (
          <div
            className="flex items-start gap-3 rounded-xl border border-amber-300/80 bg-amber-50/90 p-3.5 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200"
            role="status"
          >
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
            <p className="leading-snug">
              <strong>{t("auth.ui.sessionExpired")}</strong>{" "}{t("auth.ui.pleaseSignInAgainToContinue")}</p>
          </div>
        )}

        {error && (
          <div
            className="flex items-start gap-3 rounded-xl border border-red-300/80 bg-red-50/90 p-3.5 text-sm text-red-900 dark:border-red-800 dark:bg-red-950/40 dark:text-red-200"
            role="alert"
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-600 dark:text-red-400" />
            <p className="leading-snug">{error}</p>
          </div>
        )}

        {!keycloakConfigured && (
          <div
            className="flex items-start gap-3 rounded-xl border border-red-300/80 bg-red-50/90 p-3.5 text-sm text-red-900 dark:border-red-800 dark:bg-red-950/40 dark:text-red-200"
            role="alert"
          >
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-red-600 dark:text-red-400" />
            <p className="leading-snug">{t("auth.ui.signInIsNotConfiguredFor")}</p>
          </div>
        )}

        <Button type="button" onClick={() => void handleLogin()}
          className="w-full h-12 text-base font-semibold shadow-md"
          disabled={busy || isLoading || !keycloakConfigured}>
          {busy ? "Redirecting…" : isLoading ? t("auth.ui.preparingSignIn") : t("auth.ui.signInWithKeycloak")}
        </Button>

        <div className="mt-6 border-t border-border/60 pt-5">
          <div className="flex flex-col items-center gap-2 text-xs text-muted-foreground">
            <div className="flex flex-wrap items-center justify-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
              <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
                <Lock className="h-3.5 w-3.5 shrink-0 text-primary/70" />
                {t("auth.ui.keycloakSignIn")}
              </span>
              <span className="text-muted-foreground/40">•</span>
              <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
                <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-primary/70" />
                {t("auth.ui.roleBasedAccess")}
              </span>
              <span className="text-muted-foreground/40">•</span>
              <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
                <Scale className="h-3.5 w-3.5 shrink-0 text-primary/70" />
                {t("auth.ui.consentControls")}
              </span>
            </div>
            <p className="mt-1 text-center text-[11px] text-muted-foreground/80">{t("auth.ui.authorizedPersonnelOnlyUseTheWorkspace")}</p>
          </div>
        </div>
      </div>
    </div>
  );
}
