"use client";

import * as React from "react";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Chip from "@mui/material/Chip";
import MenuItem from "@mui/material/MenuItem";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";

import { Button } from "@/components/ui/Button";
import { meridian } from "@/styles/theme";
import { doctorPanelSx, doctorButtonSx } from "@/features/doctor/panelSx";
import type { ActiveEncounter, EncounterContext } from "@/features/doctor/types";
import {
  createClinicalDisposition,
  getWards,
  type ClinicalDisposition,
} from "@/features/ipd/api/ipd";
import type { Ward } from "@/features/nurse/components/WardSelector/WardSelector.types";
import { sortWardsByEligibility } from "@/features/ipd/wardEligibility";
import { useLocale, translate } from "@/lib/i18n";

export const DISPOSITION_LABELS = {
  admit: "ipd.dispositionAdmit",
  discharge: "ipd.dispositionDischarge",
  transfer: "ipd.dispositionTransfer",
  follow_up: "ipd.dispositionFollowUp",
} as const;

type DispositionType = keyof typeof DISPOSITION_LABELS;

export interface ClinicalDispositionPanelProps {
  context: EncounterContext;
  encounter: ActiveEncounter;
}

export function ClinicalDispositionPanel({
  context,
  encounter,
}: ClinicalDispositionPanelProps) {
  const { t, localizeField } = useLocale();
  // On a ward round the patient already has a bed: the only decisions left are
  // the two that end the stay.
  const choices: DispositionType[] = context.ward_round
    ? ["discharge", "transfer"]
    : ["admit", "discharge", "transfer", "follow_up"];
  const [dispositionType, setDispositionType] = React.useState<DispositionType>(choices[0]);
  const [priority, setPriority] = React.useState<"routine" | "urgent" | "emergency">("routine");
  const [recommendedWardId, setRecommendedWardId] = React.useState<string>("");
  const [reason, setReason] = React.useState<string>("");
  const [notes, setNotes] = React.useState<string>("");
  const [wards, setWards] = React.useState<Ward[]>([]);
  const [loadingWards, setLoadingWards] = React.useState<boolean>(false);
  const [saving, setSaving] = React.useState<boolean>(false);
  const [savedDisposition, setSavedDisposition] = React.useState<ClinicalDisposition | null>(null);
  const [errorMessage, setErrorMessage] = React.useState<string | null>(null);
  const [successMessage, setSuccessMessage] = React.useState<string | null>(null);

  React.useEffect(() => {
    let active = true;
    setLoadingWards(true);
    getWards({ scope: "all" })
      .then((data) => {
        if (active) {
          setWards(data || []);
        }
      })
      .catch((err) => {
        console.error("Failed to load wards:", err);
      })
      .finally(() => {
        if (active) setLoadingWards(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const orderedWards = React.useMemo(
    () =>
      sortWardsByEligibility(wards, {
        ageYears: context.age_years,
        sex: context.sex,
      }, t),
    [wards, context.age_years, context.sex, t],
  );

  const handleSubmit = async () => {
    setErrorMessage(null);
    setSuccessMessage(null);
    // Mirror the server's rule so the doctor sees what is missing before a
    // round trip: nursing cannot act on an admission with no ward or reason.
    if (dispositionType === "admit" && !recommendedWardId) {
      setErrorMessage("Select the ward to admit the patient to.");
      return;
    }
    if (!reason.trim()) {
      setErrorMessage(
        dispositionType === "admit"
          ? "Enter the admission indication."
          : "Enter the clinical justification.",
      );
      return;
    }
    setSaving(true);
    try {
      const disp = await createClinicalDisposition({
        patient_id: context.patient_id,
        visit_id: context.visit_id,
        encounter_id: encounter.id,
        disposition_type: dispositionType,
        priority,
        recommended_ward_id: recommendedWardId ? recommendedWardId : null,
        reason: reason.trim() || null,
        notes: notes.trim() || null,
      });
      setSavedDisposition(disp);
      setSuccessMessage(
        dispositionType === "admit" ? t("ipd.dispositionAdmitSuccess") : t("ipd.dispositionRecordedSuccess"),
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : translate("ipd.msg.failedToRecordClinicalDisposition");
      setErrorMessage(msg);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Box sx={{ ...doctorPanelSx, display: "flex", flexDirection: "column", gap: 2.5 }}>
      <Stack direction="row" spacing={2} sx={{ alignItems: "flex-start", justifyContent: "space-between" }}>
        <Box>
          <Typography sx={{ fontSize: "1.0625rem", fontWeight: 700 }}>{t("ipd.dispositionTitle")}</Typography>
          <Typography sx={{ fontSize: "0.8125rem", color: meridian.textSecondary, mt: 0.25 }}>
            {t(context.ward_round ? "ipd.dispositionWardRoundSubtitle" : "ipd.dispositionSubtitle")}
          </Typography>
        </Box>
        {savedDisposition && (
          <Chip
            size="small"
            label={t("ipd.dispositionRecordedChip", { decision: t(DISPOSITION_LABELS[savedDisposition.disposition_type]) })}
            color={savedDisposition.disposition_type === "admit" ? "primary" : "default"}
            sx={{ fontWeight: 600 }}
          />
        )}
      </Stack>

      {errorMessage && (
        <Alert severity="error" onClose={() => setErrorMessage(null)}>
          {errorMessage}
        </Alert>
      )}

      {successMessage && (
        <Alert severity="success" onClose={() => setSuccessMessage(null)}>
          {successMessage}
        </Alert>
      )}

      {/* Disposition Type Selection */}
      <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap", gap: 1 }}>
        {choices.map((key) => {
          const isSelected = dispositionType === key;
          return (
            <Button
              key={key}
              variant={isSelected ? "contained" : "outlined"}
              size="small"
              onClick={() => setDispositionType(key)}
              sx={{
                ...doctorButtonSx,
                textTransform: "none",
                borderRadius: "8px",
                fontWeight: isSelected ? 600 : 500,
                ...(isSelected && {
                  boxShadow: "0 2px 8px rgba(0, 31, 84, 0.15)",
                }),
              }}
            >
              {t(DISPOSITION_LABELS[key])}
            </Button>
          );
        })}
      </Stack>

      {/* When Admit is selected */}
      {dispositionType === "admit" && (
        <Box
          sx={{
            p: 2,
            borderRadius: "12px",
            backgroundColor: "#f8fafc",
            border: `1px solid ${meridian.border}`,
            display: "flex",
            flexDirection: "column",
            gap: 2,
          }}
        >
          {/* Priority selector */}
          <Box>
            <Typography sx={{ fontSize: "0.8125rem", fontWeight: 600, mb: 1 }}>{t("ipd.admissionPriority")}</Typography>
            <Stack direction="row" spacing={1}>
              {(
                [
                  { key: "routine", label: t("ipd.priorityRoutine"), color: "#3b82f6" },
                  { key: "urgent", label: t("ipd.priorityUrgent"), color: "#f59e0b" },
                  { key: "emergency", label: t("ipd.priorityEmergency"), color: "#ef4444" },
                ] as const
              ).map((p) => {
                const isSelected = priority === p.key;
                return (
                  <Chip
                    key={p.key}
                    label={p.label}
                    onClick={() => setPriority(p.key)}
                    variant={isSelected ? "filled" : "outlined"}
                    sx={{
                      cursor: "pointer",
                      fontWeight: 600,
                      borderColor: p.color,
                      ...(isSelected && {
                        backgroundColor: p.color,
                        color: "#ffffff",
                        "&:hover": { backgroundColor: p.color },
                      }),
                    }}
                  />
                );
              })}
            </Stack>
          </Box>

          {/* Recommended Ward */}
          <TextField
            select
            fullWidth
            size="small"
            required
            label={t("ipd.recommendedWard")}
            value={recommendedWardId}
            onChange={(e) => setRecommendedWardId(e.target.value)}
            helperText={loadingWards ? t("ipd.loadingWards") : t("ipd.selectWardHelper")}
          >
            <MenuItem value="" disabled>
              <em>{t("ipd.selectWardPlaceholder")}</em>
            </MenuItem>
            {orderedWards.map(({ ward, eligibility }) => (
              <MenuItem key={ward.id} value={ward.id} disabled={!eligibility.eligible}>
                {localizeField(ward.name, ward.name_hi)}
                {eligibility.reason ? ` — ${eligibility.reason}` : ""}
              </MenuItem>
            ))}
          </TextField>

          {/* Reason for Admission */}
          <TextField
            fullWidth
            size="small"
            required
            label={t("ipd.admissionIndication")}
            placeholder={t("ipd.ui.eGAcuteSevereAsthmaExacerbation")}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />

          {/* Nursing Handover Notes */}
          <TextField
            fullWidth
            multiline
            rows={2}
            size="small"
            label={t("ipd.handoverNotesInpatient")}
            placeholder={t("ipd.ui.eGStrictIntakeOutputMonitoring")}
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
          />
        </Box>
      )}

      {/* When other disposition types are selected */}
      {dispositionType !== "admit" && (
        <Box
          sx={{
            p: 2,
            borderRadius: "12px",
            backgroundColor: "#f8fafc",
            border: `1px solid ${meridian.border}`,
            display: "flex",
            flexDirection: "column",
            gap: 2,
          }}
        >
          <TextField
            fullWidth
            size="small"
            required
            label={t("ipd.clinicalJustification")}
            placeholder={t("ipd.ui.eGPatientImprovedContinueOral")}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
          <TextField
            fullWidth
            multiline
            rows={2}
            size="small"
            label={t("ipd.additionalDispositionNotes")}
            placeholder={t("ipd.ui.eGRedFlagSymptomsDiscussed")}
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
          />
        </Box>
      )}

      <Stack direction="row" spacing={2} sx={{ justifyContent: "flex-end" }}>
        <Button
          variant="contained"
          size="small"
          disabled={saving}
          onClick={handleSubmit}
          sx={{ ...doctorButtonSx, minWidth: "160px" }}
        >
          {saving ? t("ipd.recordingDisposition") : t("ipd.recordDisposition")}
        </Button>
      </Stack>
    </Box>
  );
}
