"use client";

import { FormEvent, useCallback, useEffect, useMemo, useState } from "react";

import { toast } from "@/components/ui/toast";
import { ApiError, apiErrorCode, newIdempotencyKey } from "@/lib/api";
import { formatDate } from "@/lib/dates";
import { useLocale, type MessageKey, translate } from "@/lib/i18n";

import {
  createRosterEntry,
  listRoster,
  listRosterCandidates,
  listRosterRooms,
  setRosterAvailability,
} from "./api";
import type {
  RosterCandidate,
  RosterEntry,
  RosterRoom,
  RosterShift,
} from "./types";

interface RosterManagerProps {
  departmentId: string;
  today: string;
  timezone: string;
}

const SHIFTS: ReadonlyArray<{ value: RosterShift; labelKey: MessageKey }> = [
  { value: "morning", labelKey: "hod.roster.shift.morning" },
  { value: "evening", labelKey: "hod.roster.shift.evening" },
  { value: "night", labelKey: "hod.roster.shift.night" },
];

/** How many people a closed shift shows by initials before "+3". */
const INITIALS_SHOWN = 4;

function initialsOf(name: string): string {
  const words = name.replace(/^(dr|mr|mrs|ms|sr)\.?\s+/i, "").split(/\s+/).filter(Boolean);
  return (words.length > 1 ? words[0][0] + words[words.length - 1][0] : (words[0] ?? "?").slice(0, 2)).toUpperCase();
}

/** The shift running now by the hospital's clock: 6 am to 2 pm, 2 to 10 pm, night. */
function shiftNow(timezone: string): RosterShift {
  const hour = Number(
    new Intl.DateTimeFormat("en-GB", { timeZone: timezone, hour: "2-digit", hourCycle: "h23" }).format(new Date()),
  );
  return hour >= 6 && hour < 14 ? "morning" : hour >= 14 && hour < 22 ? "evening" : "night";
}

/**
 * The first staff member and shift not already on the roster for the day.
 * The form used to default to the first person and "morning" even when that
 * pair was rostered, so a straight click on Add answered "already rostered"
 * (QA Dec 2026).
 */
function firstFreeSlot(
  staff: readonly RosterCandidate[],
  roster: readonly RosterEntry[],
  preferStaff: string,
  preferShift: RosterShift,
): { staffId: string; shift: RosterShift } {
  const taken = new Set(roster.map((e) => `${e.staff_user_id}|${e.shift}`));
  const free = (id: string, sh: RosterShift) => !taken.has(`${id}|${sh}`);
  if (preferStaff && staff.some((c) => c.staff_user_id === preferStaff)) {
    if (free(preferStaff, preferShift)) return { staffId: preferStaff, shift: preferShift };
    const other = SHIFTS.find((sh) => free(preferStaff, sh.value));
    if (other) return { staffId: preferStaff, shift: other.value };
  }
  for (const sh of [preferShift, ...SHIFTS.map((x) => x.value).filter((v) => v !== preferShift)]) {
    const person = staff.find((c) => free(c.staff_user_id, sh));
    if (person) return { staffId: person.staff_user_id, shift: sh };
  }
  return { staffId: staff[0]?.staff_user_id ?? "", shift: preferShift };
}

function requestMessage(reason: unknown, fallback: string): string {
  if (reason instanceof ApiError) {
    const code = apiErrorCode(reason.payload);
    if (reason.code === 409) {
      if (code === "room_already_assigned" || reason.message.toLowerCase().includes("room")) {
        return reason.message;
      }
      return translate("hod.msg.thatStaffMemberIsAlreadyRostered");
    }
    return reason.message;
  }
  return fallback;
}

/**
 * The write side of the HOD roster.
 *
 * Morning OPD previously relied on seed_dev_data.py because the product could
 * only display a roster. This form uses the existing POST/PATCH routes so a
 * real HOD can recover an empty day without a SQL seed or an engineer.
 */
