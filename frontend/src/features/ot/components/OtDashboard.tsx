"use client";

import { useEffect, useMemo, useState } from "react";
import AddIcon from "@mui/icons-material/Add";
import CheckIcon from "@mui/icons-material/Check";
import FactCheckOutlinedIcon from "@mui/icons-material/FactCheckOutlined";
import PlayArrowIcon from "@mui/icons-material/PlayArrow";
import StopIcon from "@mui/icons-material/Stop";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Card from "@mui/material/Card";
import CardContent from "@mui/material/CardContent";
import Checkbox from "@mui/material/Checkbox";
import Chip from "@mui/material/Chip";
import Dialog from "@mui/material/Dialog";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import FormControlLabel from "@mui/material/FormControlLabel";
import MenuItem from "@mui/material/MenuItem";
import Tab from "@mui/material/Tab";
import Table from "@mui/material/Table";
import TableBody from "@mui/material/TableBody";
import TableCell from "@mui/material/TableCell";
import TableContainer from "@mui/material/TableContainer";
import TableHead from "@mui/material/TableHead";
import TableRow from "@mui/material/TableRow";
import Tabs from "@mui/material/Tabs";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";

import Alert from "@mui/material/Alert";

import { PageHeader } from "@/components/common/PageHeader";
import { PageShell } from "@/components/common/PageShell";
import { RefreshButton } from "@/components/common/RefreshButton";
import { toast } from "@/components/ui/toast";
import { api, getUserFacingError } from "@/lib/api";
import { localDateTimeNow } from "@/lib/dates";
import { formatAgeSexShort } from "@/lib/format-age";
import { useLocale } from "@/lib/i18n";

function istDateKey(iso: string | Date): string {
  const d = typeof iso === "string" ? new Date(iso) : iso;
  return d.toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
}

function formatSlotDateTime(startIso: string, endIso: string): string {
  const s = new Date(startIso);
  const e = new Date(endIso);
  const datePart = s.toLocaleDateString("en-IN", {
    day: "2-digit",
    month: "short",
    timeZone: "Asia/Kolkata",
  });
  const startTime = s.toLocaleTimeString("en-IN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: "Asia/Kolkata",
  });
  const endTime = e.toLocaleTimeString("en-IN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: "Asia/Kolkata",
  });
  return `${datePart}, ${startTime} – ${endTime}`;
}
import { getMe } from "@/features/session/api";
import type { AdmittableVisit } from "@/features/ipd/api/ipd";

import {
  cancelOtCase,
  completeOtCase,
  createOtSchedule,
  listOtSchedules,
  listOtSurgeons,
  startOtCase,
  updateWhoChecklist,
} from "../api";
import type { OtSchedule, OtSurgeon } from "../types";

type OtCandidate = AdmittableVisit & { admission_id?: string | null };

// Suggestions only: there is no approved procedure catalogue yet, so the name
// stays free text (QA 17 Oct 2026: "no option inside procedure name").
const COMMON_PROCEDURES = [
  "Appendectomy",
  "Laparoscopic cholecystectomy",
  "Inguinal hernia repair",
  "Caesarean section",
  "Dilatation and curettage",
  "Open reduction and internal fixation",
  "Incision and drainage",
  "Debridement",
  "Cataract extraction with IOL",
  "Tonsillectomy",
];

const hoursFromNow = (hours: number) => localDateTimeNow(new Date(Date.now() + hours * 3_600_000));

function emptySchedule() {
  return {
    theatre_number: "OT-1",
    // Local time. These were UTC (toISOString), so the default start read
    // 07:55 at 12:25 IST (QA 17 Oct 2026).
    scheduled_start: hoursFromNow(1),
    scheduled_end: hoursFromNow(2),
    procedure_name: "",
  };
}

/** Nothing clinical is pre-filled: a draft diagnosis or a pre-ticked safety
 *  check is a record nobody made. */
function emptyRecord(surgeonId: string, startedAt = "") {
  return {
    started_at: startedAt,
    ended_at: localDateTimeNow(),
    surgeon_user_id: surgeonId,
    pre_op_diagnosis: "",
    post_op_diagnosis: "",
    procedure_performed: "",
    anesthesia_type: "",
    sponge_needle_count_correct: false,
    recovery_status: "",
    notes: "",
  };
}

