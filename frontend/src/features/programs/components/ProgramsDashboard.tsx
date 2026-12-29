"use client";

import { useEffect, useState } from "react";
import AddIcon from "@mui/icons-material/Add";
import EventNoteIcon from "@mui/icons-material/EventNote";
import HistoryIcon from "@mui/icons-material/History";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Card from "@mui/material/Card";
import CardContent from "@mui/material/CardContent";
import Chip from "@mui/material/Chip";
import Dialog from "@mui/material/Dialog";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import MenuItem from "@mui/material/MenuItem";
import Table from "@mui/material/Table";
import TableBody from "@mui/material/TableBody";
import TableCell from "@mui/material/TableCell";
import TableContainer from "@mui/material/TableContainer";
import TableHead from "@mui/material/TableHead";
import TableRow from "@mui/material/TableRow";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";

import Alert from "@mui/material/Alert";

import { PageHeader } from "@/components/common/PageHeader";
import { PageShell } from "@/components/common/PageShell";
import { RefreshButton } from "@/components/common/RefreshButton";
import { toast } from "@/components/ui/toast";
import { api, getUserFacingError } from "@/lib/api";
import { formatDate, localToday } from "@/lib/dates";
import { formatAgeSexShort } from "@/lib/format-age";
import { useLocale, type MessageKey } from "@/lib/i18n";

interface CandidatePatient {
  patient_id: string;
  patient_name: string;
  patient_identifier: string | null;
  patient_age: number | null;
  patient_sex: string | null;
}

/** Nothing clinical pre-filled: these held an HbA1c, a blood pressure, a
 *  weight and a medication note that nobody had measured (QA 17 Oct 2026). */
const emptyVisit = () => ({
  scheduled_date: localToday(),
  hba1c: "",
  bp_systolic: "",
  bp_diastolic: "",
  weight_kg: "",
  clinical_summary: "",
});

const COHORTS: { label: MessageKey; code: string | null; color: string }[] = [
  { label: "programs.metric.active", code: null, color: "#2e7d32" },
  { label: "programs.metric.diabetes", code: "DIABETES_T2", color: "#1565c0" },
  { label: "programs.metric.hypertension", code: "HYPERTENSION", color: "#e65100" },
  { label: "programs.metric.anc", code: "ANC_MATERNAL", color: "#8e24aa" },
  { label: "programs.metric.ckd", code: "CKD_RENAL", color: "#00695c" },
];

/** Stored metric names, and the words and unit a reader expects. */
const METRIC_LABELS: Record<string, { label: MessageKey; unit?: string }> = {
  hba1c: { label: "programs.metricName.hba1c", unit: "%" },
  target_hba1c: { label: "programs.metricName.hba1c", unit: "%" },
  bp: { label: "programs.metricName.bp", unit: "mmHg" },
  target_bp: { label: "programs.metricName.bp", unit: "mmHg" },
  weight_kg: { label: "programs.metricName.weight", unit: "kg" },
};

function metricText(name: string, value: unknown, t: (key: MessageKey) => string): string {
  const known = METRIC_LABELS[name];
  const text = String(value);
  if (!known) return `${name.replaceAll("_", " ")}: ${text}`;
  // Targets are free text and often carry their own unit ("< 7.0%").
  const unit = known.unit && /^[\d./]+$/.test(text) ? ` ${known.unit}` : "";
  return `${t(known.label)}: ${text}${unit}`;
}

import {
  enrolPatient,
  exitEnrolment,
  getEnrolmentTimeline,
  listCarePrograms,
  listEnrolments,
  recordProgramVisit,
} from "../api";
import type { CareProgram, ProgramEnrolment, ProgramTimeline } from "../types";

