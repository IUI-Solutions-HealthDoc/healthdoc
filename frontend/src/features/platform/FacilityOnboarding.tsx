"use client";

import { useEffect, useState } from "react";
import { Building2, Copy, ExternalLink, Globe, ShieldAlert, UserPlus } from "lucide-react";

import { Drawer } from "@/components/ui/Drawer";
import { ApiError, getUserFacingError } from "@/lib/api";
import { translate, useLocale, type MessageKey } from "@/lib/i18n";

import {
  copyPlatformFacilitySetup,
  createPlatformFacility,
  createPlatformFacilityAdmin,
  listPlatformFacilityAdmins,
  updatePlatformFacility,
  type PlatformFacility,
  type PlatformFacilityAdmin,
  type PlatformLocations,
} from "./api";
import {
  DistrictSelect,
  isValidIndianStateCode,
  selectInputCls,
  StateSelect,
} from "./LocationSelects";

const inputCls =
  "w-full h-9 rounded-md border border-border bg-background px-3 text-sm text-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20";
const labelCls = "block font-sans text-xs font-medium text-foreground";
const primaryBtn =
  "inline-flex items-center justify-center gap-1.5 rounded-md bg-primary px-3.5 py-2 text-sm font-medium text-primary-foreground hover:opacity-95 disabled:opacity-50";
const secondaryBtn =
  "inline-flex items-center justify-center gap-1.5 rounded-md border border-border bg-card px-3.5 py-2 text-sm font-medium text-foreground hover:bg-muted disabled:opacity-50";
const dangerBtn =
  "inline-flex items-center justify-center gap-1.5 rounded-md bg-danger px-3.5 py-2 text-sm font-medium text-white hover:opacity-95 disabled:opacity-50";

const HFR_ID = /^IN\d{10}$/;
const CODE = /^[A-Za-z0-9_]{1,20}$/;
const USERNAME = /^[A-Za-z0-9._-]{3,100}$/;
const EMAIL = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

export const FACILITY_TYPE_OPTIONS: ReadonlyArray<{ value: string; labelKey: MessageKey }> = [
  { value: "hospital", labelKey: "platform.facilityTypeHospital" },
  { value: "clinic", labelKey: "platform.facilityTypeClinic" },
  { value: "phc", labelKey: "platform.facilityTypePhc" },
  { value: "chc", labelKey: "platform.facilityTypeChc" },
  { value: "district_hospital", labelKey: "platform.facilityTypeDistrictHospital" },
  { value: "medical_college", labelKey: "platform.facilityTypeMedicalCollege" },
  { value: "nursing_home", labelKey: "platform.facilityTypeNursingHome" },
  { value: "diagnostic_center", labelKey: "platform.facilityTypeDiagnosticCenter" },
];

export function formatFacilityType(
  value: string | null | undefined,
  t: (key: MessageKey) => string,
): string | null {
  if (!value) return null;
  const match = FACILITY_TYPE_OPTIONS.find((opt) => opt.value === value);
  return match ? t(match.labelKey) : value;
}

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

function FacilityTypeSelect({
  id,
  value,
  onChange,
  disabled,
}: {
  id: string;
  value: string;
  onChange: (next: string) => void;
  disabled?: boolean;
}) {
  const { t } = useLocale();
  const hasCustom = Boolean(value) && !FACILITY_TYPE_OPTIONS.some((o) => o.value === value);
  return (
    <select
      id={id}
      className={selectInputCls}
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
    >
      <option value="">{t("platform.facilityTypeChoose")}</option>
      {FACILITY_TYPE_OPTIONS.map((opt) => (
        <option key={opt.value} value={opt.value}>
          {t(opt.labelKey)}
        </option>
      ))}
      {hasCustom ? <option value={value}>{value}</option> : null}
    </select>
  );
}

// =============================================================================
// 1. Add Facility Modal
// =============================================================================

type CreateFieldErrors = Partial<
  Record<"code" | "name" | "state_code" | "hfr_facility_id", string>
>;