export function OtDashboard() {
  const { t } = useLocale();
  const [schedules, setSchedules] = useState<OtSchedule[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [me, setMe] = useState<{ id: string; full_name?: string | null } | null>(null);
  const [surgeons, setSurgeons] = useState<OtSurgeon[]>([]);
  const [patient, setPatient] = useState<OtCandidate | null>(null);
  const [patientQuery, setPatientQuery] = useState("");
  const [patientResults, setPatientResults] = useState<OtCandidate[] | null>(null);
  const [patientError, setPatientError] = useState<string | null>(null);
  const [scheduleError, setScheduleError] = useState<string | null>(null);
  const [completeError, setCompleteError] = useState<string | null>(null);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const [theatreTab, setTheatreTab] = useState<string>("ALL");
  const [dateFilter, setDateFilter] = useState<string>("");

  // Modals state
  const [scheduleModalOpen, setScheduleModalOpen] = useState(false);
  const [checklistModalOpen, setChecklistModalOpen] = useState(false);
  const [completeModalOpen, setCompleteModalOpen] = useState(false);
  const [cancelModalOpen, setCancelModalOpen] = useState(false);
  const [activeSchedule, setActiveSchedule] = useState<OtSchedule | null>(null);

  // Form states
  const [newSchedule, setNewSchedule] = useState(emptySchedule);

  const [checklist, setChecklist] = useState({ sign_in: false, time_out: false, sign_out: false, notes: "" });

  const [completeForm, setCompleteForm] = useState(() => emptyRecord(""));

  const [cancelReason, setCancelReason] = useState("");

  const loadSchedules = async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const data = await listOtSchedules();
      setSchedules(data);
      setNowMs(Date.now());
    } catch (err) {
      // This used to swap in three invented cases (fake patients, fake ids),
      // so a failed load looked like a working theatre list and every action
      // on it failed (QA 17 Oct 2026). A failure is shown as one.
      setSchedules([]);
      setLoadError(getUserFacingError(err, t("ot.errLoad")));
      return;
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadSchedules();
    getMe()
      .then((user) => setMe({ id: user.id, full_name: user.full_name }))
      .catch(() => setMe(null));
    listOtSurgeons()
      .then((rows) => setSurgeons(rows))
      .catch(() => setSurgeons([]));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- load once
  }, []);

  async function searchPatients() {
    if (patientQuery.trim().length < 2) {
      setPatientError(t("ot.searchMinChars"));
      return;
    }
    setPatientError(null);
    try {
      setPatientResults(await api<OtCandidate[]>(`/ot/candidate-visits?q=${encodeURIComponent(patientQuery.trim())}`));
    } catch (err) {
      setPatientResults(null);
      setPatientError(getUserFacingError(err, t("ot.errSearch")));
    }
  }

  function openScheduleDialog() {
    setNewSchedule(emptySchedule());
    setPatient(null);
    setPatientQuery("");
    setPatientResults(null);
    setPatientError(null);
    setScheduleError(null);
    setScheduleModalOpen(true);
  }

  const todayKey = istDateKey(new Date(nowMs));
  const totalScheduledCount = schedules.filter((s) => s.status === "scheduled").length;
  const scheduledTodayCount = schedules.filter(
    (s) => s.status === "scheduled" && istDateKey(s.scheduled_start) === todayKey,
  ).length;
  const overdueScheduledCount = schedules.filter(
    (s) => s.status === "scheduled" && new Date(s.scheduled_end).getTime() < nowMs,
  ).length;
  const overrunInProgressCount = schedules.filter(
    (s) => s.status === "in_progress" && new Date(s.scheduled_end).getTime() < nowMs,
  ).length;

  const filteredSchedules = useMemo(() => {
    return schedules.filter((s) => {
      if (theatreTab !== "ALL" && s.theatre_number !== theatreTab) return false;
      if (dateFilter && istDateKey(s.scheduled_start) !== dateFilter) return false;
      return true;
    });
  }, [schedules, theatreTab, dateFilter]);

  const handleCreateSchedule = async () => {
    if (!patient) {
      setScheduleError(t("ot.errPatientRequired"));
      return;
    }
    if (!newSchedule.procedure_name.trim()) {
      setScheduleError(t("ot.errProcedureRequired"));
      return;
    }
    if (!newSchedule.scheduled_start || !newSchedule.scheduled_end || newSchedule.scheduled_end <= newSchedule.scheduled_start) {
      setScheduleError(t("ot.errTimes"));
      return;
    }
    setScheduleError(null);
    try {
      await createOtSchedule({
        patient_id: patient.patient_id,
        visit_id: patient.visit_id,
        admission_id: patient.admission_id ?? undefined,
        theatre_number: newSchedule.theatre_number,
        procedure_name: newSchedule.procedure_name.trim(),
        scheduled_start: new Date(newSchedule.scheduled_start).toISOString(),
        scheduled_end: new Date(newSchedule.scheduled_end).toISOString(),
      });
      toast.success(t("ot.toast.scheduled"));
      setScheduleModalOpen(false);
      void loadSchedules();
    } catch (e: unknown) {
      setScheduleError(getUserFacingError(e, t("ot.toast.scheduleFailed")));
    }
  };

  const handleUpdateChecklist = async () => {
    if (!activeSchedule) return;
    try {
      await updateWhoChecklist(activeSchedule.id, {
        sign_in_confirmed: checklist.sign_in,
        time_out_confirmed: checklist.time_out,
        sign_out_confirmed: checklist.sign_out,
        notes: checklist.notes,
      });
      toast.success(t("ot.toast.checklistRecorded"));
      setChecklistModalOpen(false);
      void loadSchedules();
    } catch (e: unknown) {
      toast.error(e instanceof Error ? e.message : t("ot.toast.checklistFailed"));
    }
  };

  const handleStartCase = async (schedule: OtSchedule) => {
    try {
      await startOtCase(schedule.id);
      toast.success(t("ot.toast.started", { theatre: schedule.theatre_number }));
      void loadSchedules();
    } catch (e: unknown) {
      toast.error(getUserFacingError(e, t("ot.toast.startFailed")));
    }
  };

  const handleCompleteCase = async () => {
    if (!activeSchedule) return;
    if (!completeForm.started_at || !completeForm.surgeon_user_id || !completeForm.procedure_performed.trim()) {
      setCompleteError(t("ot.errRecordRequired"));
      return;
    }
    if (completeForm.ended_at && new Date(completeForm.ended_at) <= new Date(completeForm.started_at)) {
      setCompleteError("The surgery end time must be after the start time.");
      return;
    }
    if (new Date(completeForm.started_at).getTime() > Date.now() + 5 * 60_000) {
      setCompleteError(t("ot.errStartInFuture"));
      return;
    }
    if (completeForm.ended_at && new Date(completeForm.ended_at).getTime() > Date.now() + 5 * 60_000) {
      setCompleteError(t("ot.errEndInFuture"));
      return;
    }
    setCompleteError(null);
    try {
      await completeOtCase(activeSchedule.id, {
        started_at: new Date(completeForm.started_at).toISOString(),
        ended_at: completeForm.ended_at ? new Date(completeForm.ended_at).toISOString() : undefined,
        surgeon_user_id: completeForm.surgeon_user_id,
        pre_op_diagnosis: completeForm.pre_op_diagnosis,
        post_op_diagnosis: completeForm.post_op_diagnosis,
        procedure_performed: completeForm.procedure_performed,
        anesthesia_type: completeForm.anesthesia_type,
        sponge_needle_count_correct: completeForm.sponge_needle_count_correct,
        recovery_status: completeForm.recovery_status,
        notes: completeForm.notes,
      });
      toast.success(t("ot.toast.completed"));
      setCompleteModalOpen(false);
      void loadSchedules();
    } catch (e: unknown) {
      setCompleteError(getUserFacingError(e, t("ot.toast.completeFailed")));
    }
  };

  const handleCancelCase = async () => {
    if (!activeSchedule) return;
    if (!cancelReason.trim()) {
      setCancelError(t("ot.errCancelReasonRequired"));
      return;
    }
    setCancelError(null);
    try {
      await cancelOtCase(activeSchedule.id, cancelReason.trim());
      toast.success(t("ot.toast.cancelled"));
      setCancelReason("");
      setCancelModalOpen(false);
      void loadSchedules();
    } catch (e: unknown) {
      const msg = getUserFacingError(e, t("ot.toast.cancelFailed"));
      setCancelError(msg);
      toast.error(msg);
    }
  };

  return (
    <PageShell>
      <PageHeader
        title={t("ot.title")}
        subtitle={t("ot.subtitle")}
        actions={
          <>
            <RefreshButton onClick={() => void loadSchedules()} loading={loading} />
            <Button
              variant="contained"
              startIcon={<AddIcon />}
              onClick={openScheduleDialog}
              sx={{ height: 36, textTransform: "none", fontWeight: 600, borderRadius: "6px" }}
            >
              {t("ot.scheduleSurgery")}
            </Button>
          </>
        }
      />

      {/* Metrics Summary Strip */}
      <Box
        sx={{
          display: "grid",
          gridTemplateColumns: { xs: "1fr 1fr", sm: "repeat(4, 1fr)" },
          gap: 2,
          mb: 3,
        }}
      >
        <Card variant="outlined" sx={{ borderRadius: 2 }}>
          <CardContent sx={{ p: 2, "&:last-child": { pb: 2 } }}>
            <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 700 }}>
              {t("ot.metric.scheduledToday")}
            </Typography>
            <Typography variant="h4" sx={{ fontWeight: 800, mt: 0.5, color: "#1565c0" }}>
              {scheduledTodayCount}
            </Typography>
            {totalScheduledCount !== scheduledTodayCount && (
              <Typography variant="caption" color="text.secondary" sx={{ display: "block", mt: 0.25 }}>
                {t("ot.metric.totalScheduledHint", { count: totalScheduledCount })}
              </Typography>
            )}
          </CardContent>
        </Card>

        <Card variant="outlined" sx={{ borderRadius: 2 }}>
          <CardContent sx={{ p: 2, "&:last-child": { pb: 2 } }}>
            <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 700 }}>
              {t("ot.metric.inProgress")}
            </Typography>
            <Typography variant="h4" sx={{ fontWeight: 800, mt: 0.5, color: "#e65100" }}>
              {schedules.filter((s) => s.status === "in_progress").length}
            </Typography>
          </CardContent>
        </Card>

        <Card variant="outlined" sx={{ borderRadius: 2 }}>
          <CardContent sx={{ p: 2, "&:last-child": { pb: 2 } }}>
            <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 700 }}>
              {t("ot.metric.whoVerified")}
            </Typography>
            <Typography variant="h4" sx={{ fontWeight: 800, mt: 0.5, color: "#2e7d32" }}>
              {schedules.filter((s) => s.surgical_safety_confirmed && s.status !== "cancelled").length}
            </Typography>
          </CardContent>
        </Card>

        <Card variant="outlined" sx={{ borderRadius: 2 }}>
          <CardContent sx={{ p: 2, "&:last-child": { pb: 2 } }}>
            <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 700 }}>
              {t("ot.metric.completed")}
            </Typography>
            <Typography variant="h4" sx={{ fontWeight: 800, mt: 0.5, color: "text.primary" }}>
              {schedules.filter((s) => s.status === "completed").length}
            </Typography>
          </CardContent>
        </Card>
      </Box>

      {loadError && (
        <Alert
          severity="error"
          sx={{ mb: 2 }}
          action={<Button color="inherit" size="small" onClick={() => void loadSchedules()}>{t("common.retry")}</Button>}
        >
          {loadError}
        </Alert>
      )}

      {(overdueScheduledCount > 0 || overrunInProgressCount > 0) && (
        <Alert severity="warning" sx={{ mb: 2 }}>
          {t("ot.staleBanner", {
            overdue: overdueScheduledCount,
            overrun: overrunInProgressCount,
          })}
        </Alert>
      )}

      {/* Theatre Selection Tabs & Date Filter */}
      <Box
        sx={{
          borderBottom: 1,
          borderColor: "divider",
          mb: 2,
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 1.5,
        }}
      >
        <Tabs value={theatreTab} onChange={(_, v) => setTheatreTab(v)}>
          <Tab label={t("ot.tab.allTheatres")} value="ALL" sx={{ fontWeight: 700 }} />
          <Tab label={t("ot.tab.ot1Main")} value="OT-1" sx={{ fontWeight: 700 }} />
          <Tab label={t("ot.tab.ot2Ortho")} value="OT-2" sx={{ fontWeight: 700 }} />
          <Tab label={t("ot.tab.minorOt")} value="Minor-OT" sx={{ fontWeight: 700 }} />
        </Tabs>
        <Box sx={{ display: "flex", alignItems: "center", gap: 1, pb: 0.5 }}>
          <TextField
            type="date"
            size="small"
            label={t("ot.filterDate")}
            value={dateFilter}
            onChange={(e) => setDateFilter(e.target.value)}
            slotProps={{ inputLabel: { shrink: true } }}
          />
          <Button
            size="small"
            variant={dateFilter === todayKey ? "contained" : "outlined"}
            onClick={() => setDateFilter(dateFilter === todayKey ? "" : todayKey)}
          >
            {t("common.today")}
          </Button>
          {dateFilter && (
            <Button size="small" onClick={() => setDateFilter("")}>
              {t("common.all")}
            </Button>
          )}
        </Box>
      </Box>

      {/* Schedules Table */}
      <TableContainer component={Card} variant="outlined" sx={{ borderRadius: 2 }}>
        <Table>
          <TableHead sx={{ bgcolor: "action.hover" }}>
            <TableRow>
              <TableCell sx={{ fontWeight: 700 }}>{t("ot.col.theatreTime")}</TableCell>
              <TableCell sx={{ fontWeight: 700 }}>{t("ot.col.patient")}</TableCell>
              <TableCell sx={{ fontWeight: 700 }}>{t("ot.col.procedure")}</TableCell>
              <TableCell sx={{ fontWeight: 700 }}>{t("ot.col.whoSafety")}</TableCell>
              <TableCell sx={{ fontWeight: 700 }}>{t("ot.col.status")}</TableCell>
              <TableCell align="right" sx={{ fontWeight: 700 }}>{t("ot.col.actions")}</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {!loading && !loadError && filteredSchedules.length === 0 && (
              <TableRow>
                <TableCell colSpan={6} align="center" sx={{ py: 4, color: "text.secondary" }}>
                  {t("ot.emptyList")}
                </TableCell>
              </TableRow>
            )}
            {filteredSchedules.map((sch) => {
              const slotLabel = formatSlotDateTime(sch.scheduled_start, sch.scheduled_end);
              const isFrozen = sch.status === "cancelled" || sch.status === "completed";
              const isPastSlot = new Date(sch.scheduled_end).getTime() < nowMs;
              const isOverdue = sch.status === "scheduled" && isPastSlot;
              const isOverrun = sch.status === "in_progress" && isPastSlot;
              const phasesDone =
                Number(Boolean(sch.pre_op_checklist?.sign_in)) +
                Number(Boolean(sch.pre_op_checklist?.time_out)) +
                Number(Boolean(sch.pre_op_checklist?.sign_out));
              const defaultSurgeonId =
                me?.id && surgeons.some((doc) => doc.id === me.id) ? me.id : "";

              return (
                <TableRow key={sch.id} hover>
                  <TableCell>
                    <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{sch.theatre_number}</Typography>
                    <Typography variant="caption" color="text.secondary">{slotLabel}</Typography>
                  </TableCell>

                  <TableCell>
                    <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{sch.patient_name || "—"}</Typography>
                    <Typography variant="caption" color="text.secondary">{sch.patient_uhid || "—"}</Typography>
                  </TableCell>

                  <TableCell>
                    <Typography variant="body2" sx={{ fontWeight: 600 }}>{sch.procedure_name}</Typography>
                  </TableCell>

                  <TableCell>
                    {sch.status === "cancelled" ? (
                      <Chip
                        label={t("ot.status.cancelled")}
                        size="small"
                        color="default"
                        variant="outlined"
                        sx={{ fontWeight: 600 }}
                      />
                    ) : sch.surgical_safety_confirmed || phasesDone === 3 ? (
                      <Chip
                        icon={<CheckIcon fontSize="small" />}
                        label={t("ot.checklist.verified")}
                        size="small"
                        color="success"
                        sx={{ fontWeight: 700 }}
                      />
                    ) : phasesDone === 2 ? (
                      <Chip
                        label={t("ot.checklist.twoOfThree")}
                        size="small"
                        color="info"
                        variant="outlined"
                        sx={{ fontWeight: 700 }}
                      />
                    ) : phasesDone === 1 ? (
                      <Chip
                        label={t("ot.checklist.oneOfThree")}
                        size="small"
                        color="warning"
                        variant="outlined"
                        sx={{ fontWeight: 700 }}
                      />
                    ) : (
                      <Chip
                        label={t("ot.checklist.zeroOfThree")}
                        size="small"
                        color="warning"
                        variant="outlined"
                        sx={{ fontWeight: 700 }}
                      />
                    )}
                  </TableCell>

                  <TableCell>
                    <Box sx={{ display: "flex", flexWrap: "wrap", gap: 0.5, alignItems: "center" }}>
                      {sch.status === "in_progress" && <Chip label={t("ot.status.inProgress")} size="small" color="warning" sx={{ fontWeight: 700 }} />}
                      {sch.status === "scheduled" && <Chip label={t("ot.status.scheduled")} size="small" color="info" sx={{ fontWeight: 700 }} />}
                      {sch.status === "completed" && <Chip label={t("ot.status.completed")} size="small" color="success" sx={{ fontWeight: 700 }} />}
                      {sch.status === "cancelled" && <Chip label={t("ot.status.cancelled")} size="small" color="default" sx={{ fontWeight: 700 }} />}
                      {isOverdue && <Chip label={t("ot.status.overdue")} size="small" color="error" variant="outlined" sx={{ fontWeight: 700 }} />}
                      {isOverrun && <Chip label={t("ot.status.overrun")} size="small" color="error" variant="outlined" sx={{ fontWeight: 700 }} />}
                    </Box>
                  </TableCell>

                  <TableCell align="right">
                    <Box sx={{ display: "flex", gap: 1, justifyContent: "flex-end" }}>
                      <Button
                        size="small"
                        variant="outlined"
                        startIcon={<FactCheckOutlinedIcon />}
                        disabled={isFrozen}
                        onClick={() => {
                          setActiveSchedule(sch);
                          setChecklist({
                            sign_in: Boolean(sch.pre_op_checklist?.sign_in),
                            time_out: Boolean(sch.pre_op_checklist?.time_out),
                            sign_out: Boolean(sch.pre_op_checklist?.sign_out),
                            notes: String(sch.pre_op_checklist?.notes ?? ""),
                          });
                          setChecklistModalOpen(true);
                        }}
                      >
                        {t("ot.action.whoChecklist")}
                      </Button>

                      {sch.status === "scheduled" && (
                        <Button
                          size="small"
                          variant="contained"
                          color="warning"
                          startIcon={<PlayArrowIcon />}
                          onClick={() => handleStartCase(sch)}
                        >
                          {t("ot.action.start")}
                        </Button>
                      )}

                      {sch.status === "in_progress" && (
                        <Button
                          size="small"
                          variant="contained"
                          color="success"
                          startIcon={<StopIcon />}
                          onClick={() => {
                            setActiveSchedule(sch);
                            const startIso = sch.actual_started_at ?? sch.scheduled_start;
                            const prefillStart = startIso ? localDateTimeNow(new Date(startIso)) : "";
                            setCompleteForm(emptyRecord(defaultSurgeonId, prefillStart));
                            setCompleteError(null);
                            setCompleteModalOpen(true);
                          }}
                        >
                          {t("ot.action.complete")}
                        </Button>
                      )}

                      {!isFrozen && (
                        <Button
                          size="small"
                          color="error"
                          onClick={() => {
                            setActiveSchedule(sch);
                            setCancelReason("");
                            setCancelError(null);
                            setCancelModalOpen(true);
                          }}
                        >
                          {t("ot.action.cancel")}
                        </Button>
                      )}
                    </Box>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </TableContainer>

      {/* Schedule Surgery Dialog */}
      <Dialog open={scheduleModalOpen} onClose={() => setScheduleModalOpen(false)} maxWidth="sm" fullWidth>
        <DialogTitle sx={{ fontWeight: 800 }}>{t("ot.scheduleDialogTitle")}</DialogTitle>
        <DialogContent sx={{ display: "flex", flexDirection: "column", gap: 2, pt: 1 }}>
          {scheduleError && <Alert severity="error">{scheduleError}</Alert>}
          {patient ? (
            <Box sx={{ p: 1.5, border: 1, borderColor: "primary.light", borderRadius: 1.5, display: "flex", justifyContent: "space-between", gap: 1 }}>
              <Box>
                <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{patient.patient_name}</Typography>
                <Typography variant="caption" color="text.secondary">
                  {[patient.patient_identifier, formatAgeSexShort(patient.patient_age, patient.patient_sex ?? "unknown"), patient.visit_number]
                    .filter(Boolean)
                    .join(" · ")}
                  {patient.admission_id ? ` · ${t("ot.admitted")}` : ""}
                </Typography>
              </Box>
              <Button size="small" onClick={() => setPatient(null)}>{t("common.changePatient")}</Button>
            </Box>
          ) : (
            <Box sx={{ display: "flex", flexDirection: "column", gap: 1 }}>
              <Box sx={{ display: "flex", gap: 1 }}>
                <TextField
                  label={t("ot.patientSearchLabel")}
                  placeholder={t("ot.patientSearchPlaceholder")}
                  value={patientQuery}
                  onChange={(e) => setPatientQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void searchPatients();
                    }
                  }}
                  error={Boolean(patientError) || Boolean(scheduleError && !patient)}
                  helperText={patientError ?? undefined}
                  fullWidth
                  size="small"
                />
                <Button variant="outlined" onClick={() => void searchPatients()}>{t("common.search")}</Button>
              </Box>
              {patientResults && patientResults.length === 0 && (
                <Typography variant="caption" color="text.secondary">{t("ot.noCandidates")}</Typography>
              )}
              {(patientResults ?? []).map((row) => (
                <Button
                  key={row.visit_id}
                  variant="text"
                  sx={{ justifyContent: "flex-start", textTransform: "none" }}
                  onClick={() => {
                    setPatient(row);
                    setPatientResults(null);
                  }}
                >
                  {row.patient_name} · {[row.patient_identifier, row.visit_number].filter(Boolean).join(" · ")}
                </Button>
              ))}
            </Box>
          )}
          <TextField
            label={t("ot.theatreRoom")}
            select
            value={newSchedule.theatre_number}
            onChange={(e) => setNewSchedule({ ...newSchedule, theatre_number: e.target.value })}
            fullWidth
          >
            <MenuItem value="OT-1">{t("ot.tab.ot1Main")}</MenuItem>
            <MenuItem value="OT-2">{t("ot.tab.ot2Ortho")}</MenuItem>
            <MenuItem value="Minor-OT">{t("ot.tab.minorOt")}</MenuItem>
          </TextField>

          <TextField
            label={t("ot.procedureName")}
            value={newSchedule.procedure_name}
            onChange={(e) => setNewSchedule({ ...newSchedule, procedure_name: e.target.value })}
            slotProps={{ htmlInput: { list: "ot-procedure-suggestions" } }}
            required
            error={Boolean(scheduleError && !newSchedule.procedure_name.trim())}
            fullWidth
          />
          <datalist id="ot-procedure-suggestions">
            {COMMON_PROCEDURES.map((name) => <option key={name} value={name} />)}
          </datalist>

          <TextField
            label={t("ot.scheduledStart")}
            type="datetime-local"
            value={newSchedule.scheduled_start}
            onChange={(e) => setNewSchedule({ ...newSchedule, scheduled_start: e.target.value })}
            fullWidth
          />

          <TextField
            label={t("ot.scheduledEnd")}
            type="datetime-local"
            value={newSchedule.scheduled_end}
            onChange={(e) => setNewSchedule({ ...newSchedule, scheduled_end: e.target.value })}
            fullWidth
          />
        </DialogContent>
        <DialogActions sx={{ p: 2 }}>
          <Button onClick={() => setScheduleModalOpen(false)}>{t("common.cancel")}</Button>
          <Button variant="contained" onClick={handleCreateSchedule} sx={{ fontWeight: 700 }}>
            {t("ot.confirmBooking")}
          </Button>
        </DialogActions>
      </Dialog>

      {/* WHO Surgical Safety Checklist Modal */}
      <Dialog open={checklistModalOpen} onClose={() => setChecklistModalOpen(false)} maxWidth="sm" fullWidth>
        <DialogTitle sx={{ fontWeight: 800 }}>
          {t("ot.checklist.modalTitle")}
        </DialogTitle>
        <DialogContent sx={{ display: "flex", flexDirection: "column", gap: 2, pt: 1 }}>
          <Typography variant="body2" color="text.secondary">
            {t("ot.checklist.caseLabel", {
              procedure: activeSchedule?.procedure_name ?? "",
              theatre: activeSchedule?.theatre_number ?? "",
            })}
          </Typography>

          <Box sx={{ p: 1.5, bgcolor: "#e3f2fd", borderRadius: 1.5, border: "1px solid #bbdefb" }}>
            <FormControlLabel
              control={
                <Checkbox
                  checked={checklist.sign_in}
                  onChange={(e) =>
                    setChecklist({
                      ...checklist,
                      sign_in: e.target.checked,
                      time_out: e.target.checked ? checklist.time_out : false,
                      sign_out: e.target.checked ? checklist.sign_out : false,
                    })
                  }
                />
              }
              label={
                <Box>
                  <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{t("ot.ui.1SignInBeforeInductionOf")}</Typography>
                  <Typography variant="caption" color="text.secondary">{t("ot.ui.patientIdentitySiteProcedureConfirmedConsent")}</Typography>
                </Box>
              }
            />
          </Box>

          <Box sx={{ p: 1.5, bgcolor: "#fff3e0", borderRadius: 1.5, border: "1px solid #ffe0b2", opacity: checklist.sign_in ? 1 : 0.6 }}>
            <FormControlLabel
              control={
                <Checkbox
                  checked={checklist.time_out}
                  disabled={!checklist.sign_in}
                  onChange={(e) =>
                    setChecklist({
                      ...checklist,
                      time_out: e.target.checked,
                      sign_out: e.target.checked ? checklist.sign_out : false,
                    })
                  }
                />
              }
              label={
                <Box>
                  <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{t("ot.ui.2TimeOutBeforeSkinIncision")}</Typography>
                  <Typography variant="caption" color="text.secondary">{t("ot.ui.allTeamMembersIntroducedSurgeonAnesthetist")}</Typography>
                </Box>
              }
            />
          </Box>

          <Box sx={{ p: 1.5, bgcolor: "#e8f5e9", borderRadius: 1.5, border: "1px solid #c8e6c9", opacity: checklist.time_out && activeSchedule?.status === "in_progress" ? 1 : 0.6 }}>
            <FormControlLabel
              control={
                <Checkbox
                  checked={checklist.sign_out}
                  disabled={!checklist.time_out || activeSchedule?.status !== "in_progress"}
                  onChange={(e) => setChecklist({ ...checklist, sign_out: e.target.checked })}
                />
              }
              label={
                <Box>
                  <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{t("ot.ui.3SignOutBeforePatientLeaves")}</Typography>
                  <Typography variant="caption" color="text.secondary">
                    {activeSchedule?.status !== "in_progress"
                      ? t("ot.checklist.signOutRequiresInProgress")
                      : t("ot.ui.nameOfProcedureRecordedSpongeAnd")}
                  </Typography>
                </Box>
              }
            />
          </Box>

          <TextField
            label={t("ot.checklist.notesLabel")}
            multiline
            rows={2}
            value={checklist.notes}
            onChange={(e) => setChecklist({ ...checklist, notes: e.target.value })}
            fullWidth
          />
        </DialogContent>
        <DialogActions sx={{ p: 2 }}>
          <Button onClick={() => setChecklistModalOpen(false)}>{t("common.cancel")}</Button>
          <Button variant="contained" color="success" onClick={handleUpdateChecklist} sx={{ fontWeight: 700 }}>
            {t("ot.checklist.signAndVerify")}
          </Button>
        </DialogActions>
      </Dialog>

      {/* Operative Record & Completion Modal */}
      <Dialog open={completeModalOpen} onClose={() => setCompleteModalOpen(false)} maxWidth="md" fullWidth>
        <DialogTitle sx={{ fontWeight: 800 }}>{t("ot.completeDialogTitle")}</DialogTitle>
        <DialogContent sx={{ display: "flex", flexDirection: "column", gap: 2, pt: 1 }}>
          {completeError && <Alert severity="error">{completeError}</Alert>}
          <Typography variant="body2" color="text.secondary">
            {activeSchedule?.patient_name} · {activeSchedule?.procedure_name} ({activeSchedule?.theatre_number})
          </Typography>
          <Box sx={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 2 }}>
            <TextField
              label={t("ot.startedAt")}
              type="datetime-local"
              value={completeForm.started_at}
              onChange={(e) => setCompleteForm({ ...completeForm, started_at: e.target.value })}
              slotProps={{ inputLabel: { shrink: true } }}
              required
              error={Boolean(completeError && !completeForm.started_at)}
              fullWidth
            />
            <TextField
              label={t("ot.endedAt")}
              type="datetime-local"
              value={completeForm.ended_at}
              onChange={(e) => setCompleteForm({ ...completeForm, ended_at: e.target.value })}
              slotProps={{ inputLabel: { shrink: true } }}
              fullWidth
            />
          </Box>
          <TextField
            select
            required
            label={t("ot.operatingSurgeon")}
            value={completeForm.surgeon_user_id}
            onChange={(e) => setCompleteForm({ ...completeForm, surgeon_user_id: e.target.value })}
            error={Boolean(completeError && !completeForm.surgeon_user_id)}
            helperText={
              surgeons.length === 0
                ? t("ot.noSurgeonsAvailable")
                : t("ot.operatingSurgeonHelper")
            }
            fullWidth
          >
            <MenuItem value="" disabled>
              <em>{t("ot.selectOperatingSurgeon")}</em>
            </MenuItem>
            {surgeons.map((doc) => (
              <MenuItem key={doc.id} value={doc.id}>
                {doc.department_name ? `${doc.full_name} — ${doc.department_name}` : doc.full_name}
              </MenuItem>
            ))}
          </TextField>

          <Box sx={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 2 }}>
            <TextField
              label={t("ot.preOpDiagnosis")}
              value={completeForm.pre_op_diagnosis}
              onChange={(e) => setCompleteForm({ ...completeForm, pre_op_diagnosis: e.target.value })}
              fullWidth
            />
            <TextField
              label={t("ot.postOpDiagnosis")}
              value={completeForm.post_op_diagnosis}
              onChange={(e) => setCompleteForm({ ...completeForm, post_op_diagnosis: e.target.value })}
              fullWidth
            />
          </Box>

          <TextField
            label={t("ot.procedurePerformed")}
            required
            error={Boolean(completeError && !completeForm.procedure_performed.trim())}
            value={completeForm.procedure_performed}
            onChange={(e) => setCompleteForm({ ...completeForm, procedure_performed: e.target.value })}
            fullWidth
          />

          <Box sx={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 2 }}>
            <TextField
              label={t("ot.anaesthesiaType")}
              value={completeForm.anesthesia_type}
              onChange={(e) => setCompleteForm({ ...completeForm, anesthesia_type: e.target.value })}
              fullWidth
              slotProps={{ htmlInput: { maxLength: 50 } }}
            />
            <TextField
              label={t("ot.recoveryStatus")}
              value={completeForm.recovery_status}
              onChange={(e) => setCompleteForm({ ...completeForm, recovery_status: e.target.value })}
              fullWidth
              slotProps={{ htmlInput: { maxLength: 50 } }}
            />
          </Box>

          <Box sx={{ p: 1.5, bgcolor: "#e8f5e9", borderRadius: 1.5, border: "1px solid #c8e6c9" }}>
            <FormControlLabel
              control={
                <Checkbox
                  checked={completeForm.sponge_needle_count_correct}
                  onChange={(e) => setCompleteForm({ ...completeForm, sponge_needle_count_correct: e.target.checked })}
                />
              }
              label={
                <Typography variant="subtitle2" sx={{ fontWeight: 700, color: "#2e7d32" }}>
                  {t("ot.countsCorrect")}
                </Typography>
              }
            />
          </Box>

          <TextField
            label={t("ot.operativeNotes")}
            multiline
            rows={3}
            value={completeForm.notes}
            onChange={(e) => setCompleteForm({ ...completeForm, notes: e.target.value })}
            fullWidth
          />
        </DialogContent>
        <DialogActions sx={{ p: 2 }}>
          <Button onClick={() => setCompleteModalOpen(false)}>{t("common.cancel")}</Button>
          <Button variant="contained" color="success" onClick={handleCompleteCase} sx={{ fontWeight: 700 }}>
            {t("ot.saveRecord")}
          </Button>
        </DialogActions>
      </Dialog>

      {/* Cancel Case Dialog */}
      <Dialog open={cancelModalOpen} onClose={() => setCancelModalOpen(false)} maxWidth="xs" fullWidth>
        <DialogTitle sx={{ fontWeight: 800 }}>{t("ot.cancelDialogTitle")}</DialogTitle>
        <DialogContent sx={{ display: "flex", flexDirection: "column", gap: 2, pt: 1 }}>
          {cancelError && <Alert severity="error">{cancelError}</Alert>}
          <TextField
            label={t("ot.cancelReason")}
            multiline
            rows={3}
            placeholder={t("ot.cancelReasonPlaceholder")}
            value={cancelReason}
            onChange={(e) => {
              setCancelReason(e.target.value);
              if (cancelError) setCancelError(null);
            }}
            error={Boolean(cancelError)}
            helperText={cancelError ?? undefined}
            fullWidth
            required
          />
        </DialogContent>
        <DialogActions sx={{ p: 2 }}>
          <Button onClick={() => setCancelModalOpen(false)}>{t("common.back")}</Button>
          <Button
            variant="contained"
            color="error"
            onClick={handleCancelCase}
            disabled={!cancelReason.trim()}
            sx={{ fontWeight: 700 }}
          >
            {t("ot.confirmCancellation")}
          </Button>
        </DialogActions>
      </Dialog>
    </PageShell>
  );
}