export function ProgramsDashboard() {
  const { t, locale } = useLocale();
  const [programs, setPrograms] = useState<CareProgram[]>([]);
  const [enrolments, setEnrolments] = useState<ProgramEnrolment[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [enrolPatientChoice, setEnrolPatientChoice] = useState<CandidatePatient | null>(null);
  const [patientQuery, setPatientQuery] = useState("");
  const [patientResults, setPatientResults] = useState<CandidatePatient[] | null>(null);
  const [patientError, setPatientError] = useState<string | null>(null);
  const [enrolError, setEnrolError] = useState<string | null>(null);
  const [visitError, setVisitError] = useState<string | null>(null);
  const [timelineError, setTimelineError] = useState<string | null>(null);

  // Modals
  const [enrolModalOpen, setEnrolModalOpen] = useState(false);
  const [visitModalOpen, setVisitModalOpen] = useState(false);
  const [timelineModalOpen, setTimelineModalOpen] = useState(false);
  const [exitModalOpen, setExitModalOpen] = useState(false);

  const [activeEnrolment, setActiveEnrolment] = useState<ProgramEnrolment | null>(null);
  const [activeTimeline, setActiveTimeline] = useState<ProgramTimeline | null>(null);

  // Form states
  const [enrolForm, setEnrolForm] = useState({ program_code: "", target_hba1c: "", target_bp: "" });

  const [visitForm, setVisitForm] = useState(emptyVisit);

  const [exitReason, setExitReason] = useState("");
  const [exitError, setExitError] = useState<string | null>(null);
  const [exiting, setExiting] = useState(false);

  const loadData = async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [progs, enrs] = await Promise.all([listCarePrograms(), listEnrolments()]);
      setPrograms(progs);
      setEnrolments(enrs);
    } catch (err) {
      // Invented programmes and patients used to stand in for a failed load,
      // so Confirm Enrolment failed against records that did not exist.
      setPrograms([]);
      setEnrolments([]);
      setLoadError(getUserFacingError(err, t("programs.errLoad")));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadData();
  }, []);

  async function searchPatients() {
    if (patientQuery.trim().length < 2) {
      setPatientError(t("programs.searchMinChars"));
      return;
    }
    setPatientError(null);
    try {
      setPatientResults(await api<CandidatePatient[]>(`/programs/candidate-patients?q=${encodeURIComponent(patientQuery.trim())}`));
    } catch (err) {
      setPatientResults(null);
      setPatientError(getUserFacingError(err, t("programs.errSearch")));
    }
  }

  function openEnrolDialog() {
    setEnrolForm({ program_code: "", target_hba1c: "", target_bp: "" });
    setEnrolPatientChoice(null);
    setPatientQuery("");
    setPatientResults(null);
    setPatientError(null);
    setEnrolError(null);
    setEnrolModalOpen(true);
  }

  const handleEnrol = async () => {
    if (!enrolPatientChoice) {
      setEnrolError(t("programs.errPatientRequired"));
      return;
    }
    if (!enrolForm.program_code) {
      setEnrolError(t("programs.errProgramRequired"));
      return;
    }
    setEnrolError(null);
    try {
      await enrolPatient({
        patient_id: enrolPatientChoice.patient_id,
        program_code: enrolForm.program_code,
        target_outcomes: Object.fromEntries(
          Object.entries({ target_hba1c: enrolForm.target_hba1c.trim(), target_bp: enrolForm.target_bp.trim() }).filter(([, v]) => v),
        ),
      });
      toast.success(t("programs.toast.enrolled"));
      setEnrolModalOpen(false);
      void loadData();
    } catch (e: unknown) {
      setEnrolError(getUserFacingError(e, t("programs.toast.enrolFailed")));
    }
  };

  const handleRecordVisit = async () => {
    if (!activeEnrolment) return;
    setVisitError(null);

    const today = localToday();
    if (!visitForm.scheduled_date) {
      setVisitError(t("programs.errVisitDateRequired"));
      return;
    }
    if (visitForm.scheduled_date > today) {
      setVisitError(t("programs.errVisitDateFuture"));
      return;
    }
    if (visitForm.scheduled_date < activeEnrolment.enrolment_date) {
      setVisitError(t("programs.errVisitBeforeEnrolment", { date: formatDate(activeEnrolment.enrolment_date, locale) }));
      return;
    }
    if (![visitForm.hba1c, visitForm.bp_systolic, visitForm.bp_diastolic, visitForm.weight_kg, visitForm.clinical_summary].some((v) => v.trim())) {
      setVisitError(t("programs.errVisitEmpty"));
      return;
    }

    const hba1cRaw = visitForm.hba1c.trim();
    if (hba1cRaw) {
      const val = Number(hba1cRaw);
      if (!Number.isFinite(val) || val < 2 || val > 25) {
        setVisitError(t("programs.errInvalidHba1c"));
        return;
      }
    }

    const sysRaw = visitForm.bp_systolic.trim();
    const diaRaw = visitForm.bp_diastolic.trim();
    if (sysRaw || diaRaw) {
      if (!sysRaw || !diaRaw) {
        setVisitError(t("programs.errBpBothRequired"));
        return;
      }
      const sys = Number(sysRaw);
      const dia = Number(diaRaw);
      if (!Number.isFinite(sys) || sys < 40 || sys > 300 || !Number.isFinite(dia) || dia < 20 || dia > 200 || sys <= dia) {
        setVisitError(t("programs.errInvalidBp"));
        return;
      }
    }

    const weightRaw = visitForm.weight_kg.trim();
    if (weightRaw) {
      const w = Number(weightRaw);
      if (!Number.isFinite(w) || w < 0.5 || w > 500) {
        setVisitError(t("programs.errInvalidWeight"));
        return;
      }
    }

    try {
      await recordProgramVisit(activeEnrolment.id, {
        scheduled_date: visitForm.scheduled_date,
        completed_date: visitForm.scheduled_date,
        metrics: Object.fromEntries(
          Object.entries({
            hba1c: hba1cRaw,
            bp: sysRaw && diaRaw ? `${sysRaw}/${diaRaw}` : "",
            weight_kg: weightRaw,
          }).filter(([, v]) => v),
        ),
        clinical_summary: visitForm.clinical_summary,
      });
      toast.success(t("programs.toast.visitRecorded"));
      setVisitModalOpen(false);
      void loadData();
    } catch (e: unknown) {
      const msg = getUserFacingError(e, t("programs.toast.visitFailed"));
      setVisitError(msg);
      toast.error(msg);
    }
  };

  const handleOpenTimeline = async (enrolment: ProgramEnrolment) => {
    setActiveEnrolment(enrolment);
    setTimelineError(null);
    try {
      const timeline = await getEnrolmentTimeline(enrolment.id);
      setActiveTimeline(timeline);
    } catch (err) {
      // An invented two-visit history used to stand in for a failed read.
      setActiveTimeline({ enrolment, visits: [] } as unknown as ProgramTimeline);
      setTimelineError(getUserFacingError(err, t("programs.errTimeline")));
    }
    setTimelineModalOpen(true);
  };

  const handleExit = async () => {
    if (!activeEnrolment || exiting) return;
    if (!exitReason.trim()) {
      setExitError(t("programs.errExitReasonRequired"));
      return;
    }
    setExitError(null);
    setExiting(true);
    try {
      await exitEnrolment(activeEnrolment.id, {
        exit_date: localToday(),
        exit_reason: exitReason.trim(),
      });
      toast.success(t("programs.toast.discharged"));
      setExitModalOpen(false);
      void loadData();
    } catch (e: unknown) {
      setExitError(getUserFacingError(e, t("programs.toast.exitFailed")));
    } finally {
      setExiting(false);
    }
  };

  return (
    <PageShell>
      <PageHeader
        title={t("programs.title")}
        subtitle={t("programs.subtitle")}
        actions={
          <>
            <RefreshButton onClick={() => void loadData()} loading={loading} />
            <Button
              variant="contained"
              startIcon={<AddIcon />}
              onClick={openEnrolDialog}
              sx={{ height: 36, textTransform: "none", fontWeight: 600, borderRadius: "6px" }}
            >
              {t("programs.enrolPatient")}
            </Button>
          </>
        }
      />

      {/* Cohort Statistics */}
      <Box
        sx={{
          display: "grid",
          gridTemplateColumns: { xs: "1fr 1fr", sm: "repeat(3, 1fr)", lg: "repeat(5, 1fr)" },
          gap: 2,
          mb: 3,
        }}
      >
        {/* Active patients only: with the exited ones counted, the cohorts added
            up to more than "Active enrolments" beside them (QA 24 Dec 2026). */}
        {COHORTS.map((cohort) => (
          <Card key={cohort.label} variant="outlined" sx={{ borderRadius: 2 }}>
            <CardContent sx={{ p: 2, "&:last-child": { pb: 2 } }}>
              <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 700 }}>
                {t(cohort.label)}
              </Typography>
              <Typography variant="h4" sx={{ fontWeight: 800, mt: 0.5, color: cohort.color }}>
                {enrolments.filter((e) => e.status === "active" && (!cohort.code || e.program_code === cohort.code)).length}
              </Typography>
            </CardContent>
          </Card>
        ))}
      </Box>

      {/* Enrolments Table */}
      {loadError && (
        <Alert
          severity="error"
          sx={{ mb: 2 }}
          action={<Button color="inherit" size="small" onClick={() => void loadData()}>{t("common.retry")}</Button>}
        >
          {loadError}
        </Alert>
      )}

      <TableContainer component={Card} variant="outlined" sx={{ borderRadius: 2 }}>
        <Table>
          <TableHead sx={{ bgcolor: "action.hover" }}>
            <TableRow>
              <TableCell sx={{ fontWeight: 700 }}>{t("programs.col.patient")}</TableCell>
              <TableCell sx={{ fontWeight: 700 }}>{t("programs.col.programRegistry")}</TableCell>
              <TableCell sx={{ fontWeight: 700 }}>{t("programs.col.enrolmentDate")}</TableCell>
              <TableCell sx={{ fontWeight: 700 }}>{t("programs.col.targetIndicators")}</TableCell>
              <TableCell sx={{ fontWeight: 700 }}>{t("programs.col.status")}</TableCell>
              <TableCell align="right" sx={{ fontWeight: 700 }}>{t("programs.col.actions")}</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {enrolments.map((enr) => (
              <TableRow key={enr.id} hover>
                <TableCell>
                  <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{enr.patient_name || "—"}</Typography>
                  <Typography variant="caption" color="text.secondary">{enr.patient_uhid || "—"}</Typography>
                </TableCell>

                <TableCell>
                  <Typography variant="body2" sx={{ fontWeight: 700 }}>{enr.program_name}</Typography>
                </TableCell>

                <TableCell>
                  <Typography variant="body2">{formatDate(enr.enrolment_date, locale)}</Typography>
                </TableCell>

                <TableCell>
                  {enr.target_outcomes && Object.keys(enr.target_outcomes).length > 0 ? (
                    <Box sx={{ display: "flex", gap: 0.5, flexWrap: "wrap" }}>
                      {Object.entries(enr.target_outcomes).map(([k, v]) => (
                        <Chip
                          key={k}
                          label={metricText(k, v, t)}
                          size="small"
                          variant="outlined"
                          sx={{ fontSize: "0.7rem" }}
                        />
                      ))}
                    </Box>
                  ) : (
                    <Typography variant="caption" color="text.secondary">{t("programs.standardProtocol")}</Typography>
                  )}
                </TableCell>

                <TableCell>
                  {enr.status === "active" ? (
                    <Chip label={t("programs.status.activeChip")} color="success" size="small" sx={{ fontWeight: 700 }} />
                  ) : (
                    <>
                      <Chip
                        label={t(enr.status === "completed" ? "programs.status.completed" : "programs.status.exited")}
                        size="small"
                      />
                      {enr.exit_date || enr.exit_reason ? (
                        <Typography variant="caption" color="text.secondary" sx={{ display: "block", mt: 0.5, maxWidth: 220 }}>
                          {[enr.exit_date && formatDate(enr.exit_date, locale), enr.exit_reason].filter(Boolean).join(" · ")}
                        </Typography>
                      ) : null}
                    </>
                  )}
                </TableCell>

                <TableCell align="right">
                  <Box sx={{ display: "flex", gap: 1, justifyContent: "flex-end" }}>
                    {enr.status === "active" && (
                      <Button
                        size="small"
                        variant="contained"
                        startIcon={<EventNoteIcon />}
                        onClick={() => {
                          setActiveEnrolment(enr);
                          setVisitForm(emptyVisit());
                          setVisitModalOpen(true);
                        }}
                      >
                        {t("programs.action.recordVisit")}
                      </Button>
                    )}

                    <Button
                      size="small"
                      variant="outlined"
                      startIcon={<HistoryIcon />}
                      onClick={() => handleOpenTimeline(enr)}
                    >
                      {t("programs.action.trajectory")}
                    </Button>

                    {enr.status === "active" && (
                      <Button
                        size="small"
                        color="error"
                        onClick={() => {
                          setActiveEnrolment(enr);
                          setExitReason("");
                          setExitError(null);
                          setExitModalOpen(true);
                        }}
                      >
                        {t("programs.action.exit")}
                      </Button>
                    )}
                  </Box>
                </TableCell>
              </TableRow>
            ))}
            {!loading && !loadError && enrolments.length === 0 ? (
              <TableRow>
                <TableCell colSpan={6} align="center" sx={{ py: 5, color: "text.secondary" }}>
                  {t("programs.noEnrolments")}
                </TableCell>
              </TableRow>
            ) : null}
          </TableBody>
        </Table>
      </TableContainer>

      {/* Enrol Patient Modal */}
      <Dialog open={enrolModalOpen} onClose={() => setEnrolModalOpen(false)} maxWidth="sm" fullWidth>
        <DialogTitle sx={{ fontWeight: 800 }}>{t("programs.enrolDialogTitle")}</DialogTitle>
        <DialogContent sx={{ display: "flex", flexDirection: "column", gap: 2, pt: 1 }}>
          {enrolError && <Alert severity="error">{enrolError}</Alert>}
          {enrolPatientChoice ? (
            <Box sx={{ p: 1.5, border: 1, borderColor: "primary.light", borderRadius: 1.5, display: "flex", justifyContent: "space-between", gap: 1 }}>
              <Box>
                <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{enrolPatientChoice.patient_name}</Typography>
                <Typography variant="caption" color="text.secondary">
                  {[enrolPatientChoice.patient_identifier, formatAgeSexShort(enrolPatientChoice.patient_age, enrolPatientChoice.patient_sex ?? "unknown")]
                    .filter(Boolean)
                    .join(" · ")}
                </Typography>
              </Box>
              <Button size="small" onClick={() => setEnrolPatientChoice(null)}>{t("common.changePatient")}</Button>
            </Box>
          ) : (
            <Box sx={{ display: "flex", flexDirection: "column", gap: 1 }}>
              <Box sx={{ display: "flex", gap: 1 }}>
                <TextField
                  label={t("programs.patientSearchLabel")}
                  placeholder={t("programs.patientSearchPlaceholder")}
                  value={patientQuery}
                  onChange={(e) => setPatientQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void searchPatients();
                    }
                  }}
                  error={Boolean(patientError) || Boolean(enrolError && !enrolPatientChoice)}
                  helperText={patientError ?? undefined}
                  size="small"
                  fullWidth
                />
                <Button variant="outlined" onClick={() => void searchPatients()}>{t("common.search")}</Button>
              </Box>
              {patientResults && patientResults.length === 0 && (
                <Typography variant="caption" color="text.secondary">{t("programs.noPatients")}</Typography>
              )}
              {(patientResults ?? []).map((row) => (
                <Button
                  key={row.patient_id}
                  variant="text"
                  sx={{ justifyContent: "flex-start", textTransform: "none" }}
                  onClick={() => {
                    setEnrolPatientChoice(row);
                    setPatientResults(null);
                  }}
                >
                  {row.patient_name} · {row.patient_identifier ?? ""}
                </Button>
              ))}
            </Box>
          )}
          <TextField
            label={t("programs.programLabel")}
            required
            error={Boolean(enrolError && !enrolForm.program_code)}
            select
            value={enrolForm.program_code}
            onChange={(e) => setEnrolForm({ ...enrolForm, program_code: e.target.value })}
            fullWidth
          >
            {programs.map((p) => (
              <MenuItem key={p.program_code} value={p.program_code}>
                {p.program_name} ({p.category})
              </MenuItem>
            ))}
          </TextField>

          <TextField
            label={t("programs.target1")}
            value={enrolForm.target_hba1c}
            onChange={(e) => setEnrolForm({ ...enrolForm, target_hba1c: e.target.value })}
            fullWidth
          />

          <TextField
            label={t("programs.target2")}
            value={enrolForm.target_bp}
            onChange={(e) => setEnrolForm({ ...enrolForm, target_bp: e.target.value })}
            fullWidth
          />
        </DialogContent>
        <DialogActions sx={{ p: 2 }}>
          <Button onClick={() => setEnrolModalOpen(false)}>{t("common.cancel")}</Button>
          <Button variant="contained" onClick={handleEnrol} sx={{ fontWeight: 700 }}>
            {t("programs.confirmEnrolment")}
          </Button>
        </DialogActions>
      </Dialog>

      {/* Record Follow-up Visit Modal */}
      <Dialog
        open={visitModalOpen}
        onClose={() => {
          setVisitModalOpen(false);
          setVisitError(null);
        }}
        maxWidth="sm"
        fullWidth
      >
        <DialogTitle sx={{ fontWeight: 800 }}>{t("programs.ui.recordLongitudinalFollowUpVisit")}</DialogTitle>
        <DialogContent sx={{ display: "flex", flexDirection: "column", gap: 2, pt: 1 }}>
          {visitError && <Alert severity="error">{visitError}</Alert>}
          <Typography variant="body2" color="text.secondary">{t("programs.ui.patient")}{" "}{activeEnrolment?.patient_name} — {activeEnrolment?.program_name}
          </Typography>

          <TextField
            label={t("receptionist.visitDate")}
            type="date"
            value={visitForm.scheduled_date}
            onChange={(e) => {
              setVisitError(null);
              setVisitForm({ ...visitForm, scheduled_date: e.target.value });
            }}
            slotProps={{ htmlInput: { max: localToday() } }}
            fullWidth
          />

          <Box sx={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 1.5 }}>
            <TextField
              label={t("programs.ui.hba1c")}
              type="number"
              slotProps={{ htmlInput: { min: 2, max: 25, step: "0.1" } }}
              value={visitForm.hba1c}
              onChange={(e) => {
                setVisitError(null);
                setVisitForm({ ...visitForm, hba1c: e.target.value });
              }}
              fullWidth
            />
            <TextField
              label={t("programs.ui.bpSystolic")}
              type="number"
              slotProps={{ htmlInput: { min: 40, max: 300, step: "1" } }}
              value={visitForm.bp_systolic}
              onChange={(e) => {
                setVisitError(null);
                setVisitForm({ ...visitForm, bp_systolic: e.target.value });
              }}
              fullWidth
            />
            <TextField
              label={t("programs.ui.bpDiastolic")}
              type="number"
              slotProps={{ htmlInput: { min: 20, max: 200, step: "1" } }}
              value={visitForm.bp_diastolic}
              onChange={(e) => {
                setVisitError(null);
                setVisitForm({ ...visitForm, bp_diastolic: e.target.value });
              }}
              fullWidth
            />
          </Box>

          <TextField
            label={t("nurse.vitalsWeight")}
            type="number"
            slotProps={{ htmlInput: { min: 0.5, max: 500, step: "0.1" } }}
            value={visitForm.weight_kg}
            onChange={(e) => {
              setVisitError(null);
              setVisitForm({ ...visitForm, weight_kg: e.target.value });
            }}
            fullWidth
          />

          <TextField
            label={t("programs.ui.clinicalSummaryMedicationAdherence")}
            multiline
            rows={3}
            value={visitForm.clinical_summary}
            onChange={(e) => setVisitForm({ ...visitForm, clinical_summary: e.target.value })}
            fullWidth
          />
        </DialogContent>
        <DialogActions sx={{ p: 2 }}>
          <Button onClick={() => setVisitModalOpen(false)}>{t("common.cancel")}</Button>
          <Button variant="contained" color="success" onClick={handleRecordVisit} sx={{ fontWeight: 700 }}>{t("programs.ui.commitVisitMetrics")}</Button>
        </DialogActions>
      </Dialog>

      {/* Trajectory / Timeline Modal */}
      <Dialog open={timelineModalOpen} onClose={() => setTimelineModalOpen(false)} maxWidth="md" fullWidth>
        <DialogTitle sx={{ fontWeight: 800 }}>{t("programs.ui.clinicalTrajectoryMetricTimeline")}{" "}{activeEnrolment?.patient_name}
        </DialogTitle>
        <DialogContent sx={{ pt: 1 }}>
          {timelineError && <Alert severity="error" sx={{ mb: 2 }}>{timelineError}</Alert>}
          <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>{t("programs.ui.program")}{" "}{activeEnrolment?.program_name}{" "}{t("programs.ui.enrolled")}{" "}{activeEnrolment?.enrolment_date ? formatDate(activeEnrolment.enrolment_date, locale) : "—"}
          </Typography>

          <Box sx={{ display: "flex", flexDirection: "column", gap: 2 }}>
            {activeTimeline?.visits.map((v, idx) => (
              <Card key={v.id} variant="outlined" sx={{ borderRadius: 1.5, p: 2, bgcolor: "action.hover" }}>
                <Box sx={{ display: "flex", justifyContent: "space-between", alignItems: "center", mb: 1 }}>
                  <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{t("programs.ui.visitEncounterValueScheduledDate", { value: idx + 1, scheduled_date: formatDate(v.completed_date || v.scheduled_date, locale) })}</Typography>
                  <Chip label={t("reports.reception.completed")} size="small" color="success" sx={{ fontWeight: 700 }} />
                </Box>

                {v.metrics && (
                  <Box sx={{ display: "flex", gap: 1.5, flexWrap: "wrap", mb: 1 }}>
                    {Object.entries(v.metrics).map(([mk, mv]) => (
                      <Chip
                        key={mk}
                        label={metricText(mk, mv, t)}
                        size="small"
                        color="primary"
                        sx={{ fontWeight: 700 }}
                      />
                    ))}
                  </Box>
                )}

                <Typography variant="body2" color="text.primary">
                  {v.clinical_summary || t("programs.noClinicalNarrative")}
                </Typography>
                {v.conducted_by_name ? (
                  <Typography variant="caption" color="text.secondary" sx={{ display: "block", mt: 0.5 }}>
                    {t("programs.recordedBy", { name: v.conducted_by_name })}
                  </Typography>
                ) : null}
              </Card>
            ))}
          </Box>
        </DialogContent>
        <DialogActions sx={{ p: 2 }}>
          <Button onClick={() => setTimelineModalOpen(false)}>{t("common.close")}</Button>
        </DialogActions>
      </Dialog>

      {/* Exit Program Dialog */}
      <Dialog open={exitModalOpen} onClose={() => setExitModalOpen(false)} maxWidth="xs" fullWidth>
        <DialogTitle sx={{ fontWeight: 800 }}>{t("programs.ui.exitDischargeFromProgram")}</DialogTitle>
        <DialogContent sx={{ display: "flex", flexDirection: "column", gap: 2, pt: 1 }}>
          <Box>
            <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
              {[activeEnrolment?.patient_name, activeEnrolment?.patient_uhid].filter(Boolean).join(" · ")}
            </Typography>
            <Typography variant="caption" color="text.secondary">{activeEnrolment?.program_name}</Typography>
          </Box>
          <TextField
            sx={{ mt: 1 }}
            label={t("programs.ui.exitReason")}
            error={Boolean(exitError)}
            helperText={exitError ?? undefined}
            multiline
            rows={3}
            placeholder={t("programs.ui.eGClinicalTargetsAchievedTransferred")}
            value={exitReason}
            onChange={(e) => {
              setExitReason(e.target.value);
              setExitError(null);
            }}
            fullWidth
            required
          />
        </DialogContent>
        <DialogActions sx={{ p: 2 }}>
          <Button onClick={() => setExitModalOpen(false)}>{t("common.cancel")}</Button>
          <Button variant="contained" color="error" disabled={exiting} onClick={handleExit} sx={{ fontWeight: 700 }}>{t("programs.ui.confirmExit")}</Button>
        </DialogActions>
      </Dialog>
    </PageShell>
  );
}
