"use client";

import { useCallback, useEffect, useState } from "react";
import Tab from "@mui/material/Tab";
import Tabs from "@mui/material/Tabs";
import { X } from "lucide-react";

import { PageHeader } from "@/components/common/PageHeader";
import { PageShell } from "@/components/common/PageShell";
import { RefreshButton } from "@/components/common/RefreshButton";
import {
  listDepartments,
  listRooms,
  updateDepartment,
  updateRoom,
  type Department,
  type Room,
} from "@/features/admin/api/departments";
import { DepartmentFormModal } from "@/features/admin/components/DepartmentFormModal";
import { RoomFormModal } from "@/features/admin/components/RoomFormModal";
import { ApiError } from "@/lib/api";
import { FACILITY_TIME_ZONE } from "@/lib/dates";
import { useLocale } from "@/lib/i18n";

type View = "departments" | "rooms";
type Status = "all" | "active" | "inactive";

const HEADER_CELL = "px-5 py-3.5 text-left whitespace-nowrap";
const CODE_BADGE = "rounded bg-primary/10 px-2 py-1 font-mono text-xs font-bold text-primary dark:text-foreground";
const ROW_ACTION =
  "rounded border border-border bg-card px-2.5 py-1 text-xs font-medium text-foreground shadow-xs transition hover:bg-muted disabled:opacity-50";

