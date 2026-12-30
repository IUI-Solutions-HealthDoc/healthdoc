"use client";

import * as React from "react";
import Box from "@mui/material/Box";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import TextField from "@mui/material/TextField";
import MenuItem from "@mui/material/MenuItem";

import { Button } from "@/components/ui/Button";
import { Badge } from "@/components/ui/Badge";
import { toast } from "@/components/ui/toast";
import { useLocale, translate } from "@/lib/i18n";
import { meridian } from "@/styles/theme";
import { doctorPanelSx, doctorButtonSx } from "../panelSx";
import {
  getSpecialtyTemplates,
  getEncounterSpecialty,
  saveEncounterSpecialty,
  type SpecialtyTemplate,
  type SpecialtyTemplateField,
  type SpecialtyTemplateSection,
  type SpecialtyAssessmentRecord,
} from "../api";
import type { ActiveEncounter } from "../types";

export interface SpecialtyEncounterPanelProps {
  encounter: ActiveEncounter;
  /** Opens the child-health form by itself for a child, and nothing for an adult. */
  ageYears?: number | null;
  /** The obstetrics form isn't offered for a man. */
  sex?: string;
}

/** Child health is offered first up to this age. */
const CHILD_MAX_AGE = 14;

export function SpecialtyEncounterPanel({ encounter, ageYears, sex }: SpecialtyEncounterPanelProps) {
  const { t } = useLocale();
  const [templates, setTemplates] = React.useState<SpecialtyTemplate[]>([]);
  const [selectedType, setSelectedType] = React.useState<string>("");
  const [formData, setFormData] = React.useState<Record<string, unknown>>({});
  // One saved assessment per specialty type on this encounter (the API upserts
  // on encounter + specialty_type and returns them as a list).
  const [savedRecords, setSavedRecords] = React.useState<Record<string, SpecialtyAssessmentRecord>>({});
  const [loading, setLoading] = React.useState(true);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);
  const [missingFields, setMissingFields] = React.useState<Set<string>>(new Set());
  const savedRecord = savedRecords[selectedType] ?? null;

  // Load templates and existing assessment
  React.useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    Promise.all([getSpecialtyTemplates(), getEncounterSpecialty(encounter.id)])
      .then(([tmplList, existing]) => {
        if (cancelled) return;
        setTemplates(Array.isArray(tmplList) ? tmplList : []);
        const byType: Record<string, SpecialtyAssessmentRecord> = {};
        for (const rec of Array.isArray(existing) ? existing : []) byType[rec.specialty_type] = rec;
        setSavedRecords(byType);
        const first = Array.isArray(existing) && existing.length > 0 ? existing[0] : null;
        if (first) {
          setSelectedType(first.specialty_type);
          setFormData(first.clinical_data || {});
        } else {
          const child = typeof ageYears === "number" && ageYears <= CHILD_MAX_AGE;
          setSelectedType(child && tmplList.some((item) => item.specialty_type === "pediatric") ? "pediatric" : "");
          setFormData({});
        }
      })
      .catch((err) => {
        if (!cancelled) {
          const msg = err instanceof Error ? err.message : t("doctor.toast.loadSpecialtyTemplatesFailed");
          setLoadError(msg);
          toast.error(msg);
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [ageYears, encounter.id, t]);

  const activeTemplate = templates.find((t) => t.specialty_type === selectedType);

  const handleFieldChange = (fieldName: string, val: unknown) => {
    setFormData((prev) => ({
      ...prev,
      [fieldName]: val,
    }));
    setMissingFields((prev) => {
      if (!prev.has(fieldName)) return prev;
      const next = new Set(prev);
      next.delete(fieldName);
      return next;
    });
  };

  const handleSave = async () => {
    if (activeTemplate) {
      const missing: SpecialtyTemplateField[] = [];
      for (const section of activeTemplate.sections) {
        for (const field of section.fields) {
          if (!field.required) continue;
          const val = formData[field.name];
          const isEmpty =
            val === undefined ||
            val === null ||
            (typeof val === "string" && val.trim() === "") ||
            (Array.isArray(val) && val.length === 0);
          if (isEmpty) {
            missing.push(field);
          }
        }
      }
      if (missing.length > 0) {
        setMissingFields(new Set(missing.map((f) => f.name)));
        toast.error(
          `Please fill required field${missing.length > 1 ? "s" : ""}: ${missing.map((f) => f.label).join(", ")}`,
        );
        return;
      }
    }
    setMissingFields(new Set());
    setSaving(true);
    try {
      const record = await saveEncounterSpecialty(encounter.id, selectedType, formData);
      setSavedRecords((prev) => ({ ...prev, [record.specialty_type]: record }));
      toast.success(
        t("doctor.toast.specialtyAssessmentSaved", {
          title: activeTemplate?.title ?? translate("doctor.msg.specialty"),
        }),
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("doctor.toast.saveSpecialtyAssessmentFailed"));
    } finally {
      setSaving(false);
    }
  };

  const handleTypeSelect = (type: string) => {
    if (type === selectedType) return;
    setSelectedType(type);
    setMissingFields(new Set());
    setFormData(savedRecords[type]?.clinical_data || {});
  };

  const renderField = (field: SpecialtyTemplateField) => {
    const raw = formData[field.name];
    const isMissing = missingFields.has(field.name);
    const label = field.label + (field.unit ? ` (${field.unit})` : "");
    const helper = isMissing ? "This field is required" : field.help_text;

    if (field.type === "boolean") {
      const v = raw === true ? "yes" : raw === false ? "no" : "";
      return (
        <TextField
          key={field.name}
          select
          required={field.required}
          error={isMissing}
          label={label}
          value={v}
          onChange={(e) =>
            handleFieldChange(field.name, e.target.value === "" ? undefined : e.target.value === "yes")
          }
          size="small"
          fullWidth
          helperText={helper}
        >
          <MenuItem value="">{t("doctor.specialtySelectOption")}</MenuItem>
          <MenuItem value="yes">Yes</MenuItem>
          <MenuItem value="no">No</MenuItem>
        </TextField>
      );
    }

    if ((field.type === "select" || field.type === "multiselect") && field.options) {
      const multiple = field.type === "multiselect";
      const value = multiple
        ? Array.isArray(raw)
          ? (raw as string[])
          : []
        : typeof raw === "string"
          ? raw
          : "";
      return (
        <TextField
          key={field.name}
          select
          required={field.required}
          error={isMissing}
          label={label}
          value={value}
          onChange={(e) => handleFieldChange(field.name, e.target.value)}
          size="small"
          fullWidth
          helperText={helper}
          slotProps={multiple ? { select: { multiple: true } } : undefined}
        >
          {!multiple && <MenuItem value="">{t("doctor.specialtySelectOption")}</MenuItem>}
          {field.options.map((opt) => (
            <MenuItem key={opt.value} value={opt.value}>
              {opt.label}
            </MenuItem>
          ))}
        </TextField>
      );
    }

    const val = typeof raw === "string" || typeof raw === "number" ? raw : "";

    if (field.type === "textarea") {
      return (
        <Box key={field.name} sx={{ gridColumn: { sm: "span 2" } }}>
          <TextField
            required={field.required}
            error={isMissing}
            label={label}
            multiline
            rows={2}
            value={val}
            onChange={(e) => handleFieldChange(field.name, e.target.value)}
            size="small"
            fullWidth
            helperText={helper}
          />
        </Box>
      );
    }

    return (
      <TextField
        key={field.name}
        required={field.required}
        error={isMissing}
        type={field.type === "number" ? "number" : field.type === "date" ? "date" : "text"}
        label={label}
        value={val}
        onChange={(e) => handleFieldChange(field.name, e.target.value)}
        size="small"
        fullWidth
        slotProps={field.type === "date" ? { inputLabel: { shrink: true } } : undefined}
        helperText={helper}
      />
    );
  };

  return (
    <Box sx={{ ...doctorPanelSx, display: "flex", flexDirection: "column", gap: 2 }}>
      <Stack direction="row" spacing={2} sx={{ alignItems: "flex-start", justifyContent: "space-between" }}>
        <Box>
          <Typography sx={{ fontSize: "1.0625rem", fontWeight: 700 }}>{t("doctor.specialtyTitle")}</Typography>
          <Typography sx={{ fontSize: "0.8125rem", color: meridian.textSecondary, mt: 0.25 }}>
            {t("doctor.specialtySubtitle")}
          </Typography>
        </Box>
        <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
          {savedRecord && savedRecord.specialty_type === selectedType && (
            <Badge variant="secondary">{t("doctor.diagnosisSavedBadge")}</Badge>
          )}
          <Button
            variant="contained"
            size="small"
            sx={doctorButtonSx}
            disabled={loading || saving || !activeTemplate}
            onClick={() => void handleSave()}
          >
            {saving ? t("doctor.statusSaving") : t("doctor.specialtySaveAssessment")}
          </Button>
        </Stack>
      </Stack>

      {/* Specialty Switcher Tabs */}
      <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap", gap: 1 }}>
        {[
          { id: "pediatric", label: t("doctor.specialtyPediatric"), icon: "🧸" },
          { id: "cardiology", label: t("doctor.specialtyCardiology"), icon: "❤️" },
          { id: "obstetrics", label: t("doctor.specialtyObstetrics"), icon: "🤰" },
        ].filter((spec) => spec.id !== "obstetrics" || sex !== "male" || savedRecords.obstetrics).map((spec) => {
          const isSelected = selectedType === spec.id;
          return (
            <Box
              key={spec.id}
              component="button"
              type="button"
              onClick={() => handleTypeSelect(spec.id)}
              sx={{
                px: 2,
                py: 1,
                borderRadius: "8px",
                fontSize: "0.8125rem",
                fontWeight: 600,
                cursor: "pointer",
                display: "inline-flex",
                alignItems: "center",
                gap: 1,
                border: `1px solid ${isSelected ? meridian.brandPrimary : meridian.border}`,
                backgroundColor: isSelected ? `${meridian.brandPrimary}12` : "transparent",
                color: isSelected ? meridian.brandPrimary : meridian.textSecondary,
                transition: "all 0.15s ease",
                "&:hover": {
                  borderColor: meridian.brandPrimary,
                },
              }}
            >
              <span>{spec.icon}</span>
              <span>{spec.label}</span>
            </Box>
          );
        })}
      </Stack>

      {loading ? (
        <Typography sx={{ fontSize: "0.8125rem", color: meridian.textSecondary }}>
          {t("doctor.specialtyLoadingTemplate")}
        </Typography>
      ) : loadError ? (
        <Typography role="alert" sx={{ fontSize: "0.8125rem", color: meridian.danger }}>
          {loadError}
        </Typography>
      ) : activeTemplate ? (
        <Box
          sx={{
            p: 2,
            borderRadius: "12px",
            border: `1px solid ${meridian.border}`,
            backgroundColor: meridian.surface,
            display: "flex",
            flexDirection: "column",
            gap: 2,
          }}
        >
          <Typography sx={{ fontSize: "0.875rem", fontWeight: 600, color: meridian.brandPrimary }}>
            {activeTemplate.title}
          </Typography>
          <Typography sx={{ fontSize: "0.75rem", color: meridian.textSecondary }}>
            {activeTemplate.description}
          </Typography>

          {activeTemplate.sections.map((section: SpecialtyTemplateSection) => (
            <Box key={section.title} sx={{ display: "flex", flexDirection: "column", gap: 1 }}>
              <Typography sx={{ fontSize: "0.8125rem", fontWeight: 700 }}>{section.title}</Typography>
              {section.description ? (
                <Typography sx={{ fontSize: "0.75rem", color: meridian.textSecondary }}>
                  {section.description}
                </Typography>
              ) : null}
              <Box
                sx={{
                  display: "grid",
                  gridTemplateColumns: { xs: "1fr", sm: "1fr 1fr" },
                  gap: 2,
                }}
              >
                {section.fields.map((field: SpecialtyTemplateField) => renderField(field))}
              </Box>
            </Box>
          ))}
        </Box>
      ) : (
        <Typography sx={{ fontSize: "0.8125rem", color: meridian.textSecondary }}>{t("doctor.specialtyChoose")}</Typography>
      )}
    </Box>
  );
}
