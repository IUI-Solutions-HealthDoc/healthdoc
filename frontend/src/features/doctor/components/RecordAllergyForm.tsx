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
import { meridian } from "@/styles/theme";
import { recordAllergy, searchMedicines } from "../api";
import type { Allergy, AllergenType, AllergySeverity, Medicine } from "../types";

const TYPES: Array<{ value: AllergenType; label: string }> = [
  { value: "drug", label: "Drug / medicine" },
  { value: "food", label: "Food" },
  { value: "environmental", label: "Environmental" },
  { value: "other", label: "Other" },
];

const SEVERITIES: Array<{ value: AllergySeverity; label: string }> = [
  { value: "mild", label: "Mild" },
  { value: "moderate", label: "Moderate" },
  { value: "severe", label: "Severe" },
  { value: "anaphylaxis", label: "Anaphylaxis" },
];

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
      setError("Enter what the patient is allergic to.");
      return;
    }
    if (!severity) {
      setError("Choose the severity.");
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
      setError(e instanceof Error ? e.message : "Could not record the allergy.");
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
      <Typography sx={{ fontSize: "0.875rem", fontWeight: 700 }}>Record an allergy</Typography>
      {error && (
        <Alert severity="error" onClose={() => setError(null)}>
          {error}
        </Alert>
      )}
      <Box sx={{ display: "grid", gridTemplateColumns: { xs: "1fr", sm: "1fr 1fr" }, gap: 1.5 }}>
        <TextField
          select
          size="small"
          label="Type"
          value={allergenType}
          onChange={(e) => {
            setAllergenType(e.target.value as AllergenType);
            setMedicine(null);
          }}
        >
          {TYPES.map((o) => (
            <MenuItem key={o.value} value={o.value}>
              {o.label}
            </MenuItem>
          ))}
        </TextField>
        <TextField
          select
          size="small"
          required
          label="Severity"
          value={severity}
          onChange={(e) => setSeverity(e.target.value as AllergySeverity)}
        >
          {SEVERITIES.map((o) => (
            <MenuItem key={o.value} value={o.value}>
              {o.label}
            </MenuItem>
          ))}
        </TextField>
        {allergenType === "drug" && (
          <Box sx={{ gridColumn: { sm: "span 2" } }}>
            <SearchAutocomplete<Medicine>
              label="Match to a medicine (lets prescribing check it)"
              placeholder="Search medicines"
              options={medicineOptions}
              value={medicine}
              onChange={(m) => setMedicine(m)}
              onInputChange={handleSearch}
              loading={searching}
              getOptionLabel={(m) => m.name}
              getOptionSubtext={(m) =>
                m.ingredient_code ? m.generic_name ?? m.ingredient_code : "No ingredient code, cannot be checked"
              }
              isOptionEqualToValue={(a, b) => a.id === b.id}
            />
          </Box>
        )}
        <TextField
          size="small"
          required={allergenType !== "drug" || !medicine}
          label="Allergic to (as the patient describes it)"
          placeholder="e.g. penicillin injection, peanuts"
          value={substance}
          onChange={(e) => setSubstance(e.target.value)}
          sx={{ gridColumn: { sm: "span 2" } }}
        />
        <TextField
          size="small"
          label="Reaction"
          placeholder="e.g. rash, swelling, breathlessness"
          value={reaction}
          onChange={(e) => setReaction(e.target.value)}
        />
        <TextField
          size="small"
          type="date"
          label="Onset date"
          value={onsetDate}
          onChange={(e) => setOnsetDate(e.target.value)}
          slotProps={{ inputLabel: { shrink: true } }}
        />
      </Box>
      <Stack direction="row" spacing={1} sx={{ justifyContent: "flex-end" }}>
        <Button variant="outlined" size="small" onClick={onCancel} disabled={saving}>
          Cancel
        </Button>
        <Button variant="contained" size="small" onClick={() => void handleSave()} disabled={saving}>
          {saving ? "Saving…" : "Save allergy"}
        </Button>
      </Stack>
    </Box>
  );
}
