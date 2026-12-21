"use client";

/**
 * Control-room officers: state or district health officials who watch
 * hospitals on /monitor. Each has a Keycloak account with only the monitor
 * role and no hospital, and sees only the areas granted here: a whole state,
 * or named districts in it. Removing an officer's last area closes their
 * board (it is refused, never shown empty).
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { MapPin, Plus, Shield, Trash2 } from "lucide-react";

import { Modal } from "@/components/ui/Modal";
import { ApiError, getUserFacingError } from "@/lib/api";
import { translate, useLocale } from "@/lib/i18n";

import {
  addMonitorScope,
  createMonitor,
  listMonitorOfficers,
  removeMonitorScope,
  setMonitorOfficerEnabled,
  type MonitorOfficer,
  type MonitorScope,
  type PlatformFacility,
} from "./api";

const inputCls =
  "w-full rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20";
const labelCls = "block text-xs font-medium text-foreground";
const primaryBtn =
  "inline-flex items-center justify-center gap-1.5 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-95 disabled:opacity-50";
const secondaryBtn =
  "inline-flex items-center justify-center gap-1.5 rounded-lg border border-border bg-card px-4 py-2 text-sm font-medium text-foreground hover:bg-muted disabled:opacity-50";

const dangerBtn =
  "inline-flex items-center justify-center gap-1.5 rounded-lg bg-danger px-3 py-1.5 text-xs font-medium text-white hover:opacity-95 disabled:opacity-50";
const USERNAME = /^(?=.{3,100}$)[A-Za-z][A-Za-z0-9._-]*[A-Za-z0-9]$/;
const EMAIL = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
const STATE = /^[A-Z]{2,5}$/;

type OfficerFieldErrors = Partial<
  Record<"username" | "full_name" | "email" | "temporary_password" | "state_code", string>
>;

function errorCodeOf(reason: unknown): string | undefined {
  if (!(reason instanceof ApiError)) return undefined;
  const p = reason.payload as { code?: unknown; detail?: { code?: unknown } } | undefined;
  if (typeof p?.code === "string") return p.code;
  if (typeof p?.detail?.code === "string") return p.detail.code;
  return undefined;
}

function extract422Fields(reason: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!(reason instanceof ApiError) || reason.code !== 422) return out;
  const payload = reason.payload as unknown;
  const detail = Array.isArray(payload)
    ? payload
    : (payload as { detail?: unknown } | undefined)?.detail;
  if (!Array.isArray(detail)) return out;
  for (const item of detail as Array<{ loc?: unknown[]; msg?: unknown }>) {
    const field = String((item.loc ?? []).slice(-1)[0] ?? "");
    const msg = String(item.msg ?? "").trim();
    if (field && msg && !out[field]) out[field] = msg;
  }
  return out;
}

function said(reason: unknown, fallback: string): string {
  const fields = extract422Fields(reason);
  const parts = Object.entries(fields).map(([k, v]) => `${k}: ${v}`);
  if (parts.length > 0) return parts.join("; ");
  return getUserFacingError(reason, fallback);
}

function areaLabel(scope: Pick<MonitorScope, "state_code" | "district">): string {
  return scope.district
    ? `${scope.district}, ${scope.state_code}`
    : translate("platform.msg.stateCodeWholeState", undefined, { state_code: scope.state_code });
}

export function ControlRoomOfficers({
  facilities,
  createOpen,
  onOpenCreate,
  onCloseCreate,
}: {
  facilities: PlatformFacility[];
  createOpen: boolean;
  onOpenCreate: () => void;
  onCloseCreate: () => void;
}) {
  const { t } = useLocale();
  const [officers, setOfficers] = useState<MonitorOfficer[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmDisableSub, setConfirmDisableSub] = useState<string | null>(null);

  // Modal create form state
  const [form, setForm] = useState({
    username: "",
    full_name: "",
    email: "",
    temporary_password: "",
    state_code: "",
    district: "",
  });
  const [fieldErrors, setFieldErrors] = useState<OfficerFieldErrors>({});
  const [modalError, setModalError] = useState<string | null>(null);

  // Per-officer "Add area" drafts & errors
  const [extra, setExtra] = useState<Record<string, { state_code: string; district: string }>>({});
  const [extraError, setExtraError] = useState<Record<string, string | undefined>>({});

  const load = useCallback(async () => {
    try {
      setOfficers(await listMonitorOfficers());
      setLoadError(null);
    } catch (reason) {
      setLoadError(getUserFacingError(reason, translate("platform.errOfficersLoad")));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!createOpen) return;
    setModalError(null);
    setFieldErrors({});
  }, [createOpen]);

  // Districts the deployment actually has, per state, so grants match spelling.
  const districts = useMemo(() => {
    const byState = new Map<string, Set<string>>();
    for (const facility of facilities) {
      if (!facility.district) continue;
      const set = byState.get(facility.state_code) ?? new Set<string>();
      set.add(facility.district.trim());
      byState.set(facility.state_code, set);
    }
    return byState;
  }, [facilities]);

  const sortedOfficers = useMemo(() => {
    return [...(officers ?? [])].sort((a, b) => a.username.localeCompare(b.username));
  }, [officers]);

  function districtList(id: string, state: string) {
    return (
      <datalist id={id}>
        {[...(districts.get(state) ?? [])].sort().map((name) => (
          <option key={name} value={name} />
        ))}
      </datalist>
    );
  }

  function validateCreate(): OfficerFieldErrors {
    const errs: OfficerFieldErrors = {};
    if (!USERNAME.test(form.username.trim())) {
      errs.username = t("platform.errFieldOfficerUsername");
    }
    if (!form.full_name.trim()) {
      errs.full_name = t("platform.errFieldFullName");
    }
    if (form.email.trim() && !EMAIL.test(form.email.trim())) {
      errs.email = t("platform.errFieldEmail");
    }
    if (form.temporary_password.length < 8) {
      errs.temporary_password = t("platform.errFieldPassword");
    }
    if (!STATE.test(form.state_code.trim())) {
      errs.state_code = t("platform.errFieldState");
    }
    return errs;
  }

  async function handleCreateOfficer(event: React.FormEvent) {
    event.preventDefault();
    const errs = validateCreate();
    if (Object.keys(errs).length > 0) {
      setFieldErrors(errs);
      setModalError(null);
      return;
    }

    setBusy(true);
    setModalError(null);
    setFieldErrors({});
    setError(null);
    setNotice(null);
    try {
      const created = await createMonitor({
        username: form.username.trim(),
        full_name: form.full_name.trim(),
        email: form.email.trim() || null,
        temporary_password: form.temporary_password,
        state_code: form.state_code.trim().toUpperCase(),
        district: form.district.trim() || null,
      });
      setForm({
        username: "",
        full_name: "",
        email: "",
        temporary_password: "",
        state_code: "",
        district: "",
      });
      setNotice(
        translate("platform.msg.usernameCanSignInAndSee", undefined, {
          username: created.username,
          created: areaLabel(created),
        }),
      );
      onCloseCreate();
      await load();
    } catch (reason) {
      const code = errorCodeOf(reason);
      const serverFields = extract422Fields(reason);
      if (code === "password_policy_violation") {
        setFieldErrors({
          temporary_password: getUserFacingError(reason, t("platform.errFieldPassword")),
        });
      } else if (code === "username_in_use" || code === "username_taken") {
        setFieldErrors({
          username: getUserFacingError(reason, t("platform.errFieldOfficerUsername")),
        });
      } else if (code === "email_in_use" || code === "invalid_email") {
        setFieldErrors({ email: getUserFacingError(reason, t("platform.errFieldEmail")) });
      } else if (Object.keys(serverFields).length > 0) {
        setFieldErrors({
          username: serverFields.username,
          full_name: serverFields.full_name,
          email: serverFields.email,
          temporary_password: serverFields.temporary_password,
          state_code: serverFields.state_code,
        });
      } else {
        setModalError(said(reason, t("platform.errOfficer")));
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleRemoveScope(scope: MonitorScope, officer: MonitorOfficer) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await removeMonitorScope(scope.id);
      setNotice(
        officer.scopes.length === 1
          ? translate("platform.msg.usernameHasNoAreaLeftTheir", undefined, {
              username: officer.username,
            })
          : translate("platform.msg.scopeRemovedFromUsername", undefined, {
              scope: areaLabel(scope),
              username: officer.username,
            }),
      );
      await load();
    } catch (reason) {
      setError(said(reason, t("platform.errRemoveArea")));
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleEnabled(officer: MonitorOfficer, nextEnabled: boolean) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await setMonitorOfficerEnabled(officer.keycloak_sub, nextEnabled);
      setConfirmDisableSub(null);
      setNotice(
        nextEnabled
          ? translate("platform.officerEnabledNotice", undefined, { username: officer.username })
          : translate("platform.officerDisabledNotice", undefined, { username: officer.username }),
      );
      await load();
    } catch (reason) {
      setError(said(reason, t("platform.errOfficerStatus")));
    } finally {
      setBusy(false);
    }
  }

  async function handleAddScope(sub: string, username: string) {
    const draft = extra[sub] ?? { state_code: "", district: "" };
    const st = draft.state_code.trim().toUpperCase();
    if (!STATE.test(st)) {
      setExtraError((prev) => ({ ...prev, [sub]: t("platform.errFieldState") }));
      return;
    }
    setExtraError((prev) => ({ ...prev, [sub]: undefined }));
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const added = await addMonitorScope(sub, {
        state_code: st,
        district: draft.district.trim() || null,
      });
      setExtra((all) => ({ ...all, [sub]: { state_code: "", district: "" } }));
      setNotice(
        translate("platform.msg.usernameCanNowAlsoSeeAdded", undefined, {
          username,
          added: areaLabel(added),
        }),
      );
      await load();
    } catch (reason) {
      setError(said(reason, t("platform.errAddArea")));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <section className="surface-card overflow-hidden" aria-label={t("platform.officersTitle")}>
        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-border px-5 py-4">
          <div className="max-w-3xl">
            <h2 className="flex items-center gap-2 text-lg font-medium text-foreground">
              <Shield className="h-4 w-4 text-primary" />
              {t("platform.officersTitle")}
            </h2>
            <p className="mt-1 text-sm text-muted-foreground">{t("platform.officersIntro")}</p>
          </div>
          <button type="button" className={secondaryBtn} onClick={onOpenCreate}>
            <Plus className="h-4 w-4" />
            {t("superadmin.addOfficer")}
          </button>
        </div>

        <div className="space-y-4 p-5">
          {error ? (
            <p className="rounded-lg bg-danger-muted p-3 text-sm text-danger" role="alert">
              {error}
            </p>
          ) : null}
          {notice ? (
            <p className="rounded-lg bg-success-muted p-3 text-sm text-success" role="status">
              {notice}
            </p>
          ) : null}
          {loadError ? (
            <p className="rounded-lg bg-danger-muted p-3 text-sm text-danger" role="alert">
              {loadError}
            </p>
          ) : null}
          {officers === null && !loadError ? (
            <p className="text-sm text-muted-foreground">{t("platform.loadingOfficers")}</p>
          ) : null}
          {officers !== null && sortedOfficers.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t("platform.noOfficers")}</p>
          ) : null}

          {sortedOfficers.length > 0 ? (
            <ul className="space-y-4">
              {sortedOfficers.map((officer) => {
                const sub = officer.keycloak_sub;
                const draft = extra[sub] ?? { state_code: "", district: "" };
                const listId = `districts-${sub}`;
                const stErr = extraError[sub];
                const confirmingDisable = confirmDisableSub === sub;
                return (
                  <li key={sub} className="rounded-xl border border-border bg-muted/15 p-4 text-sm space-y-3">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <p className="font-semibold text-foreground">{officer.username}</p>
                          <span
                            className={`rounded-full px-2 py-0.5 text-xs font-medium ${
                              officer.enabled
                                ? "bg-success-muted text-success"
                                : "bg-muted text-muted-foreground"
                            }`}
                          >
                            {officer.enabled ? t("superadmin.active") : t("platform.officerDisabledBadge")}
                          </span>
                          {officer.scopes.length === 0 ? (
                            <span className="rounded-full bg-warning-muted px-2 py-0.5 text-xs font-medium text-warning">
                              {t("platform.officerNoAreasBadge")}
                            </span>
                          ) : null}
                        </div>
                        {officer.full_name || officer.email ? (
                          <p className="text-xs text-muted-foreground">
                            {[officer.full_name, officer.email].filter(Boolean).join(" · ")}
                          </p>
                        ) : null}
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-xs text-muted-foreground">
                          {t("platform.assignedAreas")}: {officer.scopes.length}
                        </span>
                        {confirmingDisable ? (
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              className="rounded-md border border-border bg-card px-2.5 py-1 text-xs font-medium text-foreground hover:bg-muted disabled:opacity-50"
                              disabled={busy}
                              onClick={() => setConfirmDisableSub(null)}
                            >
                              {t("common.cancel")}
                            </button>
                            <button
                              type="button"
                              className={dangerBtn}
                              disabled={busy}
                              onClick={() => void handleToggleEnabled(officer, false)}
                            >
                              {t("platform.confirmDisableOfficer")}
                            </button>
                          </div>
                        ) : officer.enabled ? (
                          <button
                            type="button"
                            className="rounded-md border border-border bg-card px-2.5 py-1 text-xs font-medium text-danger hover:bg-danger-muted/40 disabled:opacity-50"
                            disabled={busy}
                            onClick={() => setConfirmDisableSub(sub)}
                          >
                            {t("platform.disableOfficer")}
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="rounded-md border border-border bg-card px-2.5 py-1 text-xs font-medium text-primary hover:bg-muted disabled:opacity-50"
                            disabled={busy}
                            onClick={() => void handleToggleEnabled(officer, true)}
                          >
                            {t("platform.enableOfficer")}
                          </button>
                        )}
                      </div>
                    </div>

                    {officer.scopes.length === 0 ? (
                      <p className="rounded-md bg-background/70 px-3 py-2 text-xs text-muted-foreground">
                        {t("platform.officerNoAreasHint")}
                      </p>
                    ) : (
                      <ul className="flex flex-wrap gap-2">
                        {officer.scopes.map((scope) => (
                          <li
                            key={scope.id}
                            className="inline-flex items-center gap-2 rounded-full border border-border bg-card px-3 py-1 text-xs font-medium text-foreground"
                          >
                            <MapPin className="h-3.5 w-3.5 text-primary" />
                            <span>{areaLabel(scope)}</span>
                            <button
                              type="button"
                              className="inline-flex items-center gap-1 text-danger hover:underline disabled:opacity-50"
                              disabled={busy}
                              aria-label={translate("platform.msg.removeScopeFromUsername", undefined, {
                                scope: areaLabel(scope),
                                username: officer.username,
                              })}
                              onClick={() => void handleRemoveScope(scope, officer)}
                            >
                              <Trash2 className="h-3 w-3" />
                              {t("platform.remove")}
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}

                    <div className="border-t border-border/70 pt-3">
                      <p className="mb-2 text-xs font-medium text-muted-foreground">
                        {t("platform.addAreaLabel")}
                      </p>
                      <div className="grid gap-3 sm:grid-cols-[120px_1fr_auto] sm:items-start">
                        <div>
                          <label htmlFor={`add-state-${sub}`} className={labelCls}>
                            {t("platform.state")}
                          </label>
                          <input
                            id={`add-state-${sub}`}
                            aria-label={translate("platform.msg.stateToAddForUsername", undefined, {
                              username: officer.username,
                            })}
                            autoComplete="off"
                            placeholder={t("platform.statePlaceholder")}
                            className={`mt-1.5 ${inputCls}`}
                            value={draft.state_code}
                            maxLength={5}
                            aria-invalid={Boolean(stErr) || undefined}
                            onChange={(e) => {
                              const val = e.target.value.toUpperCase().trim();
                              setExtra((all) => {
                                const prev = all[sub] ?? { state_code: "", district: "" };
                                return { ...all, [sub]: { ...prev, state_code: val } };
                              });
                              setExtraError((prev) => ({ ...prev, [sub]: undefined }));
                            }}
                          />
                          {stErr ? (
                            <p role="alert" className="mt-1 text-xs text-danger">{stErr}</p>
                          ) : null}
                        </div>

                        <div>
                          <label htmlFor={`add-district-${sub}`} className={labelCls}>
                            {t("platform.districtOptional")}
                          </label>
                          <input
                            id={`add-district-${sub}`}
                            aria-label={translate("platform.msg.districtToAddForUsername", undefined, {
                              username: officer.username,
                            })}
                            autoComplete="off"
                            placeholder={t("platform.districtBlank")}
                            list={listId}
                            className={`mt-1.5 ${inputCls}`}
                            value={draft.district}
                            maxLength={100}
                            onChange={(e) =>
                              setExtra((all) => {
                                const prev = all[sub] ?? { state_code: "", district: "" };
                                return { ...all, [sub]: { ...prev, district: e.target.value } };
                              })
                            }
                          />
                          {districtList(listId, draft.state_code)}
                        </div>

                        <div className="sm:pt-[22px]">
                          <button
                            type="button"
                            className={secondaryBtn}
                            disabled={busy}
                            onClick={() => void handleAddScope(sub, officer.username)}
                          >
                            {t("platform.addArea")}
                          </button>
                        </div>
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : null}
        </div>
      </section>

      <Modal
        open={createOpen}
        onClose={onCloseCreate}
        title={t("platform.addOfficerModalTitle")}
        size="md"
        disableClose={busy}
        actions={
          <>
            <button type="button" className={secondaryBtn} onClick={onCloseCreate} disabled={busy}>
              {t("common.cancel")}
            </button>
            <button type="submit" form="add-officer-form" className={primaryBtn} disabled={busy}>
              {t("platform.createOfficer")}
            </button>
          </>
        }
      >
        <form
          id="add-officer-form"
          autoComplete="off"
          className="space-y-4"
          onSubmit={(e) => void handleCreateOfficer(e)}
        >
          <p className="text-sm text-muted-foreground">{t("platform.addOfficerModalSubtitle")}</p>

          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="officer-create-username" className={labelCls}>
                {t("platform.officerUsername")} *
              </label>
              <input
                id="officer-create-username"
                name="control_officer_username"
                autoComplete="off"
                className={`mt-1.5 ${inputCls}`}
                placeholder={t("platform.officerUsernamePlaceholder")}
                value={form.username}
                maxLength={100}
                aria-invalid={Boolean(fieldErrors.username) || undefined}
                onChange={(e) => {
                  setForm((f) => ({ ...f, username: e.target.value.trim() }));
                  setFieldErrors((fe) => ({ ...fe, username: undefined }));
                }}
              />
              {fieldErrors.username ? (
                <p role="alert" className="mt-1 text-xs text-danger">{fieldErrors.username}</p>
              ) : null}
            </div>

            <div>
              <label htmlFor="officer-create-fullname" className={labelCls}>
                {t("platform.officerFullName")} *
              </label>
              <input
                id="officer-create-fullname"
                name="control_officer_full_name"
                autoComplete="off"
                className={`mt-1.5 ${inputCls}`}
                placeholder={t("platform.fullName")}
                value={form.full_name}
                maxLength={200}
                aria-invalid={Boolean(fieldErrors.full_name) || undefined}
                onChange={(e) => {
                  setForm((f) => ({ ...f, full_name: e.target.value }));
                  setFieldErrors((fe) => ({ ...fe, full_name: undefined }));
                }}
              />
              {fieldErrors.full_name ? (
                <p role="alert" className="mt-1 text-xs text-danger">{fieldErrors.full_name}</p>
              ) : null}
            </div>

            <div>
              <label htmlFor="officer-create-email" className={labelCls}>
                {t("platform.emailOptional")}
              </label>
              <input
                id="officer-create-email"
                name="control_officer_email"
                type="email"
                autoComplete="off"
                className={`mt-1.5 ${inputCls}`}
                placeholder={t("platform.emailOptional")}
                value={form.email}
                aria-invalid={Boolean(fieldErrors.email) || undefined}
                onChange={(e) => {
                  setForm((f) => ({ ...f, email: e.target.value.trim() }));
                  setFieldErrors((fe) => ({ ...fe, email: undefined }));
                }}
              />
              {fieldErrors.email ? (
                <p role="alert" className="mt-1 text-xs text-danger">{fieldErrors.email}</p>
              ) : null}
            </div>

            <div>
              <label htmlFor="officer-create-password" className={labelCls}>
                {t("platform.tempPassword")} *
              </label>
              <input
                id="officer-create-password"
                name="control_officer_temp_password"
                type="password"
                autoComplete="new-password"
                className={`mt-1.5 ${inputCls}`}
                placeholder={t("platform.tempPassword8")}
                value={form.temporary_password}
                aria-invalid={Boolean(fieldErrors.temporary_password) || undefined}
                onChange={(e) => {
                  setForm((f) => ({ ...f, temporary_password: e.target.value }));
                  setFieldErrors((fe) => ({ ...fe, temporary_password: undefined }));
                }}
              />
              {fieldErrors.temporary_password ? (
                <p role="alert" className="mt-1 text-xs text-danger">
                  {fieldErrors.temporary_password}
                </p>
              ) : (
                <p className="mt-1 text-[11px] text-muted-foreground">
                  {t("platform.passwordPolicyHint")}
                </p>
              )}
            </div>

            <div>
              <label htmlFor="officer-create-state" className={labelCls}>
                {t("platform.stateCode")} *
              </label>
              <input
                id="officer-create-state"
                name="control_officer_state"
                autoComplete="off"
                className={`mt-1.5 ${inputCls}`}
                placeholder={t("platform.statePlaceholder")}
                value={form.state_code}
                maxLength={5}
                aria-invalid={Boolean(fieldErrors.state_code) || undefined}
                onChange={(e) => {
                  setForm((f) => ({ ...f, state_code: e.target.value.toUpperCase().trim() }));
                  setFieldErrors((fe) => ({ ...fe, state_code: undefined }));
                }}
              />
              {fieldErrors.state_code ? (
                <p role="alert" className="mt-1 text-xs text-danger">{fieldErrors.state_code}</p>
              ) : null}
            </div>

            <div>
              <label htmlFor="officer-create-district" className={labelCls}>
                {t("platform.districtOptional")}
              </label>
              <input
                id="officer-create-district"
                name="control_officer_district"
                autoComplete="off"
                placeholder={t("platform.districtBlank")}
                list="new-officer-districts"
                className={`mt-1.5 ${inputCls}`}
                value={form.district}
                maxLength={100}
                onChange={(e) => setForm((f) => ({ ...f, district: e.target.value }))}
              />
              {districtList("new-officer-districts", form.state_code)}
              <p className="mt-1 text-[11px] text-muted-foreground">{t("platform.districtHelper")}</p>
            </div>
          </div>

          {modalError ? (
            <p role="alert" className="rounded-lg bg-danger-muted p-3 text-sm text-danger">
              {modalError}
            </p>
          ) : null}
        </form>
      </Modal>
    </>
  );
}
