"use client";

import * as React from "react";
import Box from "@mui/material/Box";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";

import { useLocale } from "@/lib/i18n";
import { meridian } from "@/styles/theme";
import { toast } from "@/components/ui/toast";
import { Button } from "@/components/ui/Button";
import { listAllergies } from "../api";
import { RecordAllergyForm } from "./RecordAllergyForm";
import type { Allergy } from "../types";

/**
 * Standing allergy banner for the whole consultation.
 *
 * Loaded when the screen opens, not when prescribing starts: the doctor should
 * know about an anaphylaxis before choosing a drug, not after. This is
 * informational — the blocking check happens per item at prescribing time.
 *
 * An allergy with no ingredient_code is called out explicitly, because it
 * cannot be matched automatically and silence would read as "checked and clear".
 */
export function PatientAllergyBanner({ patientId, canRecord = true }: {
  patientId: string;
  /** False where the signed-in role may read allergies but not add one (pharmacist). */
  canRecord?: boolean;
}) {
  const { t } = useLocale();
  const [allergies, setAllergies] = React.useState<Allergy[]>([]);
  const [loaded, setLoaded] = React.useState(false);

  const [error, setError] = React.useState<string | null>(null);
  const [adding, setAdding] = React.useState(false);
  const [reloadKey, setReloadKey] = React.useState(0);

  React.useEffect(() => {
    let alive = true;
    setError(null);
    void listAllergies(patientId)
      .then((rows) => {
        if (!alive) return;
        setAllergies(rows);
        setLoaded(true);
      })
      .catch((e: unknown) => {
        if (!alive) return;
        // A failed allergy read must be loud. Showing nothing would let the
        // clinician assume the patient has no allergies.
        setError(e instanceof Error ? e.message : t("doctor.errLoadAllergies"));
        setLoaded(true);
      });
    return () => {
      alive = false;
    };
  }, [patientId, reloadKey, t]);

  // Shown wherever a medicine is prescribed, dispensed or given. POST /allergies
  // allows doctor, nurse and admin, and the server remains the authority.
  const action = !canRecord ? null : adding ? (
      <RecordAllergyForm
        patientId={patientId}
        onCancel={() => setAdding(false)}
        onSaved={(a) => {
          setAdding(false);
          toast.success(t("doctor.toastAllergyRecorded", { substance: a.substance_text }));
          setReloadKey((k) => k + 1);
        }}
      />
    ) : (
      <Box sx={{ mt: 1 }}>
        <Button variant="outlined" size="small" onClick={() => setAdding(true)}>
          {t("doctor.ui.recordAllergyButton")}
        </Button>
      </Box>
    );

  // Never render nothing: a blank space where allergies belong reads as
  // "no allergies", which is exactly the failure this banner exists to prevent.
  if (!loaded) {
    return (
      <Box
        sx={{
          px: 2,
          py: 1.25,
          borderRadius: "16px",
          backgroundColor: meridian.muted,
          border: `1px solid ${meridian.border}`,
        }}
      >
        <Typography sx={{ fontSize: "0.8125rem", color: meridian.textSecondary }}>
          {t("doctor.loadingAllergies")}
        </Typography>
      </Box>
    );
  }

  if (error) {
    return (
      <Box
        sx={{
          px: 2,
          py: 1.25,
          borderRadius: "16px",
          backgroundColor: "#fee2e2",
          border: "1px solid rgb(185 28 28 / 0.22)",
        }}
      >
        <Typography sx={{ fontSize: "0.8125rem", color: meridian.textPrimary }}>
          <strong>{t("doctor.allergyLoadFailedBanner")}</strong> ({error})
        </Typography>
        {action}
      </Box>
    );
  }

  const absolute = allergies.some((a) => a.severity === "anaphylaxis");
  const uncoded = allergies.filter((a) => !a.ingredient_code).length;

  if (allergies.length === 0) {
    return (
      <Box
        sx={{
          px: 2,
          py: 1.25,
          borderRadius: "16px",
          backgroundColor: meridian.muted,
          border: `1px solid ${meridian.border}`,
        }}
      >
        <Typography sx={{ fontSize: "0.8125rem", color: meridian.textSecondary }}>
          <strong>{t("doctor.ui.noAllergiesRecorded")}</strong>{" "}{t("doctor.ui.forThisPatientConfirmWithThe")}</Typography>
        {action}
      </Box>
    );
  }

  return (
    <Box
      sx={{
        px: 2,
        py: 1.5,
        borderRadius: "16px",
        backgroundColor: absolute ? "#fee2e2" : "#fef3c7",
        border: `1px solid ${absolute ? "rgb(185 28 28 / 0.22)" : "rgb(180 83 9 / 0.22)"}`,
      }}
    >
      <Typography
        sx={{
          fontSize: "0.6875rem",
          fontWeight: 700,
          letterSpacing: "0.06em",
          textTransform: "uppercase",
          color: absolute ? meridian.danger : meridian.warning,
          mb: 0.75,
        }}
      >{t("doctor.ui.allergiesOnRecord")}</Typography>

      <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap", gap: 0.75 }}>
        {allergies.map((a) => {
          const hard = a.severity === "anaphylaxis";
          return (
            <Box
              key={a.id}
              sx={{
                px: 1,
                py: 0.4,
                borderRadius: "8px",
                backgroundColor: meridian.surface,
                border: `1px solid ${hard ? "rgb(185 28 28 / 0.3)" : meridian.border}`,
              }}
            >
              <Typography
                sx={{
                  fontSize: "0.8125rem",
                  fontWeight: 600,
                  color: hard ? meridian.danger : meridian.textPrimary,
                }}
              >
                {a.substance_text}
              </Typography>
              <Typography sx={{ fontSize: "0.6875rem", color: meridian.textSecondary }}>
                {a.severity}
                {a.reaction ? ` · ${a.reaction}` : ""}
              </Typography>
            </Box>
          );
        })}
      </Stack>

      {uncoded > 0 && (
        <Typography sx={{ fontSize: "0.75rem", color: meridian.textPrimary, mt: 1 }}>
          {uncoded}{" "}{t("doctor.ui.ofThese")}{" "}{uncoded === 1 ? "has" : "have"}{" "}{t("doctor.ui.noIngredientCode")}{" "}
          <strong>{t("doctor.ui.theyCannotBeCheckedAutomaticallyWhen")}</strong>
        </Typography>
      )}
      {action}
    </Box>
  );
}
