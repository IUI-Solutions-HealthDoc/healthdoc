"use client";

import { useState } from "react";
import Alert from "@mui/material/Alert";
import Button from "@mui/material/Button";
import Checkbox from "@mui/material/Checkbox";
import FormControlLabel from "@mui/material/FormControlLabel";
import FormHelperText from "@mui/material/FormHelperText";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";

import { Modal } from "@/components/ui/Modal";
import { ApiError } from "@/lib/api";
import { useLocale } from "@/lib/i18n";
import { createDepartment, updateDepartment, type Department } from "../api/departments";

const FORM_ID = "department-form";
const SHRUNK = { inputLabel: { shrink: true } };

type Field = "name" | "nameHi" | "code";

/** Mounted only while open, so closing it is what clears the fields. */
export function DepartmentFormModal({ department, onClose, onSaved }: {
  /** The one to correct. Without it the form makes a new department. */
  department?: Department;
  onClose: () => void;
  onSaved: (department: Department) => void;
}) {
  const { t } = useLocale();
  const [values, setValues] = useState<Record<Field, string>>({
    name: department?.name ?? "",
    nameHi: department?.name_hi ?? "",
    code: department?.code ?? "",
  });
  const [takesAppointments, setTakesAppointments] = useState(department?.takes_appointments ?? true);
  const [errors, setErrors] = useState<Partial<Record<Field, string>>>({});
  const [saveError, setSaveError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const setField = (field: Field, value: string) => {
    setValues((current) => ({ ...current, [field]: value }));
    setErrors((current) => ({ ...current, [field]: undefined }));
    setSaveError(null);
  };

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    const name = values.name.trim();
    const code = values.code.trim();
    const next: Partial<Record<Field, string>> = {};
    if (name.length < 2) next.name = t("admin.msg.departmentNameMustBeAtLeast");
    // An older code outside the pattern may stay as it is while a name is corrected.
    if (code !== department?.code && !/^[A-Z0-9_-]{2,12}$/.test(code)) next.code = t("admin.msg.codeMustBe212Letters");
    setErrors(next);
    if (Object.keys(next).length > 0) return;
    setBusy(true);
    setSaveError(null);
    try {
      const nameHi = values.nameHi.trim() || null;
      onSaved(
        department
          // null clears the Hindi name; leaving it out would keep the old one.
          ? await updateDepartment(department.id, {
              name, name_hi: nameHi, takes_appointments: takesAppointments, ...(code === department.code ? {} : { code }),
            })
          : await createDepartment(name, code, nameHi, takesAppointments),
      );
    } catch (reason) {
      setSaveError(reason instanceof ApiError
        ? reason.message
        : t(department ? "admin.msg.departmentUpdateFailed" : "admin.msg.departmentCouldNotBeCreated"));
      setBusy(false);
    }
  }

  const title = department ? t("admin.departments.editDepartment") : t("admin.departments.createDepartment");

  return (
    <Modal
      open
      onClose={onClose}
      title={title}
      loading={busy}
      actions={
        <>
          <Button onClick={onClose}>{t("common.cancel")}</Button>
          <Button type="submit" form={FORM_ID} variant="contained">{department ? t("common.save") : title}</Button>
        </>
      }
    >
      <form id={FORM_ID} noValidate onSubmit={(event) => void submit(event)}>
        <Stack spacing={2.5} sx={{ pt: 1 }}>
          {saveError ? <Alert severity="error">{saveError}</Alert> : null}
          <TextField
            required
            autoFocus
            label={t("field.name")}
            value={values.name}
            onChange={(event) => setField("name", event.target.value)}
            placeholder={t("admin.departments.namePlaceholder")}
            error={Boolean(errors.name)}
            helperText={errors.name ?? t("admin.departments.nameHelp")}
            slotProps={{ ...SHRUNK, htmlInput: { maxLength: 100 } }}
          />
          <TextField
            label={t("admin.departments.nameHi")}
            value={values.nameHi}
            onChange={(event) => setField("nameHi", event.target.value)}
            placeholder={t("admin.departments.nameHiPlaceholder")}
            helperText={t("admin.departments.nameHiHint")}
            slotProps={{ ...SHRUNK, htmlInput: { maxLength: 100, lang: "hi" } }}
          />
          <TextField
            required
            label={t("immunization.col.code")}
            value={values.code}
            onChange={(event) => setField("code", event.target.value.toUpperCase())}
            placeholder={t("admin.departments.codePlaceholder")}
            error={Boolean(errors.code)}
            helperText={errors.code ?? t("admin.departments.codeHelp")}
            slotProps={{ ...SHRUNK, htmlInput: { maxLength: Math.max(12, department?.code.length ?? 0), autoCapitalize: "characters" } }}
          />
          <div>
            <FormControlLabel
              control={
                <Checkbox
                  name="takes_appointments"
                  checked={takesAppointments}
                  onChange={(event) => setTakesAppointments(event.target.checked)}
                />
              }
              label={t("admin.departments.takesAppointments")}
            />
            <FormHelperText>{t("admin.departments.takesAppointmentsHelp")}</FormHelperText>
          </div>
        </Stack>
      </form>
    </Modal>
  );
}
