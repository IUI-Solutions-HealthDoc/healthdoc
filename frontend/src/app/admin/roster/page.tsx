"use client";

/**
 * The hospital's duty roster for one day. The administrator assigns staff of
 * any department to a shift and marks someone unavailable (leave, sick); the
 * head of a department does the same for theirs from the HOD screen. The
 * control room reads "staff on roster" from these rows.
 */
import { useCallback, useEffect, useMemo, useState } from "react";

import { PageHeader } from "@/components/common/PageHeader";
import { PageShell } from "@/components/common/PageShell";
import { ApiError, api, newIdempotencyKey } from "@/lib/api";
import { useLocale, type MessageKey } from "@/lib/i18n";
import { listDepartments, type Department } from "@/features/admin/api/departments";
import { listRosterRooms } from "@/features/hod/api";
import type { RosterRoom } from "@/features/hod/types";

type Shift = "morning" | "evening" | "night";
const SHIFTS: Shift[] = ["morning", "evening", "night"];
const SHIFT_KEYS: Record<Shift, MessageKey> = {
  morning: "roster.shift.morning",
  evening: "roster.shift.evening",
  night: "roster.shift.night",
};

interface RosterRow {
  id: string;
  staff_user_id: string;
  staff_name: string;
  designation: string | null;
  department_id: string;
  department_name: string;
  room_id: string | null;
  room_number: string | null;
  shift: Shift;
  roster_date: string;
  is_available: boolean;
}

interface Candidate {
  staff_user_id: string;
  staff_name: string;
  designation: string | null;
}

function istToday(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
}