function StatusPill({ active }: { active: boolean }) {
  const { t } = useLocale();
  return (
    <span
      className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-semibold ${
        active ? "bg-success-muted text-success" : "bg-muted text-muted-foreground"
      }`}
    >
      {active ? t("admin.users.active") : t("admin.users.inactive")}
    </span>
  );
}

function TabLabel({ text, count }: { text: string; count: number | null }) {
  return (
    <span className="inline-flex items-center gap-2">
      {text}
      {count === null ? null : (
        <span className="rounded-full bg-muted px-2 py-0.5 text-xs font-semibold tabular-nums text-muted-foreground">
          {count}
        </span>
      )}
    </span>
  );
}

function NoRows({ text, onClear }: { text: string; onClear: (() => void) | null }) {
  const { t } = useLocale();
  return (
    <div className="space-y-3 px-5 py-10 text-center text-sm text-muted-foreground">
      <p>{text}</p>
      {onClear ? (
        <button type="button" onClick={onClear} className={ROW_ACTION}>{t("admin.departments.clearFilters")}</button>
      ) : null}
    </div>
  );
}

export default function Page() {
  const { localizeField, t, locale } = useLocale();
  const [departments, setDepartments] = useState<Department[] | null>(null);
  const [rooms, setRooms] = useState<Room[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [view, setView] = useState<View>("departments");
  // Each tab keeps its own search, so looking at rooms does not lose a
  // half-finished department search.
  const [queries, setQueries] = useState<Record<View, string>>({ departments: "", rooms: "" });
  const [statuses, setStatuses] = useState<Record<View, Status>>({ departments: "all", rooms: "all" });
  const [roomsOf, setRoomsOf] = useState<string | null>(null);
  const [creatingDepartment, setCreatingDepartment] = useState(false);
  /** The department to preselect; "" lets the user choose. Null means closed. */
  const [creatingRoomIn, setCreatingRoomIn] = useState<string | null>(null);
  const [editingDepartment, setEditingDepartment] = useState<Department | null>(null);
  const [editingRoom, setEditingRoom] = useState<Room | null>(null);
  const [savingId, setSavingId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [departmentResponse, roomResponse] = await Promise.all([listDepartments(), listRooms()]);
      setDepartments(departmentResponse.items);
      setRooms(roomResponse.items);
      setError(null);
      return true;
    } catch (reason) {
      setError(reason instanceof ApiError ? reason.message : t("admin.departments.errLoad"));
      return false;
    } finally {
      setLoading(false);
    }
  }, [t]);

  // A refresh that brings back the same rows changes nothing on the page, and
  // was reported as a button that does not work. Say that it ran.
  async function refresh() {
    setMessage(null);
    if (await load()) {
      const time = new Date().toLocaleTimeString(locale === "hi" ? "hi-IN" : "en-IN", {
        timeZone: FACILITY_TIME_ZONE, hour: "numeric", minute: "2-digit",
      });
      setMessage(t("admin.departments.refreshed", { time }));
    }
  }

  useEffect(() => {
    void load();
  }, [load]);

  async function toggle(id: string, change: () => Promise<void>, failure: string) {
    if (savingId) return;
    setSavingId(id);
    setError(null);
    setMessage(null);
    try {
      await change();
    } catch (reason) {
      setError(reason instanceof ApiError ? reason.message : failure);
    } finally {
      setSavingId(null);
    }
  }

  const toggleDepartment = (department: Department) =>
    toggle(department.id, async () => {
      const updated = await updateDepartment(department.id, { is_active: !department.is_active });
      setDepartments((current) => current?.map((item) => (item.id === updated.id ? updated : item)) ?? null);
    }, t("admin.msg.departmentUpdateFailed"));

  const toggleRoom = (room: Room) =>
    toggle(room.id, async () => {
      const updated = await updateRoom(room.id, { is_active: !room.is_active });
      setRooms((current) => current.map((item) => (item.id === updated.id ? updated : item)));
    }, t("admin.msg.roomUpdateFailed"));

  const clearFilters = () => {
    setQueries((current) => ({ ...current, [view]: "" }));
    setStatuses((current) => ({ ...current, [view]: "all" }));
    if (view === "rooms") setRoomsOf(null);
  };

  const showRoomsOf = (departmentId: string) => {
    setRoomsOf(departmentId);
    setQueries((current) => ({ ...current, rooms: "" }));
    setStatuses((current) => ({ ...current, rooms: "all" }));
    setView("rooms");
  };

  const departmentName = (department: Department) => localizeField(department.name, department.name_hi);
  const departmentOf = (room: Room) => departments?.find((item) => item.id === room.department_id);
  const matches = (kind: View, isActive: boolean, ...values: (string | null | undefined)[]) => {
    const status = statuses[kind];
    const term = queries[kind].trim().toLowerCase();
    return (
      (status === "all" || isActive === (status === "active")) &&
      values.some((value) => value?.toLowerCase().includes(term))
    );
  };
  const shownDepartments = (departments ?? []).filter((item) =>
    matches("departments", item.is_active, item.name, item.name_hi, item.code),
  );
  const shownRooms = rooms.filter((room) => {
    const department = departmentOf(room);
    return (
      (roomsOf === null || room.department_id === roomsOf) &&
      matches("rooms", room.is_active, room.room_number, department?.name, department?.name_hi, department?.code)
    );
  });
  const filteredDepartment = departments?.find((item) => item.id === roomsOf);
  const toggleLabel = (active: boolean) =>
    active ? t("dpdp.consentManagerDeactivate") : t("admin.ui.activate");
  const toggleName = (active: boolean, name: string) =>
    t(active ? "admin.departments.deactivateNamed" : "admin.departments.activateNamed", { name });

  return (
    <PageShell>
      <PageHeader
        title={t("admin.departmentsTitle")}
        subtitle={t("admin.ui.allRecordsAndMutationsAreRestricted")}
        actions={
          <>
            <button
              type="button"
              onClick={() => setCreatingDepartment(true)}
              className="inline-flex h-9 items-center rounded-md bg-primary px-3.5 text-sm font-medium text-primary-foreground hover:opacity-95"
            >
              {t("admin.departments.createDepartment")}
            </button>
            <button
              type="button"
              onClick={() => setCreatingRoomIn("")}
              className="inline-flex h-9 items-center rounded-md border border-border bg-card px-3.5 text-sm font-medium text-foreground hover:bg-muted disabled:opacity-50"
              disabled={!departments?.some((department) => department.is_active)}
            >
              {t("admin.departments.createRoom")}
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

      <div className="surface-card overflow-hidden shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 border-b border-border bg-muted/20 px-5 pt-1">
          <Tabs
            value={view}
            onChange={(_event, next: View) => setView(next)}
            aria-label={t("admin.departments.tabsLabel")}
            sx={{ "& .MuiTab-root": { textTransform: "none", fontWeight: 700, minHeight: 52, px: 1.5 } }}
          >
            <Tab
              value="departments"
              id="departments-tab"
              aria-controls="departments-panel"
              label={<TabLabel text={t("admin.departments.tabDepartments")} count={departments ? shownDepartments.length : null} />}
            />
            <Tab
              value="rooms"
              id="rooms-tab"
              aria-controls="rooms-panel"
              label={<TabLabel text={t("admin.departments.tabRooms")} count={departments ? shownRooms.length : null} />}
            />
          </Tabs>
          <div className="flex flex-wrap items-center gap-2 pb-2 sm:pb-0">
            {view === "rooms" && filteredDepartment ? (
              <button
                type="button"
                onClick={() => setRoomsOf(null)}
                aria-label={`${departmentName(filteredDepartment)}: ${t("admin.departments.clearDepartmentFilter")}`}
                title={t("admin.departments.clearDepartmentFilter")}
                className="inline-flex h-9 items-center gap-1.5 rounded-full bg-primary/10 px-3 text-xs font-semibold text-primary hover:bg-primary/20 dark:text-foreground"
              >
                {departmentName(filteredDepartment)}
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            ) : null}
            <input
              type="search"
              value={queries[view]}
              onChange={(event) => setQueries((current) => ({ ...current, [view]: event.target.value }))}
              aria-label={t(view === "rooms" ? "admin.departments.searchRooms" : "admin.departments.searchDepartments")}
              placeholder={t(view === "rooms" ? "admin.departments.searchRooms" : "admin.departments.searchDepartments")}
              className="h-9 w-60 rounded-md border border-border bg-background px-3 text-sm"
            />
            <select
              value={statuses[view]}
              onChange={(event) => setStatuses((current) => ({ ...current, [view]: event.target.value as Status }))}
              aria-label={t("admin.departments.statusFilter")}
              className="h-9 rounded-md border border-border bg-background pl-3 text-sm"
            >
              <option value="all">{t("common.all")}</option>
              <option value="active">{t("admin.users.active")}</option>
              <option value="inactive">{t("admin.users.inactive")}</option>
            </select>
            <RefreshButton onClick={() => void refresh()} loading={loading} />
          </div>
        </div>

        {departments === null ? (
          loading ? (
            <p role="status" className="px-5 py-10 text-center text-sm text-muted-foreground">
              {t("admin.departments.loading")}
            </p>
          ) : null
        ) : view === "departments" ? (
          <div role="tabpanel" id="departments-panel" aria-labelledby="departments-tab">
            <div className="overflow-x-auto">
              <table className="min-w-full border-collapse" aria-label={t("admin.departments.tabDepartments")}>
                <thead className="table-sticky-header">
                  <tr>
                    <th scope="col" className={HEADER_CELL}>{t("monitor.department")}</th>
                    <th scope="col" className={HEADER_CELL}>{t("immunization.col.code")}</th>
                    <th scope="col" className={HEADER_CELL}>{t("admin.departments.colRooms")}</th>
                    <th scope="col" className={HEADER_CELL}>{t("common.status")}</th>
                    <th scope="col" className="px-5 py-3.5 text-right">{t("common.actions")}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {shownDepartments.map((department) => {
                    const count = rooms.filter((room) => room.department_id === department.id).length;
                    const countLabel = count === 1
                      ? t("admin.departments.roomCountOne")
                      : t("admin.departments.roomCount", { count });
                    const name = departmentName(department);
                    return (
                      <tr key={department.id} className="table-row-hover transition-colors">
                        <td className="px-5 py-3.5 text-sm">
                          <span className="block font-semibold text-foreground">{name}</span>
                          {department.name_hi ? (
                            <span className="text-xs text-muted-foreground">
                              {locale === "hi" ? department.name : department.name_hi}
                            </span>
                          ) : null}
                        </td>
                        <td className="px-5 py-3.5"><span className={CODE_BADGE}>{department.code}</span></td>
                        <td className="whitespace-nowrap px-5 py-3.5 text-sm">
                          {count > 0 ? (
                            <button
                              type="button"
                              onClick={() => showRoomsOf(department.id)}
                              title={t("admin.departments.showRooms", { name })}
                              className="font-medium text-primary underline underline-offset-2 hover:opacity-80 dark:text-foreground"
                            >
                              {countLabel}
                            </button>
                          ) : (
                            <span className="text-muted-foreground">{countLabel}</span>
                          )}
                        </td>
                        <td className="px-5 py-3.5"><StatusPill active={department.is_active} /></td>
                        <td className="whitespace-nowrap px-5 py-3.5">
                          <div className="flex justify-end gap-2">
                            {department.is_active ? (
                              <button
                                type="button"
                                onClick={() => setCreatingRoomIn(department.id)}
                                aria-label={t("admin.departments.addRoomTo", { name })}
                                className={ROW_ACTION}
                              >
                                + {t("admin.departments.addRoom")}
                              </button>
                            ) : null}
                            <button
                              type="button"
                              onClick={() => setEditingDepartment(department)}
                              aria-label={t("admin.departments.editNamed", { name })}
                              className={ROW_ACTION}
                            >
                              {t("common.edit")}
                            </button>
                            <button
                              type="button"
                              onClick={() => void toggleDepartment(department)}
                              disabled={savingId !== null}
                              aria-label={toggleName(department.is_active, name)}
                              className={ROW_ACTION}
                            >
                              {toggleLabel(department.is_active)}
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {shownDepartments.length === 0 ? (
              <NoRows
                text={t(departments.length === 0 ? "admin.departments.noDepartments" : "admin.departments.noDepartmentMatch")}
                onClear={departments.length === 0 ? null : clearFilters}
              />
            ) : null}
          </div>
        ) : (
          <div role="tabpanel" id="rooms-panel" aria-labelledby="rooms-tab">
            <div className="overflow-x-auto">
              <table className="min-w-full border-collapse" aria-label={t("admin.departments.tabRooms")}>
                <thead className="table-sticky-header">
                  <tr>
                    <th scope="col" className={HEADER_CELL}>{t("admin.ui.roomNumberName")}</th>
                    <th scope="col" className={HEADER_CELL}>{t("monitor.department")}</th>
                    <th scope="col" className={HEADER_CELL}>{t("common.status")}</th>
                    <th scope="col" className="px-5 py-3.5 text-right">{t("common.actions")}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {shownRooms.map((room) => {
                    const department = departmentOf(room);
                    return (
                      <tr key={room.id} className="table-row-hover transition-colors">
                        <td className="px-5 py-3.5 text-sm font-semibold text-foreground">{room.room_number}</td>
                        <td className="px-5 py-3.5 text-sm">
                          {department ? (
                            <>
                              {departmentName(department)}{" "}
                              <span className="font-mono text-xs text-muted-foreground">({department.code})</span>
                            </>
                          ) : (
                            <span className="text-muted-foreground">—</span>
                          )}
                        </td>
                        <td className="px-5 py-3.5"><StatusPill active={room.is_active} /></td>
                        <td className="whitespace-nowrap px-5 py-3.5">
                          <div className="flex justify-end gap-2">
                            <button
                              type="button"
                              onClick={() => setEditingRoom(room)}
                              aria-label={t("admin.departments.editNamed", { name: room.room_number })}
                              className={ROW_ACTION}
                            >
                              {t("common.edit")}
                            </button>
                            <button
                              type="button"
                              onClick={() => void toggleRoom(room)}
                              disabled={savingId !== null}
                              aria-label={toggleName(room.is_active, room.room_number)}
                              className={ROW_ACTION}
                            >
                              {toggleLabel(room.is_active)}
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {shownRooms.length === 0 ? (
              <NoRows
                text={t(rooms.length === 0 ? "admin.departments.noRooms" : "admin.departments.noRoomMatch")}
                onClear={rooms.length === 0 ? null : clearFilters}
              />
            ) : null}
          </div>
        )}
      </div>

      {creatingDepartment ? (
        <DepartmentFormModal
          onClose={() => setCreatingDepartment(false)}
          onSaved={(created) => {
            setDepartments((current) => [...(current ?? []), created]);
            setError(null);
            setMessage(t("admin.msg.departmentCreatedInYourFacility"));
            setCreatingDepartment(false);
          }}
        />
      ) : null}
      {creatingRoomIn !== null ? (
        <RoomFormModal
          departments={departments ?? []}
          departmentId={creatingRoomIn}
          onClose={() => setCreatingRoomIn(null)}
          onSaved={(created) => {
            setRooms((current) => [...current, created]);
            setError(null);
            setMessage(t("admin.msg.roomCreated"));
            setCreatingRoomIn(null);
          }}
        />
      ) : null}
      {editingDepartment ? (
        <DepartmentFormModal
          department={editingDepartment}
          onClose={() => setEditingDepartment(null)}
          onSaved={(saved) => {
            setDepartments((current) => current?.map((item) => (item.id === saved.id ? saved : item)) ?? null);
            setError(null);
            setMessage(t("admin.departments.departmentSaved", { name: departmentName(saved) }));
            setEditingDepartment(null);
          }}
        />
      ) : null}
      {editingRoom ? (
        <RoomFormModal
          room={editingRoom}
          departments={departments ?? []}
          departmentId={editingRoom.department_id}
          onClose={() => setEditingRoom(null)}
          onSaved={(saved) => {
            setRooms((current) => current.map((item) => (item.id === saved.id ? saved : item)));
            setError(null);
            setMessage(t("admin.departments.roomSaved", { name: saved.room_number }));
            setEditingRoom(null);
          }}
        />
      ) : null}
    </PageShell>
  );
}
