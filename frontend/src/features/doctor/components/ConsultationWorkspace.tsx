"use client";

import { useEffect, useRef, useState } from "react";

import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Dialog from "@mui/material/Dialog";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";

import { Button } from "@/components/ui/Button";
import { StatusChip } from "@/components/ui/StatusChip";
import { meridian } from "@/styles/theme";
import { getPendingAdmissions, type PendingAdmissionItem } from "@/features/ipd/api/ipd";
import { listDiagnoses } from "../api/consultation";
import { listOrders } from "../api/orders";
import { listPrescriptions, type SavedPrescription } from "../api/prescriptions";
import { useConsultation } from "../hooks/useConsultation";
import { formatDateTime, frequencyLabel, routeLabel } from "../lib/formatters";
import { doctorButtonSx, doctorPanelSx } from "../panelSx";
import type { ActiveEncounter, CreateDiagnosisInput, EncounterContext, PlacedOrder } from "../types";
import { ChiefComplaintPanel } from "./ChiefComplaintPanel";
import { DiagnosesPanel } from "./DiagnosesPanel";
import { EncounterHeaderPanel } from "./EncounterHeaderPanel";
import { OrdersPanel } from "./OrdersPanel";
import { PatientAllergyBanner } from "./PatientAllergyBanner";
import { PrescriptionWorkspace } from "./PrescriptionWorkspace";
import { SoapNotePanel } from "./SoapNotePanel";
import { SpecialtyEncounterPanel } from "./SpecialtyEncounterPanel";
import { StaleWritePanel } from "./StaleWritePanel";
import { VitalsPanel } from "./VitalsPanel";
import { ClinicalDispositionPanel } from "@/features/ipd/components/ClinicalDispositionPanel";
import { useLocale } from "@/lib/i18n";

export interface ConsultationWorkspaceProps {
  context: EncounterContext;
}