export default function Page() {
  const { t } = useLocale();
  const [day, setDay] = useState(istToday);
  const [rows, setRows] = useState<RosterRow[] | null>(null);
  const [departments, setDepartments] = useState<Department[] | null>(null);
  const [departmentId, setDepartmentId] = useState("");
  const [candidates, setCandidates] = useState<Candidate[] | null>(null);
  const [staffId, setStaffId] = useState("");
  const [roomId, setRoomId] = useState("");
  // Rooms per department, for the picker and for each row's room cell.
  const [roomsByDept, setRoomsByDept] = useState<Record<string, RosterRoom[]>>({});
  const [shift, setShift] = useState<Shift>("morning");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const out = await api<{ items: RosterRow[] }>(`/queue/rosters/facility?roster_date=${day}`);
      setRows(out.items);
      setError(null);
    } catch (reason) {
      setRows(null);
      setError(reason instanceof ApiError ? reason.message : t("roster.errLoad"));
    }
  }, [day, t]);

  useEffect(() => { void load(); }, [load]);

  useEffect(() => {
    listDepartments()
      .then((out) => {
        const active = out.items.filter((d) => d.is_active);
        setDepartments(active);
        if (active.length) {
          setDepartmentId((current) => current || active[0].id);
        } else {
          setCandidates([]);
        }
      })
      .catch((reason) => {
        setDepartments([]);
        setCandidates([]);
        setError(reason instanceof ApiError ? reason.message : t("roster.errLoad"));
      });
  }, [t]);

  const loadRooms = useCallback((deptId: string) => {
    if (!deptId || roomsByDept[deptId]) return;
    listRosterRooms(deptId)
      .then((items) => setRoomsByDept((prev) => ({ ...prev, [deptId]: items })))
      .catch(() => setRoomsByDept((prev) => ({ ...prev, [deptId]: [] })));
  }, [roomsByDept]);

  useEffect(() => { loadRooms(departmentId); }, [departmentId, loadRooms]);
  useEffect(() => {
    for (const deptId of new Set((rows ?? []).map((row) => row.department_id))) loadRooms(deptId);
  }, [rows, loadRooms]);

  useEffect(() => {
    if (!departmentId) return;
    setCandidates(null);
    setStaffId("");
    setRoomId("");
    api<{ items: Candidate[] }>(`/queue/roster-candidates?department_id=${departmentId}`)
      .then((out) => setCandidates(out.items))
      .catch((reason) => {
        setCandidates([]);
        setError(reason instanceof ApiError ? reason.message : t("roster.errLoad"));
      });
  }, [departmentId, t]);

  async function run(action: () => Promise<unknown>, done: string) {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      await action();
      setMessage(done);
      await load();
    } catch (reason) {
      setError(reason instanceof ApiError ? reason.message : t("roster.errSave"));
    } finally {
      setBusy(false);
    }
  }

  const assign = () => {
    const person = candidates?.find((c) => c.staff_user_id === staffId);
    return run(
      () => api("/queue/rosters", {
        method: "POST",
        // Without a room the desk's clinic card reads "Room not assigned".
        body: JSON.stringify({
          staff_user_id: staffId, department_id: departmentId, room_id: roomId || null, shift, roster_date: day,
        }),
        idempotencyKey: newIdempotencyKey(),
      }),
      t("roster.assigned", { name: person?.staff_name ?? "", shift: t(SHIFT_KEYS[shift]) }),
    );
  };

  const setAvailable = (row: RosterRow, isAvailable: boolean) => run(
    () => api(`/queue/rosters/${row.id}/availability`, {
      method: "PATCH",
      body: JSON.stringify({ is_available: isAvailable }),
    }),
    isAvailable ? t("roster.markedAvailable", { name: row.staff_name }) : t("roster.markedAway", { name: row.staff_name }),
  );

  const setRoom = (row: RosterRow, nextRoomId: string) => run(
    () => api(`/queue/rosters/${row.id}/room`, {
      method: "PATCH",
      body: JSON.stringify({ room_id: nextRoomId || null }),
    }),
    t("roster.roomSaved", { name: row.staff_name }),
  );

  const counts = useMemo(() => {
    const out: Record<Shift, number> = { morning: 0, evening: 0, night: 0 };
    for (const row of rows ?? []) if (row.is_available) out[row.shift] += 1;
    return out;
  }, [rows]);

  return (
    <PageShell>
      <PageHeader title={t("roster.title")} subtitle={t("roster.intro")} />

      {error ? <p role="alert" className="text-sm text-danger">{error}</p> : null}
      {message ? <p role="status" className="text-sm text-success">{message}</p> : null}

      <section className="surface-card space-y-4 p-5">
        <div className="flex flex-wrap items-end gap-3 text-sm">
          <label htmlFor="roster-day">
            <span className="block text-xs font-medium text-muted-foreground">{t("roster.day")}</span>
            <input id="roster-day" name="roster_date" type="date" value={day} onChange={(e) => setDay(e.target.value)}
              className="mt-1.5 h-9 rounded-md border border-border bg-card px-2.5 text-sm" />
          </label>
          <label htmlFor="roster-department">
            <span className="block text-xs font-medium text-muted-foreground">{t("roster.department")}</span>
            <select id="roster-department" name="department_id" value={departmentId} onChange={(e) => setDepartmentId(e.target.value)}
              disabled={!departments?.length}
              className="mt-1.5 h-9 min-w-[11rem] rounded-md border border-border bg-card pl-2.5 pr-9 text-sm">
              <option value="">
                {departments === null
                  ? t("common.loading")
                  : departments.length
                    ? t("roster.pickDepartment")
                    : t("roster.noDepartments")}
              </option>
              {(departments ?? []).map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
            </select>
          </label>
          <label htmlFor="roster-staff">
            <span className="block text-xs font-medium text-muted-foreground">{t("roster.staff")}</span>
            <select id="roster-staff" name="staff_user_id" value={staffId} onChange={(e) => setStaffId(e.target.value)} disabled={!candidates?.length}
              className="mt-1.5 h-9 min-w-48 rounded-md border border-border bg-card pl-2.5 pr-9 text-sm">
              <option value="">{candidates === null ? t("common.loading") : candidates.length ? t("roster.pickStaff") : t("roster.noStaff")}</option>
              {(candidates ?? []).map((c) => (
                <option key={c.staff_user_id} value={c.staff_user_id}>{c.staff_name}{c.designation ? ` · ${c.designation}` : ""}</option>
              ))}
            </select>
          </label>
          <label htmlFor="roster-room">
            <span className="block text-xs font-medium text-muted-foreground">{t("roster.room")}</span>
            <select id="roster-room" name="room_id" value={roomId} onChange={(e) => setRoomId(e.target.value)}
              className="mt-1.5 h-9 min-w-32 rounded-md border border-border bg-card pl-2.5 pr-9 text-sm">
              <option value="">{t("roster.noRoom")}</option>
              {(roomsByDept[departmentId] ?? []).map((room) => (
                <option key={room.id} value={room.id}>{room.room_number}</option>
              ))}
            </select>
          </label>
          <label htmlFor="roster-shift">
            <span className="block text-muted-foreground">{t("roster.shift")}</span>
            <select id="roster-shift" name="shift" value={shift} onChange={(e) => setShift(e.target.value as Shift)}
              className="mt-1 rounded-md border border-border px-2 py-2">
              {SHIFTS.map((s) => <option key={s} value={s}>{t(SHIFT_KEYS[s])}</option>)}
            </select>
          </label>
          <button type="button" disabled={busy || !staffId || !departmentId} onClick={() => void assign()}
            className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-white disabled:opacity-50">
            {t("roster.assign")}
          </button>
        </div>
        <div className="flex gap-4 text-sm">
          {SHIFTS.map((s) => (
            <span key={s}><span className="text-muted-foreground">{t(SHIFT_KEYS[s])}:</span> <strong>{counts[s]}</strong></span>
          ))}
        </div>
      </section>

      <section className="surface-card overflow-x-auto p-5">
        {rows === null && !error ? <p className="text-sm text-muted-foreground">{t("common.loading")}</p> : null}
        {rows && rows.length === 0 ? <p className="text-sm text-amber-800">{t("roster.empty")}</p> : null}
        {rows && rows.length > 0 ? (
          <table className="min-w-full border-collapse text-sm">
            <thead className="bg-muted">
              <tr>
                <th className="px-3 py-2 text-left">{t("roster.department")}</th>
                <th className="px-3 py-2 text-left">{t("roster.staff")}</th>
                <th className="px-3 py-2 text-left">{t("roster.shift")}</th>
                <th className="px-3 py-2 text-left">{t("roster.room")}</th>
                <th className="px-3 py-2 text-left">{t("common.status")}</th>
                <th className="px-3 py-2 text-left">{t("common.actions")}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.id} className="border-b border-border">
                  <td className="px-3 py-2">{row.department_name}</td>
                  <td className="px-3 py-2">
                    {row.staff_name}
                    {row.designation ? <div className="text-xs text-muted-foreground">{row.designation}</div> : null}
                  </td>
                  <td className="px-3 py-2">{t(SHIFT_KEYS[row.shift] ?? "roster.shift")}</td>
                  <td className="px-3 py-2">
                    <select
                      id={`roster-row-room-${row.id}`}
                      aria-label={t("roster.roomFor", { name: row.staff_name })}
                      name={`room_${row.id}`}
                      value={row.room_id ?? ""}
                      disabled={busy}
                      onChange={(e) => void setRoom(row, e.target.value)}
                      className="rounded-md border border-border px-2 py-1 text-xs"
                    >
                      <option value="">{t("roster.noRoom")}</option>
                      {(roomsByDept[row.department_id] ?? []).map((room) => (
                        <option key={room.id} value={room.id}>{room.room_number}</option>
                      ))}
                      {row.room_id && !(roomsByDept[row.department_id] ?? []).some((room) => room.id === row.room_id)
                        ? <option value={row.room_id}>{row.room_number ?? "—"}</option>
                        : null}
                    </select>
                  </td>
                  <td className="px-3 py-2">
                    {row.is_available
                      ? <span className="rounded bg-emerald-100 px-1.5 py-0.5 text-xs text-emerald-800">{t("roster.onDuty")}</span>
                      : <span className="rounded bg-amber-100 px-1.5 py-0.5 text-xs text-amber-900">{t("roster.away")}</span>}
                  </td>
                  <td className="px-3 py-2">
                    <button type="button" disabled={busy} onClick={() => void setAvailable(row, !row.is_available)}
                      className="text-xs underline disabled:opacity-50">
                      {row.is_available ? t("roster.markAway") : t("roster.markOnDuty")}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : null}
      </section>
    </PageShell>
  );
}
