"use client";

import { useCallback, useEffect, useState } from "react";

import { PageHeader } from "@/components/common/PageHeader";
import { PageShell } from "@/components/common/PageShell";
import {
  createDepartment,
  createRoom,
  listDepartments,
  listRooms,
  updateDepartment,
  updateRoom,
  type Department,
  type Room,
} from "@/features/admin/api/departments";
import { ApiError } from "@/lib/api";
import { useLocale, translate } from "@/lib/i18n";

export default function Page() {
  const { localizeField, t } = useLocale();
  const [departments, setDepartments] = useState<Department[] | null>(null);
  const [rooms, setRooms] = useState<Room[]>([]);
  const [name, setName] = useState("");
  const [nameHi, setNameHi] = useState("");
  const [code, setCode] = useState("");
  const [roomDepartment, setRoomDepartment] = useState("");
  const [roomNumber, setRoomNumber] = useState("");
  const [busy, setBusy] = useState(false);
  const [showDepartmentForm, setShowDepartmentForm] = useState(false);
  const [showRoomForm, setShowRoomForm] = useState(false);
  const [departmentFormError, setDepartmentFormError] = useState<string | null>(null);
  const [roomFormError, setRoomFormError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [departmentResponse, roomResponse] = await Promise.all([
        listDepartments(),
        listRooms(),
      ]);
      setDepartments(departmentResponse.items);
      setRooms(roomResponse.items);
      setRoomDepartment((current) => current || departmentResponse.items[0]?.id || "");
      setError(null);
    } catch (reason) {
      setError(reason instanceof ApiError ? reason.message : t("admin.departments.errLoad"));
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  async function addDepartment(event: React.FormEvent) {
    event.preventDefault();
    const nextName = name.trim();
    const nextCode = code.trim().toUpperCase();
    if (nextName.length < 2) {
      setDepartmentFormError(translate("admin.msg.departmentNameMustBeAtLeast"));
      return;
    }
    if (!/^[A-Z0-9_-]{2,12}$/.test(nextCode)) {
      setDepartmentFormError(translate("admin.msg.codeMustBe212Letters"));
      return;
    }
    setBusy(true);
    setError(null);
    setDepartmentFormError(null);
    try {
      const created = await createDepartment(nextName, nextCode, nameHi.trim() || null);
      setDepartments((current) => [...(current ?? []), created]);
      setName("");
      setNameHi("");
      setCode("");
      setRoomDepartment((current) => current || created.id);
      setMessage(translate("admin.msg.departmentCreatedInYourFacility"));
      setShowDepartmentForm(false);
    } catch (reason) {
      setError(reason instanceof ApiError ? reason.message : translate("admin.msg.departmentCouldNotBeCreated"));
    } finally {
      setBusy(false);
    }
  }

  async function addRoom(event: React.FormEvent) {
    event.preventDefault();
    if (!roomDepartment) {
      setRoomFormError(translate("admin.msg.selectADepartment"));
      return;
    }
    if (roomNumber.trim().length < 1) {
      setRoomFormError(translate("admin.msg.roomNumberOrNameIsRequired"));
      return;
    }
    setBusy(true);
    setError(null);
    setRoomFormError(null);
    try {
      const created = await createRoom(roomDepartment, roomNumber.trim());
      setRooms((current) => [...current, created]);
      setRoomNumber("");
      setMessage(translate("admin.msg.roomCreated"));
      setShowRoomForm(false);
    } catch (reason) {
      setError(reason instanceof ApiError ? reason.message : translate("admin.msg.roomCouldNotBeCreated"));
    } finally {
      setBusy(false);
    }
  }

  async function toggleDepartment(department: Department) {
    try {
      const updated = await updateDepartment(department.id, { is_active: !department.is_active });
      setDepartments((current) =>
        current?.map((item) => (item.id === updated.id ? updated : item)) ?? [],
      );
    } catch (reason) {
      setError(reason instanceof ApiError ? reason.message : translate("admin.msg.departmentUpdateFailed"));
    }
  }

  async function toggleRoom(room: Room) {
    try {
      const updated = await updateRoom(room.id, { is_active: !room.is_active });
      setRooms((current) => current.map((item) => (item.id === updated.id ? updated : item)));
    } catch (reason) {
      setError(reason instanceof ApiError ? reason.message : translate("admin.msg.roomUpdateFailed"));
    }
  }

  return (
    <PageShell>
      <PageHeader
        title={t("admin.departmentsTitle")}
        subtitle={t("admin.ui.allRecordsAndMutationsAreRestricted")}
        actions={
          <>
            <button
              type="button"
              onClick={() => setShowDepartmentForm((current) => !current)}
              className="inline-flex h-9 items-center rounded-md bg-primary px-3.5 text-sm font-medium text-primary-foreground hover:opacity-95"
              aria-expanded={showDepartmentForm}
            >
              {showDepartmentForm ? t("admin.departments.cancelDepartment") : t("admin.departments.createDepartment")}
            </button>
            <button
              type="button"
              onClick={() => setShowRoomForm((current) => !current)}
              className="inline-flex h-9 items-center rounded-md border border-border bg-card px-3.5 text-sm font-medium text-foreground hover:bg-muted disabled:opacity-50"
              aria-expanded={showRoomForm}
              disabled={!departments?.some((department) => department.is_active)}
            >
              {showRoomForm ? t("admin.departments.cancelRoom") : t("admin.departments.createRoom")}
            </button>
          </>
        }
      />

      {error ? (
        <p role="alert" className="rounded-md bg-danger-muted p-3 text-sm text-danger">
          {error}
        </p>
      ) : null}
      {message ? (
        <p role="status" className="rounded-md bg-success-muted p-3 text-sm text-success">
          {message}
        </p>
      ) : null}

      {showDepartmentForm || showRoomForm ? (
        <div className="grid gap-6 lg:grid-cols-2">
        {showDepartmentForm ? (
          <form onSubmit={addDepartment} className="surface-card space-y-4 p-5">
          <h2 className="text-lg font-medium">{t("admin.departments.createDepartment")}</h2>
          <label className="block space-y-1 text-sm">
            <span className="text-muted-foreground">{t("field.name")}</span>
            <input
              required
              className="w-full rounded-md border border-border px-3 py-2"
              value={name}
              onChange={(event) => {
                setName(event.target.value);
                setDepartmentFormError(null);
              }}
              minLength={2}
            />
          </label>
          <label className="block space-y-1 text-sm">
            <span className="text-muted-foreground">{t("admin.departments.nameHi")}</span>
            <input
              className="w-full rounded-md border border-border px-3 py-2"
              value={nameHi}
              onChange={(event) => {
                setNameHi(event.target.value);
                setDepartmentFormError(null);
              }}
              placeholder={t("admin.departments.nameHiHint")}
            />
          </label>
          <label className="block space-y-1 text-sm">
            <span className="text-muted-foreground">{t("immunization.col.code")}</span>
            <input
              required
              className="w-full rounded-md border border-border px-3 py-2 uppercase"
              value={code}
              onChange={(event) => {
                setCode(event.target.value);
                setDepartmentFormError(null);
              }}
              minLength={2}
              maxLength={12}
              pattern="[A-Za-z0-9_-]+"
            />
          </label>
          {departmentFormError ? (
            <p role="alert" className="text-sm text-danger">{departmentFormError}</p>
          ) : null}
          <button
            type="submit"
            disabled={busy}
            className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
          >
            {t("admin.departments.createDepartment")}
          </button>
        </form>
        ) : null}

        {showRoomForm ? (
          <form onSubmit={addRoom} className="surface-card space-y-4 p-5">
          <h2 className="text-lg font-medium">{t("admin.departments.createRoom")}</h2>
          <label className="block space-y-1 text-sm">
            <span className="text-muted-foreground">{t("monitor.department")}</span>
            <select
              required
              className="w-full rounded-md border border-border px-3 py-2"
              value={roomDepartment}
              onChange={(event) => {
                setRoomDepartment(event.target.value);
                setRoomFormError(null);
              }}
            >
              <option value="">{t("common.select")}</option>
              {departments?.filter((department) => department.is_active).map((department) => (
                <option key={department.id} value={department.id}>
                  {localizeField(department.name, department.name_hi)}
                </option>
              ))}
            </select>
          </label>
          <label className="block space-y-1 text-sm">
            <span className="text-muted-foreground">{t("admin.ui.roomNumberName")}</span>
            <input
              required
              className="w-full rounded-md border border-border px-3 py-2"
              value={roomNumber}
              onChange={(event) => {
                setRoomNumber(event.target.value);
                setRoomFormError(null);
              }}
            />
          </label>
          {roomFormError ? (
            <p role="alert" className="text-sm text-danger">{roomFormError}</p>
          ) : null}
          <button
            type="submit"
            disabled={busy || !roomDepartment}
            className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
          >
            {t("admin.departments.createRoom")}
          </button>
        </form>
        ) : null}
        </div>
      ) : null}

      {departments === null ? <p className="text-sm text-muted-foreground">{t("admin.departments.loading")}</p> : null}
      <div className="surface-card overflow-hidden">
        <div className="border-b border-border px-5 py-4">
          <h2 className="text-lg font-medium">{t("admin.ui.configuredDepartments")}</h2>
          <p className="mt-1 text-sm text-muted-foreground">{t("admin.ui.valueDepartmentValue2", { value: departments?.length ?? 0, value2: departments?.length === 1 ? "" : "s" })}</p>
        </div>
        <div className="divide-y divide-border">
        {departments?.map((department) => {
          const departmentRooms = rooms.filter((room) => room.department_id === department.id);
          return (
            <section key={department.id} className="p-5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="font-medium">{localizeField(department.name, department.name_hi)}</h2>
                  <p className="text-sm text-muted-foreground">{t("admin.ui.codeCountRoomValue", { code: department.code, count: departmentRooms.length, value: departmentRooms.length === 1 ? "" : "s" })}</p>
                </div>
                <button
                  type="button"
                  onClick={() => void toggleDepartment(department)}
                  className={`rounded-full px-3 py-1 text-xs font-medium ${
                    department.is_active
                      ? "bg-success-muted text-success"
                      : "bg-muted text-muted-foreground"
                  }`}
                >
                  {department.is_active ? t("monitor.activeToday") : t("admin.users.inactive")}
                </button>
              </div>
              {departmentRooms.length > 0 ? (
                <ul className="mt-4 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                  {departmentRooms.map((room) => (
                    <li
                      key={room.id}
                      className="flex items-center justify-between rounded-md border border-border px-3 py-2 text-sm"
                    >
                      <span>{room.room_number}</span>
                      <button
                        type="button"
                        className="text-xs underline"
                        onClick={() => void toggleRoom(room)}
                      >
                        {room.is_active ? t("dpdp.consentManagerDeactivate") : t("admin.ui.activate")}
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="mt-4 text-sm text-muted-foreground">{t("admin.departments.noRooms")}</p>
              )}
            </section>
          );
        })}
        </div>
      </div>
    </PageShell>
  );
}
