"use client";

import { useEffect, useState } from "react";
import { Building2, KeyRound, Mail, Phone, Shield, Stethoscope, UserRound } from "lucide-react";

import { PageHeader } from "@/components/common/PageHeader";
import { PageShell } from "@/components/common/PageShell";
import { getMyProfile, type MyProfile } from "@/features/session/api";
import { ApiError } from "@/lib/api";
import { apiErrorCode } from "@/lib/api-error-policy.mjs";
import { changePasswordWithKeycloak, isKeycloakConfigured } from "@/lib/auth/keycloak";
import { roleLabel } from "@/lib/auth/role-labels";
import { translate, useLocale } from "@/lib/i18n";
import { useAuth } from "@/providers/auth-provider";

export default function ProfilePage() {
  const { t, localizeField } = useLocale();
  const [profile, setProfile] = useState<MyProfile | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // A control-room officer works for a district or state and has no hospital
  // staff record. The page called that a sign-in fault and sent the officer
  // to a hospital administrator who doesn't exist for them.
  const [noStaffRecord, setNoStaffRecord] = useState(false);
  const { user } = useAuth();

  useEffect(() => {
    let active = true;
    const load = () => {
      setLoading(true);
      getMyProfile()
        .then((data) => {
          if (active) {
            setProfile(data);
            setError(null);
          }
        })
        .catch((err) => {
          if (active && err instanceof ApiError && apiErrorCode(err.payload) === "actor_not_provisioned") {
            setNoStaffRecord(true);
          } else if (active) {
            setError(err instanceof ApiError ? err.message : translate("profile.errLoad"));
          }
        })
        .finally(() => {
          if (active) setLoading(false);
        });
    };
    load();
    window.addEventListener("healthdoc:me-updated", load);
    return () => {
      active = false;
      window.removeEventListener("healthdoc:me-updated", load);
    };
    // Not on `t`: applying the saved language changes it and read the profile twice.
  }, []);

  return (
    <PageShell>
      <PageHeader
        title={t("profile.title")}
        subtitle={t("profile.subtitle")}
        actions={
          isKeycloakConfigured() ? (
            <button
              type="button"
              onClick={() => void changePasswordWithKeycloak()}
              className="inline-flex h-9 items-center gap-2 rounded-md border border-border bg-card px-3 text-sm font-medium hover:bg-muted"
            >
              <KeyRound size={15} />
              {t("nav.changePassword")}
            </button>
          ) : null
        }
      />

      {error ? (
        <p role="alert" className="rounded-md border border-danger/30 bg-danger/10 p-3 text-sm text-danger">
          {error}
        </p>
      ) : null}

      {noStaffRecord && user ? (
        <section className="surface-card max-w-xl space-y-4 p-6">
          <div className="flex items-start gap-3">
            <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary">
              <UserRound size={22} />
            </div>
            <div className="min-w-0">
              <h2 className="break-words text-lg font-bold text-foreground">{user.name}</h2>
              <p className="text-sm font-medium text-foreground/80">{user.role ? roleLabel(t, user.role) : t("common.unassigned")}</p>
            </div>
          </div>
          <p className="border-t border-border pt-3 text-sm text-muted-foreground">
            {user.role === "monitor" ? t("profile.officerHint") : t("profile.notLinkedHint")}
          </p>
        </section>
      ) : null}

      {loading && !profile ? (
        <p className="text-sm text-muted-foreground">{t("common.loading")}</p>
      ) : profile ? (
        <div className="grid gap-6 lg:grid-cols-2">
          <section className="surface-card space-y-4 p-6">
            <div className="flex items-start gap-3">
              <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary">
                <UserRound size={22} />
              </div>
              <div className="min-w-0">
                <h2 className="text-lg font-bold text-foreground break-words">{profile.full_name}</h2>
                <p className="font-mono text-xs text-muted-foreground">{profile.username}</p>
                {profile.designation ? (
                  <p className="mt-0.5 text-sm font-medium text-foreground/80">{profile.designation}</p>
                ) : null}
              </div>
            </div>

            <dl className="grid grid-cols-1 gap-3 border-t border-border pt-4 text-sm sm:grid-cols-2">
              <div>
                <dt className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                  <Building2 size={13} />
                  {t("profile.facility")}
                </dt>
                <dd className="mt-0.5 font-medium text-foreground">
                  {localizeField(profile.facility.name, profile.facility.name_hi)} ({profile.facility.code})
                </dd>
              </div>
              <div>
                <dt className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                  <Stethoscope size={13} />
                  {t("monitor.department")}
                </dt>
                <dd className="mt-0.5 font-medium text-foreground">
                  {profile.department
                    ? `${localizeField(profile.department.name, profile.department.name_hi)} (${profile.department.code})`
                    : "—"}
                </dd>
              </div>
              <div>
                <dt className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                  <Shield size={13} />
                  {t("profile.roles")}
                </dt>
                <dd className="mt-1 flex flex-wrap gap-1.5">
                  {profile.roles.map((r) => (
                    <span
                      key={r}
                      className="rounded-full bg-muted px-2.5 py-0.5 text-xs font-medium text-foreground"
                    >
                      {roleLabel(t, r)}
                    </span>
                  ))}
                </dd>
              </div>
            </dl>
          </section>

          <section className="surface-card space-y-4 p-6">
            <h2 className="text-base font-semibold text-foreground">{t("profile.credentialsContact")}</h2>
            <dl className="grid grid-cols-1 gap-3 text-sm sm:grid-cols-2">
              <div>
                <dt className="text-xs font-medium text-muted-foreground">{t("admin.ui.employeeId2")}</dt>
                <dd className="mt-0.5 font-mono font-medium text-foreground">{profile.employee_id || "—"}</dd>
              </div>
              <div>
                <dt className="text-xs font-medium text-muted-foreground">{t("admin.ui.registrationNumber")}</dt>
                <dd className="mt-0.5 font-mono font-medium text-foreground">{profile.registration_number || "—"}</dd>
              </div>
              <div className="sm:col-span-2">
                <dt className="text-xs font-medium text-muted-foreground">{t("common.ui.qualification")}</dt>
                <dd className="mt-0.5 font-medium text-foreground">{profile.qualification || "—"}</dd>
              </div>
              <div>
                <dt className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                  <Mail size={13} />
                  {t("admin.ui.email")}
                </dt>
                <dd className="mt-0.5 font-medium text-foreground break-all">{profile.email || "—"}</dd>
              </div>
              <div>
                <dt className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                  <Phone size={13} />
                  {t("field.mobile")}
                </dt>
                <dd className="mt-0.5 font-mono font-medium text-foreground">{profile.mobile || "—"}</dd>
              </div>
            </dl>
            <p className="border-t border-border pt-3 text-xs text-muted-foreground">
              {t("profile.adminEditHint")}
            </p>
          </section>
        </div>
      ) : null}
    </PageShell>
  );
}