export function AddFacilityModal({
  open,
  locations,
  facilities,
  onClose,
  onCreated,
}: {
  open: boolean;
  locations?: PlatformLocations | null;
  facilities?: PlatformFacility[];
  onClose: () => void;
  onCreated: (created: PlatformFacility, notice: string) => void;
}) {
  const { t } = useLocale();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<CreateFieldErrors>({});
  const [form, setForm] = useState({
    code: "",
    name: "",
    name_hi: "",
    facility_type: "",
    state_code: "",
    district: "",
    block: "",
    ownership: "",
    hfr_facility_id: "",
  });

  useEffect(() => {
    if (!open) return;
    setError(null);
    setFieldErrors({});
  }, [open]);

  function validate(): CreateFieldErrors {
    const errs: CreateFieldErrors = {};
    if (!CODE.test(form.code.trim())) errs.code = t("platform.errFieldCode");
    if (!form.name.trim()) errs.name = t("platform.errFieldName");
    if (!isValidIndianStateCode(form.state_code)) errs.state_code = t("platform.errFieldState");
    if (form.hfr_facility_id.trim() && !HFR_ID.test(form.hfr_facility_id.trim())) {
      errs.hfr_facility_id = t("platform.errFieldHfr");
    }
    return errs;
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    const errs = validate();
    if (Object.keys(errs).length > 0) {
      setFieldErrors(errs);
      setError(null);
      return;
    }
    setBusy(true);
    setError(null);
    setFieldErrors({});
    try {
      const created = await createPlatformFacility({
        code: form.code.trim(),
        name: form.name.trim(),
        name_hi: form.name_hi.trim() || null,
        facility_type: form.facility_type.trim() || null,
        state_code: form.state_code.trim().toUpperCase(),
        district: form.district.trim() || null,
        block: form.block.trim() || null,
        ownership: (form.ownership || null) as "government" | "private" | null,
        hfr_facility_id: form.hfr_facility_id.trim() || null,
      });
      setForm({
        code: "",
        name: "",
        name_hi: "",
        facility_type: "",
        state_code: "",
        district: "",
        block: "",
        ownership: "",
        hfr_facility_id: "",
      });
      onCreated(
        created,
        translate("platform.msg.nameCreatedNowGiveItIts", undefined, { name: created.name }),
      );
    } catch (reason) {
      const code = errorCodeOf(reason);
      if (code === "code_in_use" || code === "invalid_code") {
        setFieldErrors({ code: getUserFacingError(reason, t("platform.errFieldCode")) });
      } else if (code === "invalid_state_code") {
        setFieldErrors({ state_code: getUserFacingError(reason, t("platform.errFieldState")) });
      } else if (code === "hfr_id_in_use" || code === "invalid_hfr_id") {
        setFieldErrors({ hfr_facility_id: getUserFacingError(reason, t("platform.errFieldHfr")) });
      } else {
        setError(said(reason, t("platform.errFacility")));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title={t("platform.addFacilityTitle")}
      subtitle={t("platform.addFacilitySubtitle")}
      disableClose={busy}
      actions={
        <>
          <button type="button" className={secondaryBtn} onClick={onClose} disabled={busy}>
            {t("common.cancel")}
          </button>
          <button type="submit" form="add-facility-form" className={primaryBtn} disabled={busy}>
            {t("platform.createFacility")}
          </button>
        </>
      }
    >
      <form id="add-facility-form" autoComplete="off" className="space-y-4" onSubmit={(e) => void handleSubmit(e)}>
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label htmlFor="create-facility-code" className={labelCls}>
              {t("platform.code")} *
            </label>
            <input
              id="create-facility-code"
              name="facility_code"
              autoComplete="off"
              className={`mt-1.5 ${inputCls}`}
              placeholder={t("platform.codePlaceholder")}
              value={form.code}
              maxLength={20}
              aria-invalid={Boolean(fieldErrors.code) || undefined}
              onChange={(e) => {
                setForm((f) => ({ ...f, code: e.target.value }));
                setFieldErrors((fe) => ({ ...fe, code: undefined }));
              }}
            />
            {fieldErrors.code ? (
              <p role="alert" className="mt-1 text-xs text-danger">{fieldErrors.code}</p>
            ) : null}
          </div>

          <div>
            <label htmlFor="create-facility-state" className={labelCls}>
              {t("platform.stateCode")} *
            </label>
            <div className="mt-1.5">
              <StateSelect
                id="create-facility-state"
                name="facility_state"
                value={form.state_code}
                locations={locations}
                facilities={facilities}
                disabled={busy}
                invalid={Boolean(fieldErrors.state_code)}
                onChange={(nextCode) => {
                  setForm((f) => ({
                    ...f,
                    state_code: nextCode,
                    district: nextCode !== f.state_code ? "" : f.district,
                  }));
                  setFieldErrors((fe) => ({ ...fe, state_code: undefined }));
                }}
              />
            </div>
            {fieldErrors.state_code ? (
              <p role="alert" className="mt-1 text-xs text-danger">{fieldErrors.state_code}</p>
            ) : null}
          </div>

          <div className="sm:col-span-2">
            <label htmlFor="create-facility-name" className={labelCls}>
              {t("platform.facilityName")} *
            </label>
            <input
              id="create-facility-name"
              name="facility_name"
              autoComplete="off"
              className={`mt-1.5 ${inputCls}`}
              placeholder={t("platform.facilityName")}
              value={form.name}
              maxLength={200}
              aria-invalid={Boolean(fieldErrors.name) || undefined}
              onChange={(e) => {
                setForm((f) => ({ ...f, name: e.target.value }));
                setFieldErrors((fe) => ({ ...fe, name: undefined }));
              }}
            />
            {fieldErrors.name ? (
              <p role="alert" className="mt-1 text-xs text-danger">{fieldErrors.name}</p>
            ) : null}
          </div>

          <div className="sm:col-span-2">
            <label htmlFor="create-facility-name-hi" className={labelCls}>
              {t("platform.nameHi")}
            </label>
            <input
              id="create-facility-name-hi"
              name="facility_name_hi"
              autoComplete="off"
              className={`mt-1.5 ${inputCls}`}
              placeholder={t("platform.nameHiPlaceholder")}
              value={form.name_hi}
              maxLength={200}
              onChange={(e) => setForm((f) => ({ ...f, name_hi: e.target.value }))}
            />
          </div>

          <div>
            <label htmlFor="create-facility-district" className={labelCls}>
              {t("platform.districtOptional")}
            </label>
            <div className="mt-1.5">
              <DistrictSelect
                id="create-facility-district"
                name="facility_district"
                stateCode={form.state_code}
                value={form.district}
                locations={locations}
                facilities={facilities}
                mode="facility"
                disabled={busy}
                onChange={(nextDistrict) => setForm((f) => ({ ...f, district: nextDistrict }))}
              />
            </div>
          </div>

          <div>
            <label htmlFor="create-facility-block" className={labelCls}>
              {t("platform.block")}
            </label>
            <input
              id="create-facility-block"
              name="facility_block"
              autoComplete="off"
              className={`mt-1.5 ${inputCls}`}
              placeholder={t("platform.blockPlaceholder")}
              value={form.block}
              maxLength={100}
              disabled={busy}
              onChange={(e) => setForm((f) => ({ ...f, block: e.target.value }))}
            />
          </div>

          <div>
            <label htmlFor="create-facility-type" className={labelCls}>
              {t("platform.facilityType")}
            </label>
            <div className="mt-1.5">
              <FacilityTypeSelect
                id="create-facility-type"
                value={form.facility_type}
                onChange={(v) => setForm((f) => ({ ...f, facility_type: v }))}
                disabled={busy}
              />
            </div>
          </div>

          <div>
            <label htmlFor="create-facility-ownership" className={labelCls}>
              {t("platform.ownership")}
            </label>
            <select
              id="create-facility-ownership"
              className={`mt-1.5 ${selectInputCls}`}
              value={form.ownership}
              onChange={(e) => setForm((f) => ({ ...f, ownership: e.target.value }))}
            >
              <option value="">{t("platform.ownershipUnset")}</option>
              <option value="private">{t("platform.private")}</option>
              <option value="government">{t("platform.government")}</option>
            </select>
            <p className="mt-1 text-[11px] text-muted-foreground">{t("platform.ownershipHelper")}</p>
          </div>

          <div>
            <label htmlFor="create-facility-hfr" className={labelCls}>
              {t("platform.hfrId")}
            </label>
            <input
              id="create-facility-hfr"
              name="facility_hfr_id"
              autoComplete="off"
              className={`mt-1.5 ${inputCls}`}
              placeholder={t("platform.ui.in0910034387")}
              value={form.hfr_facility_id}
              aria-invalid={Boolean(fieldErrors.hfr_facility_id) || undefined}
              onChange={(e) => {
                setForm((f) => ({ ...f, hfr_facility_id: e.target.value.trim() }));
                setFieldErrors((fe) => ({ ...fe, hfr_facility_id: undefined }));
              }}
            />
            {fieldErrors.hfr_facility_id ? (
              <p role="alert" className="mt-1 text-xs text-danger">{fieldErrors.hfr_facility_id}</p>
            ) : null}
          </div>
        </div>

        {error ? (
          <p role="alert" className="rounded-md bg-danger-muted p-3 text-sm text-danger">
            {error}
          </p>
        ) : null}
      </form>
    </Drawer>
  );
}

export const AddFacilityDrawer = AddFacilityModal;

// =============================================================================
// 2. Manage Facility Modal (4 clear sections)
// =============================================================================

type DetailsFieldErrors = Partial<Record<"name" | "hfr_facility_id", string>>;
type AdminFieldErrors = Partial<
  Record<"username" | "full_name" | "email" | "temporary_password", string>
>;

export function ManageFacilityModal({
  facility,
  facilities,
  locations,
  initialNotice,
  onClose,
  onChanged,
}: {
  facility: PlatformFacility | null;
  facilities: PlatformFacility[];
  locations?: PlatformLocations | null;
  initialNotice?: string | null;
  onClose: () => void;
  onChanged: () => void;
}) {
  const { t } = useLocale();
  const [busySection, setBusySection] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Section 1: Facility details
  const [details, setDetails] = useState({
    name: "",
    name_hi: "",
    facility_type: "",
    district: "",
    block: "",
    ownership: "",
    hfr_facility_id: "",
  });
  const [detailErrors, setDetailErrors] = useState<DetailsFieldErrors>({});

  // Section 2A: Create First Admin
  const [admin, setAdmin] = useState({
    username: "",
    full_name: "",
    email: "",
    temporary_password: "",
  });
  const [adminErrors, setAdminErrors] = useState<AdminFieldErrors>({});

  // Section 2B: Copy Setup
  const [sourceId, setSourceId] = useState("");

  // Section 4: Status confirmation
  const [confirmStatusToggle, setConfirmStatusToggle] = useState(false);

  // Live onboarding completion state (synced from facility prop + optimistic flip on success)
  const [localHasAdmin, setLocalHasAdmin] = useState(false);
  const [localHasSetup, setLocalHasSetup] = useState(false);
  const [showRecoveryAdminForm, setShowRecoveryAdminForm] = useState(false);
  const [appointedAdmins, setAppointedAdmins] = useState<PlatformFacilityAdmin[] | null>(null);
  const [adminsError, setAdminsError] = useState<string | null>(null);
  const [adminsReloadTick, setAdminsReloadTick] = useState(0);

  const facilityId = facility?.id ?? null;

  useEffect(() => {
    if (!facility) return;
    setDetails({
      name: facility.name ?? "",
      name_hi: facility.name_hi ?? "",
      facility_type: facility.facility_type ?? "",
      district: facility.district ?? "",
      block: facility.block ?? "",
      ownership: facility.ownership ?? "",
      hfr_facility_id: facility.hfr_facility_id ?? "",
    });
    setDetailErrors({});
    setLocalHasAdmin(Boolean(facility.has_admin));
    setLocalHasSetup(Boolean(facility.has_setup));
  }, [facility]);

  useEffect(() => {
    setAdmin({ username: "", full_name: "", email: "", temporary_password: "" });
    setAdminErrors({});
    setSourceId("");
    setConfirmStatusToggle(false);
    setShowRecoveryAdminForm(false);
    setError(null);
    setNotice(initialNotice ?? null);
  }, [facilityId, initialNotice]);

  useEffect(() => {
    if (!facilityId) {
      setAppointedAdmins(null);
      setAdminsError(null);
      return;
    }
    let active = true;
    setAppointedAdmins(null);
    setAdminsError(null);
    listPlatformFacilityAdmins(facilityId)
      .then((rows) => {
        if (!active) return;
        setAppointedAdmins(rows);
        if (rows.length > 0) setLocalHasAdmin(true);
      })
      .catch((reason) => {
        if (!active) return;
        setAdminsError(getUserFacingError(reason, translate("platform.errLoadAdmins")));
      });
    return () => {
      active = false;
    };
  }, [facilityId, adminsReloadTick]);

  if (!facility) return null;
  const current = facility;
  const busy = busySection !== null;
  const hasAdmin =
    localHasAdmin || Boolean(current.has_admin) || (appointedAdmins !== null && appointedAdmins.length > 0);
  const hasSetup = localHasSetup || Boolean(current.has_setup);

  async function saveDetails(event: React.FormEvent) {
    event.preventDefault();
    const errs: DetailsFieldErrors = {};
    if (!details.name.trim()) errs.name = t("platform.errFieldName");
    if (details.hfr_facility_id.trim() && !HFR_ID.test(details.hfr_facility_id.trim())) {
      errs.hfr_facility_id = t("platform.errFieldHfr");
    }
    if (Object.keys(errs).length > 0) {
      setDetailErrors(errs);
      setError(null);
      return;
    }

    setBusySection("details");
    setError(null);
    setNotice(null);
    setDetailErrors({});
    try {
      const updated = await updatePlatformFacility(current.id, {
        name: details.name.trim(),
        name_hi: details.name_hi.trim() || null,
        facility_type: details.facility_type.trim() || null,
        district: details.district.trim() || null,
        block: details.block.trim() || null,
        ownership: (details.ownership || null) as "government" | "private" | null,
        hfr_facility_id: details.hfr_facility_id.trim() || null,
      });
      setNotice(translate("platform.detailsSaved", undefined, { name: updated.name }));
      onChanged();
    } catch (reason) {
      const code = errorCodeOf(reason);
      if (code === "hfr_id_in_use" || code === "invalid_hfr_id") {
        setDetailErrors({ hfr_facility_id: getUserFacingError(reason, t("platform.errFieldHfr")) });
      } else if (code === "invalid_name") {
        setDetailErrors({ name: getUserFacingError(reason, t("platform.errFieldName")) });
      } else {
        setError(said(reason, t("platform.errDetails")));
      }
    } finally {
      setBusySection(null);
    }
  }

  async function submitFirstAdmin(event: React.FormEvent) {
    event.preventDefault();
    const errs: AdminFieldErrors = {};
    if (!USERNAME.test(admin.username.trim())) errs.username = t("platform.errFieldUsername");
    if (!admin.full_name.trim()) errs.full_name = t("platform.errFieldFullName");
    if (admin.email.trim() && !EMAIL.test(admin.email.trim())) errs.email = t("platform.errFieldEmail");
    if (admin.temporary_password.length < 8) errs.temporary_password = t("platform.errFieldPassword");
    if (Object.keys(errs).length > 0) {
      setAdminErrors(errs);
      setError(null);
      return;
    }

    setBusySection("admin");
    setError(null);
    setNotice(null);
    setAdminErrors({});
    try {
      const created = await createPlatformFacilityAdmin(current.id, {
        username: admin.username.trim(),
        full_name: admin.full_name.trim(),
        email: admin.email.trim() || null,
        temporary_password: admin.temporary_password,
      });
      setAdmin({ username: "", full_name: "", email: "", temporary_password: "" });
      setLocalHasAdmin(true);
      setShowRecoveryAdminForm(false);
      setAdminsReloadTick((n) => n + 1);
      setNotice(
        translate("platform.msg.adminUsernameCreatedAtNameThey", undefined, {
          username: created.username,
          name: current.name,
        }),
      );
      onChanged();
    } catch (reason) {
      const code = errorCodeOf(reason);
      const serverFields = extract422Fields(reason);
      if (code === "password_policy_violation") {
        setAdminErrors({
          temporary_password: getUserFacingError(reason, t("platform.errFieldPassword")),
        });
      } else if (code === "username_in_use" || code === "username_taken") {
        setAdminErrors({ username: getUserFacingError(reason, t("platform.errFieldUsername")) });
      } else if (code === "email_in_use" || code === "invalid_email") {
        setAdminErrors({ email: getUserFacingError(reason, t("platform.errFieldEmail")) });
      } else if (Object.keys(serverFields).length > 0) {
        setAdminErrors({
          username: serverFields.username,
          full_name: serverFields.full_name,
          email: serverFields.email,
          temporary_password: serverFields.temporary_password,
        });
      } else {
        setError(said(reason, t("platform.errAdmin")));
      }
    } finally {
      setBusySection(null);
    }
  }

  async function runCopySetup() {
    if (!sourceId) return;
    setBusySection("copy");
    setError(null);
    setNotice(null);
    try {
      const copied = await copyPlatformFacilitySetup(current.id, sourceId);
      setLocalHasSetup(true);
      setNotice(
        translate("platform.msg.copiedDepartmentsDepartmentsRoomsRoomsWards", undefined, {
          departments: copied.departments,
          rooms: copied.rooms,
          wards: copied.wards,
        }) +
          translate("platform.msg.stockLocationsStoresAndTariffRows", undefined, {
            stock_locations: copied.stock_locations,
            tariff_rows: copied.tariff_rows,
          }),
      );
      onChanged();
    } catch (reason) {
      setError(said(reason, t("platform.errCopy")));
    } finally {
      setBusySection(null);
    }
  }

  async function togglePublish(field: "publish_availability" | "publish_pharmacy_stock", next: boolean) {
    setBusySection(field);
    setError(null);
    setNotice(null);
    try {
      await updatePlatformFacility(current.id, { [field]: next });
      if (field === "publish_availability") {
        setNotice(
          next
            ? translate("platform.msg.nameSFreeBedsAndBlood", undefined, { name: current.name })
            : translate("platform.msg.nameIsNoLongerOnThe", undefined, { name: current.name }),
        );
      } else {
        setNotice(`${t("platform.publishPharmacyStock")}: ${next ? t("common.yes") : t("common.no")}`);
      }
      onChanged();
    } catch (reason) {
      setError(said(reason, t("platform.errPublish")));
    } finally {
      setBusySection(null);
    }
  }

  async function toggleActiveStatus() {
    const nextActive = !current.is_active;
    setBusySection("status");
    setError(null);
    setNotice(null);
    try {
      await updatePlatformFacility(current.id, { is_active: nextActive });
      setConfirmStatusToggle(false);
      setNotice(
        nextActive
          ? translate("platform.facilityReactivated", undefined, { name: current.name })
          : translate("platform.facilityDeactivated", undefined, { name: current.name }),
      );
      onChanged();
    } catch (reason) {
      setError(said(reason, t("platform.errStatus")));
    } finally {
      setBusySection(null);
    }
  }

  const otherFacilities = facilities.filter((f) => f.id !== current.id);

  return (
    <Drawer
      open={Boolean(facility)}
      onClose={onClose}
      title={translate("platform.manageFacilityTitle", undefined, { name: current.name })}
      subtitle={`${current.code} · ${current.state_code}${current.district ? ` · ${current.district}` : ""}`}
      width={580}
      disableClose={busy}
      actions={
        <button type="button" className={secondaryBtn} onClick={onClose} disabled={busy}>
          {t("common.close")}
        </button>
      }
    >
      <div className="space-y-6">
        {notice ? (
          <p role="status" className="rounded-md bg-success-muted p-3 text-sm text-success">
            {notice}
          </p>
        ) : null}
        {error ? (
          <p role="alert" className="rounded-md bg-danger-muted p-3 text-sm text-danger">
            {error}
          </p>
        ) : null}

        {/* Section 1: Facility Details */}
        <section className="space-y-4">
          <div className="flex items-start gap-2.5">
            <Building2 className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
            <div>
              <h3 className="text-sm font-semibold text-foreground">{t("platform.sectionDetails")}</h3>
              <p className="mt-0.5 text-xs text-muted-foreground">{t("platform.sectionDetailsDesc")}</p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs">
            <span className="font-semibold text-muted-foreground">{t("platform.lockedIdentifiers")}:</span>
            <span className="rounded bg-card px-2 py-0.5 font-mono text-foreground border border-border">
              {t("platform.code")}: {current.code}
            </span>
            <span className="rounded bg-card px-2 py-0.5 font-mono text-foreground border border-border">
              {t("platform.state")}: {current.state_code}
            </span>
            <span className="rounded bg-card px-2 py-0.5 font-mono text-foreground border border-border">
              {t("platform.timezone")}: {current.timezone}
            </span>
          </div>

          <form autoComplete="off" className="space-y-4" onSubmit={(e) => void saveDetails(e)}>
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="sm:col-span-2">
                <label htmlFor="edit-facility-name" className={labelCls}>
                  {t("platform.facilityName")} *
                </label>
                <input
                  id="edit-facility-name"
                  className={`mt-1.5 ${inputCls}`}
                  value={details.name}
                  maxLength={200}
                  disabled={busy}
                  aria-invalid={Boolean(detailErrors.name) || undefined}
                  onChange={(e) => {
                    setDetails((d) => ({ ...d, name: e.target.value }));
                    setDetailErrors((fe) => ({ ...fe, name: undefined }));
                  }}
                />
                {detailErrors.name ? (
                  <p role="alert" className="mt-1 text-xs text-danger">{detailErrors.name}</p>
                ) : null}
              </div>

              <div className="sm:col-span-2">
                <label htmlFor="edit-facility-name-hi" className={labelCls}>
                  {t("platform.nameHi")}
                </label>
                <input
                  id="edit-facility-name-hi"
                  className={`mt-1.5 ${inputCls}`}
                  placeholder={t("platform.nameHiPlaceholder")}
                  value={details.name_hi}
                  maxLength={200}
                  disabled={busy}
                  onChange={(e) => setDetails((d) => ({ ...d, name_hi: e.target.value }))}
                />
              </div>

              <div>
                <label htmlFor="edit-facility-district" className={labelCls}>
                  {t("platform.district")}
                </label>
                <div className="mt-1.5">
                  <DistrictSelect
                    id="edit-facility-district"
                    name="facility_district"
                    stateCode={current.state_code}
                    value={details.district}
                    locations={locations}
                    facilities={facilities}
                    mode="facility"
                    disabled={busy}
                    onChange={(nextDistrict) => setDetails((d) => ({ ...d, district: nextDistrict }))}
                  />
                </div>
              </div>

              <div>
                <label htmlFor="edit-facility-block" className={labelCls}>
                  {t("platform.block")}
                </label>
                <input
                  id="edit-facility-block"
                  name="facility_block"
                  autoComplete="off"
                  className={`mt-1.5 ${inputCls}`}
                  placeholder={t("platform.blockPlaceholder")}
                  value={details.block}
                  maxLength={100}
                  disabled={busy}
                  onChange={(e) => setDetails((d) => ({ ...d, block: e.target.value }))}
                />
              </div>

              <div>
                <label htmlFor="edit-facility-type" className={labelCls}>
                  {t("platform.facilityType")}
                </label>
                <div className="mt-1.5">
                  <FacilityTypeSelect
                    id="edit-facility-type"
                    value={details.facility_type}
                    onChange={(v) => setDetails((d) => ({ ...d, facility_type: v }))}
                    disabled={busy}
                  />
                </div>
              </div>

              <div>
                <label htmlFor="edit-facility-ownership" className={labelCls}>
                  {t("platform.ownership")}
                </label>
                <select
                  id="edit-facility-ownership"
                  className={`mt-1.5 ${selectInputCls}`}
                  value={details.ownership}
                  disabled={busy}
                  onChange={(e) => setDetails((d) => ({ ...d, ownership: e.target.value }))}
                >
                  <option value="">{t("platform.ownershipUnset")}</option>
                  <option value="private">{t("platform.private")}</option>
                  <option value="government">{t("platform.government")}</option>
                </select>
                <p className="mt-1 text-[11px] text-muted-foreground">{t("platform.ownershipHelper")}</p>
              </div>

              <div>
                <label htmlFor="edit-facility-hfr" className={labelCls}>
                  {t("platform.hfrId")}
                </label>
                <input
                  id="edit-facility-hfr"
                  aria-label={t("platform.setHfr")}
                  className={`mt-1.5 ${inputCls}`}
                  placeholder={t("platform.ui.in0910034387")}
                  value={details.hfr_facility_id}
                  disabled={busy}
                  aria-invalid={Boolean(detailErrors.hfr_facility_id) || undefined}
                  onChange={(e) => {
                    setDetails((d) => ({ ...d, hfr_facility_id: e.target.value.trim() }));
                    setDetailErrors((fe) => ({ ...fe, hfr_facility_id: undefined }));
                  }}
                />
                {detailErrors.hfr_facility_id ? (
                  <p role="alert" className="mt-1 text-xs text-danger">{detailErrors.hfr_facility_id}</p>
                ) : null}
              </div>
            </div>

            <div className="flex justify-end">
              <button type="submit" className={primaryBtn} disabled={busy}>
                {t("platform.saveDetails")}
              </button>
            </div>
          </form>
        </section>

        <hr className="border-border" />

        {/* Section 2: Initial Onboarding / Facility Administration & Setup */}
        <section className="space-y-4">
          <div>
            <h3 className="text-sm font-semibold text-foreground">
              {hasAdmin ? t("platform.sectionAdminSetup") : t("platform.sectionOnboarding")}
            </h3>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {hasAdmin ? t("platform.sectionAdminSetupDesc") : t("platform.sectionOnboardingDesc")}
            </p>
          </div>

          {/* Step 2A: Create First Admin (or Add Additional / Recovery Admin when already onboarded) */}
          <div className="rounded-xl border border-border bg-muted/20 p-4 space-y-3">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="flex items-start gap-2">
                <UserPlus className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <h4 className="text-sm font-semibold text-foreground">
                      {hasAdmin ? t("platform.stepRecoveryAdmin") : t("platform.stepCreateAdmin")}
                    </h4>
                    {hasAdmin ? (
                      <span className="rounded bg-success-muted px-1.5 py-0.5 text-xs font-medium text-success">
                        {t("platform.firstAdminCompletedBadge")}
                      </span>
                    ) : null}
                  </div>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {hasAdmin ? t("platform.stepRecoveryAdminDesc") : t("platform.stepCreateAdminDesc")}
                  </p>
                </div>
              </div>
              {hasAdmin ? (
                <button
                  type="button"
                  className={secondaryBtn}
                  disabled={busy || !current.is_active}
                  onClick={() => setShowRecoveryAdminForm((prev) => !prev)}
                >
                  {showRecoveryAdminForm
                    ? t("platform.hideRecoveryAdminBtn")
                    : t("platform.addRecoveryAdminBtn")}
                </button>
              ) : null}
            </div>

            {/* Read-only Appointed Admins list (strictly admin-role accounts) */}
            <div className="rounded-lg border border-border/80 bg-background/80 p-3 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs font-semibold text-foreground">{t("platform.appointedAdminsTitle")}</p>
                {appointedAdmins !== null ? (
                  <span className="text-[11px] text-muted-foreground">
                    {t("platform.appointedAdminsCount", { count: appointedAdmins.length })}
                  </span>
                ) : null}
              </div>
              {adminsError ? (
                <p role="alert" className="text-xs text-danger">{adminsError}</p>
              ) : appointedAdmins === null ? (
                <p className="text-xs text-muted-foreground">{t("platform.loadingAdmins")}</p>
              ) : appointedAdmins.length === 0 ? (
                <p className="text-xs text-muted-foreground">{t("platform.noAppointedAdmins")}</p>
              ) : (
                <ul className="divide-y divide-border/70">
                  {appointedAdmins.map((item) => (
                    <li
                      key={item.id}
                      className="flex flex-wrap items-center justify-between gap-2 py-2 first:pt-0 last:pb-0 text-xs"
                    >
                      <div className="min-w-0">
                        <p className="font-medium text-foreground">
                          {item.full_name}{" "}
                          <span className="font-mono text-muted-foreground">{`@${item.username}`}</span>
                        </p>
                        {item.email ? (
                          <p className="text-[11px] text-muted-foreground">{item.email}</p>
                        ) : null}
                      </div>
                      <span
                        className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${
                          item.is_active
                            ? "bg-success-muted text-success"
                            : "bg-muted text-muted-foreground"
                        }`}
                      >
                        {item.is_active ? t("superadmin.active") : t("superadmin.inactive")}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            {hasAdmin && !showRecoveryAdminForm ? (
              <p className="rounded-md bg-background/70 px-3 py-2 text-xs text-muted-foreground">
                {t("platform.firstAdminCompletedNote")}
              </p>
            ) : null}

            {!current.is_active ? (
              <p className="rounded-md bg-warning-muted px-3 py-2 text-xs text-warning">
                {t("platform.inactiveAdminWarning")}
              </p>
            ) : null}

            {!hasAdmin || showRecoveryAdminForm ? (
              <form autoComplete="off" className="space-y-3" onSubmit={(e) => void submitFirstAdmin(e)}>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div>
                    <label htmlFor="facility-admin-username" className={labelCls}>
                      {t("platform.adminUsername")} *
                    </label>
                    <input
                      id="facility-admin-username"
                      name="facility_admin_username"
                      autoComplete="off"
                      className={`mt-1.5 ${inputCls}`}
                      placeholder={t("platform.adminUsername")}
                      value={admin.username}
                      disabled={busy || !current.is_active}
                      aria-invalid={
                        Boolean(
                          adminErrors.username ||
                            (admin.username !== "" && !USERNAME.test(admin.username)),
                        ) || undefined
                      }
                      onChange={(e) => {
                        setAdmin((a) => ({ ...a, username: e.target.value.trim() }));
                        setAdminErrors((fe) => ({ ...fe, username: undefined }));
                      }}
                    />
                    {adminErrors.username ? (
                      <p role="alert" className="mt-1 text-xs text-danger">{adminErrors.username}</p>
                    ) : admin.username !== "" && !USERNAME.test(admin.username) ? (
                      <p role="alert" className="mt-1 text-xs text-danger">{t("platform.usernameRule")}</p>
                    ) : null}
                  </div>

                  <div>
                    <label htmlFor="facility-admin-fullname" className={labelCls}>
                      {t("platform.adminFullName")} *
                    </label>
                    <input
                      id="facility-admin-fullname"
                      name="facility_admin_fullname"
                      autoComplete="off"
                      className={`mt-1.5 ${inputCls}`}
                      placeholder={t("platform.fullName")}
                      value={admin.full_name}
                      disabled={busy || !current.is_active}
                      aria-invalid={Boolean(adminErrors.full_name) || undefined}
                      onChange={(e) => {
                        setAdmin((a) => ({ ...a, full_name: e.target.value }));
                        setAdminErrors((fe) => ({ ...fe, full_name: undefined }));
                      }}
                    />
                    {adminErrors.full_name ? (
                      <p role="alert" className="mt-1 text-xs text-danger">{adminErrors.full_name}</p>
                    ) : null}
                  </div>

                  <div>
                    <label htmlFor="facility-admin-email" className={labelCls}>
                      {t("platform.emailOptional")}
                    </label>
                    <input
                      id="facility-admin-email"
                      name="facility_admin_email"
                      type="email"
                      autoComplete="off"
                      className={`mt-1.5 ${inputCls}`}
                      placeholder={t("platform.emailOptional")}
                      value={admin.email}
                      disabled={busy || !current.is_active}
                      aria-invalid={Boolean(adminErrors.email) || undefined}
                      onChange={(e) => {
                        setAdmin((a) => ({ ...a, email: e.target.value.trim() }));
                        setAdminErrors((fe) => ({ ...fe, email: undefined }));
                      }}
                    />
                    {adminErrors.email ? (
                      <p role="alert" className="mt-1 text-xs text-danger">{adminErrors.email}</p>
                    ) : null}
                  </div>

                  <div>
                    <label htmlFor="facility-admin-password" className={labelCls}>
                      {t("platform.tempPassword")} *
                    </label>
                    <input
                      id="facility-admin-password"
                      name="facility_admin_temp_password"
                      type="password"
                      autoComplete="new-password"
                      className={`mt-1.5 ${inputCls}`}
                      placeholder={t("platform.tempPassword8")}
                      value={admin.temporary_password}
                      disabled={busy || !current.is_active}
                      aria-invalid={Boolean(adminErrors.temporary_password) || undefined}
                      onChange={(e) => {
                        setAdmin((a) => ({ ...a, temporary_password: e.target.value }));
                        setAdminErrors((fe) => ({ ...fe, temporary_password: undefined }));
                      }}
                    />
                    {adminErrors.temporary_password ? (
                      <p role="alert" className="mt-1 text-xs text-danger">
                        {adminErrors.temporary_password}
                      </p>
                    ) : (
                      <p className="mt-1 text-[11px] text-muted-foreground">
                        {t("platform.passwordPolicyHint")}
                      </p>
                    )}
                  </div>
                </div>

                <div className="flex justify-end">
                  <button type="submit" className={primaryBtn} disabled={busy || !current.is_active}>
                    {hasAdmin ? t("platform.createRecoveryAdmin") : t("platform.createFirstAdmin")}
                  </button>
                </div>
              </form>
            ) : null}
          </div>

          {/* Step 2B: Copy Setup */}
          <div className="rounded-xl border border-border bg-muted/20 p-4 space-y-3">
            <div className="flex items-start gap-2">
              <Copy className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h4 className="text-sm font-semibold text-foreground">{t("platform.stepCopySetup")}</h4>
                  {hasSetup ? (
                    <span className="rounded bg-success-muted px-1.5 py-0.5 text-xs font-medium text-success">
                      {t("platform.setupCompletedBadge")}
                    </span>
                  ) : null}
                </div>
                <p className="mt-0.5 text-xs text-muted-foreground">{t("platform.stepCopySetupDesc")}</p>
              </div>
            </div>

            {hasSetup ? (
              <p className="rounded-md bg-background/70 px-3 py-2 text-xs text-muted-foreground">
                {t("platform.setupCompletedNote")}
              </p>
            ) : (
              <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
                <div className="flex-1">
                  <label htmlFor="copy-setup-source" className={labelCls}>
                    {t("platform.copySetupFrom")}
                  </label>
                  <select
                    id="copy-setup-source"
                    className={`mt-1.5 ${selectInputCls}`}
                    value={sourceId}
                    disabled={busy}
                    onChange={(e) => setSourceId(e.target.value)}
                  >
                    <option value="">{t("platform.choose")}</option>
                    {otherFacilities.map((f) => (
                      <option key={f.id} value={f.id}>
                        {f.name} ({f.code})
                      </option>
                    ))}
                  </select>
                </div>
                <button
                  type="button"
                  className={primaryBtn}
                  disabled={busy || !sourceId}
                  onClick={() => void runCopySetup()}
                >
                  {t("platform.copySetup")}
                </button>
              </div>
            )}
          </div>
        </section>

        <hr className="border-border" />

        {/* Section 3: Public Visibility */}
        <section className="space-y-3">
          <div className="flex items-start gap-2.5">
            <Globe className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
            <div>
              <h3 className="text-sm font-semibold text-foreground">
                {t("platform.sectionPublicVisibility")}
              </h3>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {t("platform.sectionPublicVisibilityDesc")}
              </p>
            </div>
          </div>

          <div className="space-y-2.5">
            <div className="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-border p-3">
              <label className="flex flex-1 cursor-pointer items-start gap-2.5 text-sm">
                <input
                  type="checkbox"
                  className="mt-0.5 h-4 w-4 rounded border-border"
                  checked={Boolean(current.publish_availability)}
                  disabled={busy}
                  onChange={(e) => void togglePublish("publish_availability", e.target.checked)}
                />
                <span>
                  <span className="block font-medium text-foreground">
                    {t("platform.publishAvailability")}
                  </span>
                  <span className="mt-0.5 block text-xs text-muted-foreground">
                    {t("platform.publicAvailabilityHelper")}
                  </span>
                </span>
              </label>
              <a
                href="/availability"
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
              >
                {t("platform.openPublicAvailability")}
                <ExternalLink className="h-3.5 w-3.5" />
              </a>
            </div>

            <div className="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-border p-3">
              <label className="flex flex-1 cursor-pointer items-start gap-2.5 text-sm">
                <input
                  type="checkbox"
                  className="mt-0.5 h-4 w-4 rounded border-border"
                  checked={Boolean(current.publish_pharmacy_stock)}
                  disabled={busy}
                  onChange={(e) => void togglePublish("publish_pharmacy_stock", e.target.checked)}
                />
                <span>
                  <span className="block font-medium text-foreground">
                    {t("platform.publishPharmacyStock")}
                  </span>
                  <span className="mt-0.5 block text-xs text-muted-foreground">
                    {t("platform.publicPharmacyHelper")}
                  </span>
                </span>
              </label>
              <a
                href={`/pharmacy-stock/${current.id}`}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
              >
                {t("platform.openPharmacyStock")}
                <ExternalLink className="h-3.5 w-3.5" />
              </a>
            </div>
          </div>
        </section>

        <hr className="border-border" />

        {/* Section 4: Facility Status */}
        <section className="space-y-3">
          <div className="flex items-start gap-2.5">
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-danger" />
            <div>
              <h3 className="text-sm font-semibold text-foreground">{t("platform.sectionStatus")}</h3>
              <p className="mt-0.5 text-xs text-muted-foreground">{t("platform.sectionStatusDesc")}</p>
            </div>
          </div>

          <div className="rounded-xl border border-border bg-muted/20 p-4">
            {!confirmStatusToggle ? (
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2 text-sm">
                  <span className="text-muted-foreground">{t("common.status")}:</span>
                  <span
                    className={`rounded px-1.5 py-0.5 text-xs font-medium ${
                      current.is_active
                        ? "bg-success-muted text-success"
                        : "bg-muted text-muted-foreground"
                    }`}
                  >
                    {current.is_active ? t("superadmin.active") : t("superadmin.inactive")}
                  </span>
                </div>
                <button
                  type="button"
                  disabled={busy}
                  className={current.is_active ? dangerBtn : primaryBtn}
                  onClick={() => setConfirmStatusToggle(true)}
                >
                  {current.is_active
                    ? t("platform.deactivateFacility")
                    : t("platform.reactivateFacility")}
                </button>
              </div>
            ) : (
              <div className="space-y-3">
                <p className="text-sm font-medium text-foreground">
                  {current.is_active
                    ? translate("platform.confirmDeactivatePrompt", undefined, { name: current.name })
                    : translate("platform.confirmReactivatePrompt", undefined, { name: current.name })}
                </p>
                <div className="flex flex-wrap justify-end gap-2">
                  <button
                    type="button"
                    className={secondaryBtn}
                    disabled={busy}
                    onClick={() => setConfirmStatusToggle(false)}
                  >
                    {t("common.cancel")}
                  </button>
                  <button
                    type="button"
                    className={current.is_active ? dangerBtn : primaryBtn}
                    disabled={busy}
                    onClick={() => void toggleActiveStatus()}
                  >
                    {current.is_active
                      ? t("platform.confirmDeactivate")
                      : t("platform.confirmReactivate")}
                  </button>
                </div>
              </div>
            )}
          </div>
        </section>
      </div>
    </Drawer>
  );
}

export const ManageFacilityDrawer = ManageFacilityModal;
