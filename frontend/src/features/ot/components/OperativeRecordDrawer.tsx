"use client";

/**
 * What was recorded when a theatre case was completed. The record could be
 * written and never read again: a finished case offered only a greyed-out
 * checklist button (QA 25 Dec 2026).
 */
import { useCallback, useEffect, useState } from "react";

import { Drawer } from "@/components/ui/Drawer";
import { formatDateTime, getUserFacingError } from "@/lib/api";
import { humanizeCode } from "@/lib/format-age";
import { useLocale } from "@/lib/i18n";

import { getOtSchedule } from "../api";
import type { OtSchedule, OtScheduleDetail } from "../types";

function Fact({ label, value, wide }: { label: string; value: string; wide?: boolean }) {
  return (
    <div className={wide ? "sm:col-span-2" : undefined}>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="whitespace-pre-wrap text-sm font-medium">{value}</dd>
    </div>
  );
}

export function OperativeRecordDrawer({ schedule, onClose }: { schedule: OtSchedule; onClose: () => void }) {
  const { locale, t } = useLocale();
  const [detail, setDetail] = useState<OtScheduleDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      setDetail(await getOtSchedule(schedule.id));
    } catch (err) {
      setError(getUserFacingError(err, t("ot.record.errLoad")));
    }
  }, [schedule.id, t]);

  useEffect(() => {
    void load();
  }, [load]);

  const record = detail?.record;
  const at = (iso: string | null | undefined) => (iso ? formatDateTime(iso, undefined, locale) : t("ot.record.notRecorded"));
  const text = (value: string | null | undefined) => value?.trim() || t("ot.record.notRecorded");
  const checklist = detail?.pre_op_checklist;

  return (
    <Drawer
      open
      onClose={onClose}
      title={t("ot.record.title")}
      subtitle={[schedule.patient_name, schedule.patient_uhid, schedule.theatre_number].filter(Boolean).join(" · ")}
    >
      {error ? (
        <div role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive">
          <p>{error}</p>
          <button type="button" className="mt-2 font-semibold underline" onClick={() => void load()}>
            {t("common.retry")}
          </button>
        </div>
      ) : !detail ? (
        <p role="status" className="text-sm text-muted-foreground">{t("common.loading")}</p>
      ) : !record ? (
        <p className="text-sm text-muted-foreground">{t("ot.record.none")}</p>
      ) : (
        <div className="space-y-5">
          <dl className="grid gap-4 sm:grid-cols-2">
            <Fact wide label={t("ot.procedurePerformed")} value={text(record.procedure_performed)} />
            <Fact label={t("ot.operatingSurgeon")} value={text(record.surgeon_name)} />
            <Fact label={t("ot.anaesthesiaType")} value={text(record.anesthesia_type)} />
            {record.anesthetist_name && <Fact label={t("ot.record.anaesthetist")} value={record.anesthetist_name} />}
            <Fact label={t("ot.startedAt")} value={at(record.started_at)} />
            <Fact label={t("ot.endedAt")} value={at(record.ended_at)} />
            <Fact label={t("ot.preOpDiagnosis")} value={text(record.pre_op_diagnosis)} />
            <Fact label={t("ot.postOpDiagnosis")} value={text(record.post_op_diagnosis)} />
            <Fact
              label={t("ot.record.counts")}
              value={record.sponge_needle_count_correct ? t("ot.record.countsCorrect") : t("ot.record.countsNotConfirmed")}
            />
            <Fact
              label={t("ot.recoveryStatus")}
              value={record.recovery_status ? humanizeCode(record.recovery_status).replace(/\bpacu\b/, "PACU") : t("ot.record.notRecorded")}
            />
            {record.scrub_nurse && <Fact label={t("ot.record.scrubNurse")} value={record.scrub_nurse} />}
            {record.circulating_nurse && (
              <Fact label={t("ot.record.circulatingNurse")} value={record.circulating_nurse} />
            )}
            {record.complications && <Fact wide label={t("ot.record.complications")} value={record.complications} />}
            <Fact wide label={t("ot.operativeNotes")} value={text(record.notes)} />
          </dl>

          <div className="rounded-md border border-border p-3 text-sm">
            <p className="font-semibold">{t("ot.col.whoSafety")}</p>
            <p className="mt-1 text-muted-foreground">
              {checklist?.verified_at
                ? t("ot.record.checklistBy", {
                    name: record.checklist_verified_by_name ?? t("ot.record.unknownStaff"),
                    when: at(checklist.verified_at),
                  })
                : t("ot.record.notRecorded")}
            </p>
            {checklist?.notes?.trim() && <p className="mt-1 whitespace-pre-wrap">{checklist.notes}</p>}
          </div>

          <p className="text-xs text-muted-foreground">
            {t("ot.record.savedBy", {
              name: record.recorded_by_name ?? t("ot.record.unknownStaff"),
              when: at(record.created_at),
            })}
          </p>
        </div>
      )}
    </Drawer>
  );
}