export function RosterManager({ departmentId, today, timezone }: RosterManagerProps) {
  const { t, locale } = useLocale();
  const [rosterDate, setRosterDate] = useState(today);
  const [staffId, setStaffId] = useState("");
  const [roomId, setRoomId] = useState("");
  const [shift, setShift] = useState<RosterShift>("morning");
  const [candidates, setCandidates] = useState<RosterCandidate[]>([]);
  const [rooms, setRooms] = useState<RosterRoom[]>([]);
  const [entries, setEntries] = useState<RosterEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [updatingId, setUpdatingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [chosenShift, setChosenShift] = useState<RosterShift | "none" | null>(null);
  const [createKey, setCreateKey] = useState(() => newIdempotencyKey());

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [staff, activeRooms, roster] = await Promise.all([
        listRosterCandidates(departmentId),
        listRosterRooms(departmentId),
        listRoster(departmentId, rosterDate),
      ]);
      setCandidates(staff);
      setRooms(activeRooms);
      setEntries(roster);
      const slot = firstFreeSlot(staff, roster, staffId, shift);
      setStaffId(slot.staffId);
      setShift(slot.shift);
      setRoomId((current) =>
        activeRooms.some((room) => room.id === current) ? current : "",
      );
      setError(null);
    } catch (reason) {
      setError(requestMessage(reason, t("hod.roster.errLoad")));
    } finally {
      setLoading(false);
    }
    // staffId/shift are read only to keep the current choice when it is still
    // free; re-running the load on every pick would refetch for nothing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [departmentId, rosterDate, t]);

  useEffect(() => {
    void load();
  }, [load]);

  const alreadyRostered = entries.some((e) => e.staff_user_id === staffId && e.shift === shift);

  const candidateById = useMemo(
    () => new Map(candidates.map((candidate) => [candidate.staff_user_id, candidate])),
    [candidates],
  );
  const roomById = useMemo(
    () => new Map(rooms.map((room) => [room.id, room])),
    [rooms],
  );

  // Until someone picks a shift: the one running now, or else the first with staff.
  const openShift = useMemo(() => {
    if (chosenShift !== null) return chosenShift;
    const now = shiftNow(timezone);
    return entries.some((entry) => entry.shift === now)
      ? now
      : SHIFTS.find((item) => entries.some((entry) => entry.shift === item.value))?.value;
  }, [chosenShift, entries, timezone]);

  const handleCreate = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!staffId) {
      setFieldError(translate("hod.msg.selectAStaffMemberBeforeAdding"));
      return;
    }
    if (!rosterDate || rosterDate < today) {
      setFieldError(translate("hod.msg.chooseTodayOrAFutureRoster"));
      return;
    }
    if (alreadyRostered) {
      setFieldError(translate("hod.msg.thatStaffMemberIsAlreadyRostered"));
      return;
    }

    setSaving(true);
    setFieldError(null);
    setError(null);
    try {
      await createRosterEntry(
        {
          staff_user_id: staffId,
          department_id: departmentId,
          room_id: roomId || null,
          shift,
          roster_date: rosterDate,
        },
        createKey,
      );
      const selected = candidateById.get(staffId);
      toast.success(
        translate("hod.msg.rosterEntryAdded"),
        `${selected?.staff_name ?? translate("hod.roster.staffMember")} · ${t(`hod.roster.shift.${shift}` as MessageKey)}`,
      );
      setCreateKey(newIdempotencyKey());
      const refreshed = await listRoster(departmentId, rosterDate);
      setEntries(refreshed);
      setChosenShift(shift);
      const next = firstFreeSlot(candidates, refreshed, staffId, shift);
      setStaffId(next.staffId);
      setShift(next.shift);
    } catch (reason) {
      setError(requestMessage(reason, t("hod.roster.errAdd")));
    } finally {
      setSaving(false);
    }
  };

  const handleAvailability = async (entry: RosterEntry) => {
    setUpdatingId(entry.id);
    setError(null);
    try {
      const updated = await setRosterAvailability(entry.id, !entry.is_available);
      setEntries((current) =>
        current.map((item) => (item.id === updated.id ? updated : item)),
      );
      toast.success(
        updated.is_available ? translate("hod.msg.staffMarkedAvailable") : translate("hod.msg.staffMarkedUnavailable"),
      );
    } catch (reason) {
      setError(requestMessage(reason, t("hod.roster.errUpdateAvailability")));
    } finally {
      setUpdatingId(null);
    }
  };

  return (
    <section className="space-y-4" aria-labelledby="roster-heading">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 id="roster-heading" className="text-xl font-semibold">{t("hod.roster.title")}</h2>
          <p className="mt-1 max-w-3xl text-sm text-muted-foreground">{t("hod.ui.addStaffHereBeforeReceptionOpens")}</p>
        </div>
        <label className="space-y-1 text-sm">
          <span className="text-muted-foreground">{t("hod.roster.viewDate")}</span>
          <input
            type="date"
            min={today}
            value={rosterDate}
            onChange={(event) => {
              setRosterDate(event.target.value);
              setChosenShift(null);
            }}
            className="block rounded-md border border-border bg-background px-3 py-2"
          />
        </label>
      </div>

      {error ? (
        <p role="alert" className="rounded-md bg-danger-muted p-3 text-sm text-danger">
          {error}
        </p>
      ) : null}

      <form
        className="surface-card grid gap-4 p-5 md:grid-cols-[2fr_1fr_1fr_auto] md:items-end"
        onSubmit={(event) => void handleCreate(event)}
        noValidate
      >
        <label className="space-y-1 text-sm">
          <span className="text-muted-foreground">{t("hod.roster.staffMember")}</span>
          <select
            value={staffId}
            onChange={(event) => {
              setStaffId(event.target.value);
              setFieldError(null);
            }}
            disabled={loading || candidates.length === 0}
            aria-invalid={Boolean(fieldError && !staffId)}
            className="w-full rounded-md border border-border bg-background px-3 py-2 disabled:opacity-60"
          >
            {candidates.length === 0 ? <option value="">{t("hod.ui.noActiveStaffFound")}</option> : null}
            {candidates.map((candidate) => (
              <option key={candidate.staff_user_id} value={candidate.staff_user_id}>
                {candidate.staff_name}
                {candidate.designation ? ` · ${candidate.designation}` : ""}
              </option>
            ))}
          </select>
        </label>

        <label className="space-y-1 text-sm">
          <span className="text-muted-foreground">{t("monitor.shift")}</span>
          <select
            value={shift}
            onChange={(event) => {
              setShift(event.target.value as RosterShift);
              setFieldError(null);
            }}
            className="w-full rounded-md border border-border bg-background px-3 py-2"
          >
            {SHIFTS.map((item) => (
              <option key={item.value} value={item.value}>
                {t(item.labelKey)}
                {entries.some((e) => e.staff_user_id === staffId && e.shift === item.value)
                  ? ` ${t("hod.roster.alreadyRosteredSuffix")}`
                  : ""}
              </option>
            ))}
          </select>
        </label>

        <label className="space-y-1 text-sm">
          <span className="text-muted-foreground">{t("hod.ui.roomOptional")}</span>
          <select
            value={roomId}
            onChange={(event) => setRoomId(event.target.value)}
            className="w-full rounded-md border border-border bg-background px-3 py-2"
          >
            <option value="">{t("hod.ui.noRoomAssigned")}</option>
            {rooms.map((room) => (
              <option key={room.id} value={room.id}>{room.room_number}</option>
            ))}
          </select>
        </label>

        <button
          type="submit"
          disabled={saving || loading || candidates.length === 0}
          className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
        >
          {saving ? t("hod.roster.adding") : t("hod.roster.addToRoster")}
        </button>

        {fieldError ? (
          <p role="alert" className="text-sm text-danger md:col-span-4">{fieldError}</p>
        ) : null}
        {!loading && candidates.length === 0 ? (
          <p className="text-sm text-muted-foreground md:col-span-4">{t("hod.ui.anAdministratorMustAttachActiveStaff")}</p>
        ) : null}
      </form>

      {loading ? <p className="text-sm text-muted-foreground">{t("hod.roster.loading")}</p> : null}
      {!loading && entries.length === 0 ? (
        <p className="rounded border border-dashed border-border p-4 text-sm text-muted-foreground">{t("hod.ui.noRosterEntriesForRosterdateAdd", { rosterDate: formatDate(rosterDate, locale) })}</p>
      ) : null}
      {entries.length > 0 ? (
        <div className="space-y-2">
          {SHIFTS.map(({ value, labelKey }) => {
            const group = entries.filter((entry) => entry.shift === value);
            if (group.length === 0) return null;
            const expanded = value === openShift;
            const names = group.map((entry) => candidateById.get(entry.staff_user_id)?.staff_name ?? "");
            return (
              <div key={value} className="surface-card overflow-hidden">
                <button
                  type="button"
                  aria-expanded={expanded}
                  aria-controls={`roster-${value}`}
                  onClick={() => setChosenShift(expanded ? "none" : value)}
                  className="flex w-full flex-wrap items-center gap-3 px-4 py-3 text-left text-sm hover:bg-muted"
                >
                  <span className="font-semibold">{t(labelKey)}</span>
                  <span className="text-muted-foreground">
                    {t("hod.roster.shiftSummary", {
                      staff: group.length,
                      available: group.filter((entry) => entry.is_available).length,
                    })}
                  </span>
                  <span className="flex gap-1" aria-hidden="true">
                    {names.slice(0, INITIALS_SHOWN).map((name, index) => (
                      <span
                        key={group[index].id}
                        className="inline-flex h-6 min-w-6 items-center justify-center rounded-full bg-secondary px-1 text-[0.65rem] font-semibold"
                      >
                        {initialsOf(name)}
                      </span>
                    ))}
                    {names.length > INITIALS_SHOWN ? (
                      <span className="inline-flex h-6 items-center text-xs font-semibold">+{names.length - INITIALS_SHOWN}</span>
                    ) : null}
                  </span>
                  <span
                    aria-hidden="true"
                    className={`ml-auto transition-transform motion-reduce:transition-none ${expanded ? "rotate-180" : ""}`}
                  >
                    ▾
                  </span>
                </button>
                {/* Grid rows animate the height without measuring it. */}
                <div
                  id={`roster-${value}`}
                  className={`grid transition-[grid-template-rows] duration-200 motion-reduce:transition-none ${
                    expanded ? "grid-rows-[1fr]" : "grid-rows-[0fr]"
                  }`}
                >
                  <div className="overflow-hidden" inert={!expanded}>
                    <table className="min-w-full border-collapse border-t border-border text-sm">
                      <thead className="bg-muted">
                        <tr>
                          <th className="px-4 py-3 text-left">{t("hod.ui.staff")}</th>
                          <th className="px-4 py-3 text-left">{t("hod.ui.room")}</th>
                          <th className="px-4 py-3 text-left">{t("common.status")}</th>
                          <th className="px-4 py-3 text-right">{t("receptionist.action")}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {group.map((entry) => {
                          const candidate = candidateById.get(entry.staff_user_id);
                          const room = entry.room_id ? roomById.get(entry.room_id) : null;
                          return (
                            <tr key={entry.id} className="border-b border-border last:border-none">
                              <td className="px-4 py-3">
                                <span className="font-medium">
                                  {candidate?.staff_name ?? t("hod.ui.staffRecordUnavailable")}
                                </span>
                                {candidate?.designation ? (
                                  <span className="block text-xs text-muted-foreground">
                                    {candidate.designation}
                                  </span>
                                ) : null}
                              </td>
                              <td className="px-4 py-3">{room?.room_number ?? "—"}</td>
                              <td className="px-4 py-3">
                                <span
                                  className={`rounded px-2 py-0.5 text-xs ${
                                    entry.is_available
                                      ? "bg-green-100 text-green-800"
                                      : "bg-amber-100 text-amber-900"
                                  }`}
                                >
                                  {entry.is_available ? t("hod.roster.available") : t("hod.roster.unavailable")}
                                </span>
                              </td>
                              <td className="px-4 py-3 text-right">
                                <button
                                  type="button"
                                  disabled={updatingId !== null}
                                  onClick={() => void handleAvailability(entry)}
                                  className="text-sm underline disabled:opacity-50"
                                >
                                  {updatingId === entry.id
                                    ? t("hod.roster.updating")
                                    : entry.is_available
                                      ? t("hod.ui.markUnavailable")
                                      : t("hod.ui.markAvailable")}
                                </button>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      ) : null}
    </section>
  );
}