function CompletedEncounterSummary({ encounter }: { encounter: ActiveEncounter }) {
  const [diagnoses, setDiagnoses] = useState<Array<CreateDiagnosisInput & { id: string }>>([]);
  const [orders, setOrders] = useState<PlacedOrder[]>([]);
  const [prescriptions, setPrescriptions] = useState<SavedPrescription[]>([]);
  const [dispositions, setDispositions] = useState<PendingAdmissionItem[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let live = true;
    setLoading(true);
    void Promise.allSettled([
      listDiagnoses(encounter.id),
      listOrders(encounter.id),
      listPrescriptions(encounter.id),
      getPendingAdmissions(),
    ])
      .then(([dxRes, ordRes, rxRes, dispRes]) => {
        if (!live) return;
        setDiagnoses(dxRes.status === "fulfilled" ? dxRes.value : []);
        setOrders(ordRes.status === "fulfilled" ? ordRes.value : []);
        setPrescriptions(rxRes.status === "fulfilled" ? rxRes.value : []);
        if (dispRes.status === "fulfilled") {
          setDispositions(
            dispRes.value.filter(
              (d) => d.encounter_id === encounter.id || d.visit_id === encounter.visit_id,
            ),
          );
        } else {
          setDispositions([]);
        }
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [encounter.id, encounter.visit_id]);

  return (
    <Box sx={{ ...doctorPanelSx, display: "flex", flexDirection: "column", gap: 2 }}>
      <Stack direction="row" spacing={1.5} sx={{ alignItems: "center", justifyContent: "space-between" }}>
        <Typography sx={{ fontSize: "1.0625rem", fontWeight: 700 }}>
          Completed Consultation Summary (Read-Only)
        </Typography>
        {encounter.ended_at && (
          <Typography sx={{ fontSize: "0.75rem", color: meridian.textSecondary }}>
            Completed {formatDateTime(encounter.ended_at)}
          </Typography>
        )}
      </Stack>

      {loading ? (
        <Typography sx={{ fontSize: "0.8125rem", color: meridian.textSecondary }}>
          Loading recorded clinical summary…
        </Typography>
      ) : (
        <Stack spacing={2}>
          <Box>
            <Typography sx={{ fontSize: "0.8125rem", fontWeight: 700, mb: 0.5 }}>
              Diagnoses ({diagnoses.length})
            </Typography>
            {diagnoses.length === 0 ? (
              <Typography sx={{ fontSize: "0.8125rem", color: meridian.textSecondary }}>
                No diagnoses recorded.
              </Typography>
            ) : (
              <Stack spacing={0.5}>
                {diagnoses.map((d) => (
                  <Typography key={d.id} sx={{ fontSize: "0.8125rem" }}>
                    <strong>{d.icd_code}</strong> ({d.icd_version.toUpperCase()}) — {d.diagnosis_text} ·{" "}
                    {d.diagnosis_type}
                    {d.is_primary ? " · Primary" : ""}
                  </Typography>
                ))}
              </Stack>
            )}
          </Box>

          <Box>
            <Typography sx={{ fontSize: "0.8125rem", fontWeight: 700, mb: 0.5 }}>
              Orders ({orders.length})
            </Typography>
            {orders.length === 0 ? (
              <Typography sx={{ fontSize: "0.8125rem", color: meridian.textSecondary }}>
                No orders placed.
              </Typography>
            ) : (
              <Stack spacing={0.5}>
                {orders.map((o) => (
                  <Typography key={o.id} sx={{ fontSize: "0.8125rem" }}>
                    <strong>{o.order_number}</strong> · {o.item_label} ({o.priority.toUpperCase()}) —{" "}
                    {o.status.replace("_", " ")}
                  </Typography>
                ))}
              </Stack>
            )}
          </Box>

          <Box>
            <Typography sx={{ fontSize: "0.8125rem", fontWeight: 700, mb: 0.5 }}>
              Prescriptions ({prescriptions.length})
            </Typography>
            {prescriptions.length === 0 ? (
              <Typography sx={{ fontSize: "0.8125rem", color: meridian.textSecondary }}>
                No prescriptions recorded.
              </Typography>
            ) : (
              <Stack spacing={1}>
                {prescriptions.map((rx) => (
                  <Box
                    key={rx.id}
                    sx={{
                      borderRadius: "10px",
                      border: `1px solid ${meridian.border}`,
                      p: 1.25,
                      backgroundColor: meridian.surface,
                    }}
                  >
                    {rx.items.map((item) => (
                      <Typography key={item.id} sx={{ fontSize: "0.8125rem" }}>
                        <strong>{item.medicine_name}</strong>
                        {[
                          item.dosage,
                          item.frequency ? frequencyLabel(item.frequency) : null,
                          item.duration_days ? `${item.duration_days}d` : null,
                          item.route ? routeLabel(item.route) : null,
                        ]
                          .filter(Boolean)
                          .join(" · ")
                          ? ` — ${[
                              item.dosage,
                              item.frequency ? frequencyLabel(item.frequency) : null,
                              item.duration_days ? `${item.duration_days}d` : null,
                              item.route ? routeLabel(item.route) : null,
                            ]
                              .filter(Boolean)
                              .join(" · ")}`
                          : ""}
                      </Typography>
                    ))}
                    {rx.notes && (
                      <Typography sx={{ fontSize: "0.75rem", color: meridian.textSecondary, mt: 0.5 }}>
                        Notes: {rx.notes}
                      </Typography>
                    )}
                  </Box>
                ))}
              </Stack>
            )}
          </Box>

          <Box>
            <Typography sx={{ fontSize: "0.8125rem", fontWeight: 700, mb: 0.5 }}>
              Clinical Disposition
            </Typography>
            {dispositions.length === 0 ? (
              <Typography sx={{ fontSize: "0.8125rem", color: meridian.textSecondary }}>
                No pending admission disposition recorded for this encounter.
              </Typography>
            ) : (
              <Stack spacing={0.5}>
                {dispositions.map((disp) => (
                  <Typography key={disp.disposition_id} sx={{ fontSize: "0.8125rem" }}>
                    <strong>Admit</strong> ({disp.priority.toUpperCase()})
                    {disp.recommended_ward_name ? ` → ${disp.recommended_ward_name}` : ""}
                    {disp.reason ? ` — ${disp.reason}` : ""}
                  </Typography>
                ))}
              </Stack>
            )}
          </Box>
        </Stack>
      )}
    </Box>
  );
}

/**
 * Week 3 consultation — single-purpose panels + a sticky bar for the encounter
 * row. Owns only encounters columns (encounter_type + chief_complaint); vitals,
 * diagnoses and orders each own their state and their own save. SOAP is saved
 * on the PATCH; vitals stay their own table.
 */
export function ConsultationWorkspace({ context }: ConsultationWorkspaceProps) {
  const {
    encounter,
    startedAt,
    loading,
    encounterType,
    setEncounterType,
    chiefComplaint,
    setChiefComplaint,
    status,
    saving,
    completing,
    canComplete,
    canWriteChildren,
    saveEncounter,
    soap,
    patchSoap,
    noteStatus,
    conflict,
    dirty,
    autoSaveStatus,
    complete,
  } = useConsultation(context);
  const { t } = useLocale();

  const ended = status === "completed";
  // Save with an empty chief complaint said nothing on the page itself
  // (QA 10 Oct 2026): the field now says why and takes the focus.
  const [complaintError, setComplaintError] = useState<string | null>(null);
  const complaintRef = useRef<HTMLTextAreaElement>(null);
  const save = () => {
    if (chiefComplaint.trim() === "") {
      setComplaintError(t("doctor.toast.chiefComplaintRequired"));
      complaintRef.current?.focus();
      return;
    }
    setComplaintError(null);
    void saveEncounter();
  };

  // Complete used to close an encounter whose chief complaint had been
  // cleared, with no confirmation (QA 17 Oct 2026). It now needs the
  // complaint, saves pending edits first, and asks before the permanent step.
  const [confirmOpen, setConfirmOpen] = useState(false);
  const askComplete = () => {
    if (chiefComplaint.trim() === "") {
      setComplaintError(t("doctor.completeNeedsComplaint"));
      complaintRef.current?.focus();
      return;
    }
    setConfirmOpen(true);
  };
  const confirmComplete = async () => {
    setConfirmOpen(false);
    if (dirty && !(await saveEncounter())) return;
    await complete();
  };
  const recorded = [
    soap.subjective?.trim() || soap.objective?.trim() ? t("doctor.completeHasNotes") : null,
    soap.assessment?.trim() ? t("doctor.completeHasAssessment") : null,
    soap.plan?.trim() ? t("doctor.completeHasPlan") : null,
  ].filter(Boolean) as string[];

  return (
    <Box sx={{ display: "flex", flexDirection: "column", gap: 3 }}>
      <PatientAllergyBanner patientId={context.patient_id} />
      <EncounterHeaderPanel
        context={context}
        startedAt={startedAt}
        encounterType={encounterType}
        onEncounterTypeChange={setEncounterType}
      />
      <ChiefComplaintPanel
        value={chiefComplaint}
        onChange={(value) => {
          setChiefComplaint(value);
          if (value.trim()) setComplaintError(null);
        }}
        error={complaintError}
        inputRef={complaintRef}
        readOnly={ended}
      />
      {conflict && <StaleWritePanel yours={soap} theirs={conflict} />}
      <SoapNotePanel value={soap} noteStatus={noteStatus} onChange={patchSoap} readOnly={ended} />
      {canWriteChildren && encounter ? (
        <>
          <VitalsPanel encounter={encounter} />
          <DiagnosesPanel encounter={encounter} />
          <SpecialtyEncounterPanel encounter={encounter} />
          <OrdersPanel encounter={encounter} patientLabel={`${context.patient_name} · ${context.uhid || context.patient_id}`} />
          <PrescriptionWorkspace context={context} encounter={encounter} />
          <ClinicalDispositionPanel context={context} encounter={encounter} />
        </>
      ) : ended && encounter ? (
        <CompletedEncounterSummary encounter={encounter} />
      ) : !ended ? (
        <Alert severity="info">{t("doctor.saveBeforeChildren")}</Alert>
      ) : null}

      <Box
        sx={{
          borderRadius: "16px",
          border: `1px solid ${meridian.border}`,
          backgroundColor: meridian.surface,
          boxShadow: "0 1px 2px rgb(0 31 84 / 0.04), 0 12px 32px rgb(0 31 84 / 0.06)",
          px: 3,
          py: 2,
        }}
      >
        <Stack direction="row" spacing={2} sx={{ alignItems: "center", justifyContent: "space-between" }}>
          <Stack direction="row" spacing={1.5} sx={{ alignItems: "center" }}>
            <Typography sx={{ fontSize: "0.8125rem", color: meridian.textSecondary }}>{t("doctor.encounter")}</Typography>
            {ended ? (
              <StatusChip status="completed" label={t("doctor.statusCompleted")} />
            ) : saving || autoSaveStatus === "saving" ? (
              <StatusChip status="pending" label={t("doctor.statusSaving")} />
            ) : autoSaveStatus === "failed" ? (
              <StatusChip status="failed" label={t("doctor.statusAutosaveFailed")} />
            ) : dirty ? (
              <StatusChip status="draft" label={t("doctor.statusUnsavedChanges")} />
            ) : status === "saved" ? (
              <StatusChip status="issued" label={t("doctor.statusSavedToServer")} />
            ) : (
              <StatusChip status="draft" label={t("doctor.statusNotSaved")} />
            )}
          </Stack>
          <Stack direction="row" spacing={1.5}>
            {/* Visually hidden live region. In sx, width: 1 means 100%, so this
                sat off-screen 735 px wide and gave the page a permanent
                horizontal scrollbar (QA 10 Oct 2026); 1px is what was meant. */}
            <Typography aria-live="polite" sx={{ position: "absolute", width: "1px", height: "1px", overflow: "hidden", clip: "rect(0 0 0 0)", whiteSpace: "nowrap" }}>
              {saving
                ? t("doctor.a11ySavingConsultation")
                : dirty
                  ? t("doctor.a11yConsultationUnsaved")
                  : t("doctor.a11yConsultationSaved")}
            </Typography>
            <Button variant="contained" sx={doctorButtonSx} disabled={loading || saving || ended} onClick={save}>
              {saving ? t("doctor.statusSaving") : t("doctor.saveEncounter")}
            </Button>
            <Button variant="outlined" sx={doctorButtonSx} disabled={!canComplete || completing || saving || ended} onClick={askComplete}>
              {completing ? t("doctor.completing") : t("doctor.completeConsultation")}
            </Button>
          </Stack>
        </Stack>
      </Box>
      <Dialog open={confirmOpen} onClose={() => setConfirmOpen(false)} aria-labelledby="complete-consultation-title">
        <DialogTitle id="complete-consultation-title">{t("doctor.completeConfirmTitle")}</DialogTitle>
        <DialogContent>
          <Typography sx={{ fontSize: "0.875rem", mb: 1 }}>
            {t("doctor.completeConfirmBody", { name: context.patient_name })}
          </Typography>
          <Typography sx={{ fontSize: "0.8125rem", color: meridian.textSecondary }}>
            {t("doctor.completeChiefComplaint", { complaint: chiefComplaint.trim() })}
          </Typography>
          {recorded.length ? (
            <Typography sx={{ fontSize: "0.8125rem", color: meridian.textSecondary }}>{recorded.join(" · ")}</Typography>
          ) : (
            <Alert severity="warning" sx={{ mt: 1.5 }}>{t("doctor.completeNoNotesWarning")}</Alert>
          )}
        </DialogContent>
        <DialogActions>
          <Button variant="outlined" onClick={() => setConfirmOpen(false)}>{t("common.cancel")}</Button>
          <Button variant="contained" onClick={() => void confirmComplete()}>{t("doctor.completeConfirmAction")}</Button>
        </DialogActions>
      </Dialog>
    </Box>
  );
}
