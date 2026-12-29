"use client";

import * as React from "react";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import MenuItem from "@mui/material/MenuItem";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";

import { Button } from "@/components/ui/Button";
import { SearchAutocomplete } from "@/components/ui/SearchAutocomplete";
import { localToday } from "@/lib/dates";
import { useLocale } from "@/lib/i18n";
import { meridian } from "@/styles/theme";
import { recordAllergy, searchMedicines } from "../api";
import type { Allergy, AllergenType, AllergySeverity, Medicine } from "../types";

const TYPES: AllergenType[] = ["drug", "food", "environmental", "other"];

const SEVERITIES: AllergySeverity[] = ["mild", "moderate", "severe", "anaphylaxis"];

/**
 * Record an allergy from the consultation.
 *
 * The banner told the doctor to "confirm with the patient before prescribing"
 * but nowhere in the app could the answer be written down. For a drug, picking
 * the medicine copies its ingredient code, which is what the prescribing check
 * matches on; free text alone is kept but can only ever be shown, not checked.
 */
export function RecordAllergyForm({
  patientId,
  onSaved,
  onCancel,
}: {
  patientId: string;
  onSaved: (allergy: Allergy) => void;
  onCancel: () => void;
}) {
  const { t } = useLocale();
  const [allergenType, setAllergenType] = React.useState<AllergenType>("drug");
  const [substance, setSubstance] = React.useState("");
  const [medicine, setMedicine] = React.useState<Medicine | null>(null);
  const [medicineOptions, setMedicineOptions] = React.useState<Medicine[]>([]);
  const [searching, setSearching] = React.useState(false);
  const [severity, setSeverity] = React.useState<AllergySeverity | "">("");
  const [reaction, setReaction] = React.useState("");
  const [onsetDate, setOnsetDate] = React.useState("");
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  // One key per form instance: a retry after a network failure must not
  // record the allergy twice.
  const idemKey = React.useRef<string>(crypto.randomUUID());
  const searchSeq = React.useRef(0);

  const handleSearch = (q: string) => {
    const seq = ++searchSeq.current;
    if (!q.trim()) {
      setMedicineOptions([]);
      return;
    }
    setSearching(true);
    searchMedicines(q)
      .then((rows) => {
        if (seq === searchSeq.current) setMedicineOptions(rows);
      })
      .catch(() => {
        if (seq === searchSeq.current) setMedicineOptions([]);
      })
      .finally(() => {
        if (seq === searchSeq.current) setSearching(false);
      });
  };

  const handleSave = async () => {
    setError(null);
    const text = substance.trim() || medicine?.generic_name || medicine?.name || "";
    if (!text) {
      setError(t("doctor.allergyForm.needSubstance"));
      return;
    }
    if (!severity) {
      setError(t("doctor.allergyForm.needSeverity"));
      return;
    }
    if (onsetDate > localToday()) {
      setError(t("doctor.allergyForm.onsetInFuture"));
      return;
    }
    setSaving(true);
    try {
      const saved = await recordAllergy(
        {
          patient_id: patientId,
          allergen_type: allergenType,
          substance_text: text,
          ingredient_code: allergenType === "drug" ? medicine?.ingredient_code ?? null : null,
          inventory_item_id: allergenType === "drug" ? medicine?.id ?? null : null,
          reaction: reaction.trim() || null,
          severity,
          onset_date: onsetDate || null,
        },
        idemKey.current,
      );
      onSaved(saved);
    } catch (e) {
      setError(e instanceof Error ? e.message : t("doctor.allergyForm.failed"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Box
      sx={{
        mt: 1.5,
        p: 2,
        borderRadius: "12px",
        backgroundColor: meridian.surface,
        border: `1px solid ${meridian.border}`,
        display: "flex",
        flexDirection: "column",
        gap: 1.5,
      }}
    >
      <Typography sx={{ fontSize: "0.875rem", fontWeight: 700 }}>{t("doctor.allergyForm.title")}</Typography>
      {error && (
        <Alert severity="error" onClose={() => setError(null)}>
          {error}
        </Alert>
      )}
      <Box sx={{ display: "grid", gridTemplateColumns: { xs: "1fr", sm: "1fr 1fr" }, gap: 1.5 }}>
        <TextField
          select
          size="small"
          label={t("doctor.allergyForm.type")}
          value={allergenType}
          onChange={(e) => {
            setAllergenType(e.target.value as AllergenType);
            setMedicine(null);
          }}
        >
          {TYPES.map((value) => (
            <MenuItem key={value} value={value}>
              {t(`doctor.allergyForm.type.${value}`)}
            </MenuItem>
          ))}
        </TextField>
        <TextField
          select
          size="small"
          required
          label={t("doctor.allergyForm.severity")}
          value={severity}
          onChange={(e) => setSeverity(e.target.value as AllergySeverity)}
        >
          {SEVERITIES.map((value) => (
            <MenuItem key={value} value={value}>
              {t(`doctor.allergyForm.severity.${value}`)}
            </MenuItem>
          ))}
        </TextField>
        {allergenType === "drug" && (
          <Box sx={{ gridColumn: { sm: "span 2" } }}>
            <SearchAutocomplete<Medicine>
              label={t("doctor.allergyForm.match")}
              placeholder={t("doctor.allergyForm.searchMedicines")}
              options={medicineOptions}
              value={medicine}
              onChange={(m) => setMedicine(m)}
              onInputChange={handleSearch}
              loading={searching}
              getOptionLabel={(m) => m.name}
              getOptionSubtext={(m) =>
                m.ingredient_code ? m.generic_name ?? m.ingredient_code : t("doctor.allergyForm.noCode")
              }
              isOptionEqualToValue={(a, b) => a.id === b.id}
            />
          </Box>
        )}
        <TextField
          size="small"
          required={allergenType !== "drug" || !medicine}
          label={t("doctor.allergyForm.substance")}
          placeholder={t("doctor.allergyForm.substanceHint")}
          value={substance}
          onChange={(e) => setSubstance(e.target.value)}
          sx={{ gridColumn: { sm: "span 2" } }}
        />
        <TextField
          size="small"
          label={t("doctor.allergyForm.reaction")}
          placeholder={t("doctor.allergyForm.reactionHint")}
          value={reaction}
          onChange={(e) => setReaction(e.target.value)}
        />
        <TextField
          size="small"
          type="date"
          label={t("doctor.allergyForm.onset")}
          value={onsetDate}
          onChange={(e) => setOnsetDate(e.target.value)}
          slotProps={{ inputLabel: { shrink: true }, htmlInput: { max: localToday() } }}
        />
      </Box>
      <Stack direction="row" spacing={1} sx={{ justifyContent: "flex-end" }}>
        <Button variant="outlined" size="small" onClick={onCancel} disabled={saving}>
          {t("common.cancel")}
        </Button>
        <Button variant="contained" size="small" onClick={() => void handleSave()} disabled={saving}>
          {saving ? t("common.saving") : t("doctor.allergyForm.save")}
        </Button>
      </Stack>
    </Box>
  );
}
