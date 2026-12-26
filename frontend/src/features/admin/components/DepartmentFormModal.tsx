"use client";

import { useState } from "react";
import Alert from "@mui/material/Alert";
import Button from "@mui/material/Button";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";

import { Modal } from "@/components/ui/Modal";
import { ApiError } from "@/lib/api";
import { useLocale } from "@/lib/i18n";
import { createDepartment, type Department } from "../api/departments";

const FORM_ID = "create-department-form";
const SHRUNK = { inputLabel: { shrink: true } };

type Field = "name" | "nameHi" | "code";

/** Mounted only while open, so closing it is what clears the fields. */
export function DepartmentFormModal({ onClose, onCreated }: {
  onClose: () => void;
  onCreated: (department: Department) => void;
}) {
  const { t } = useLocale();
  const [values, setValues] = useState<Record<Field, string>>({ name: "", nameHi: "", code: "" });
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
    if (!/^[A-Z0-9_-]{2,12}$/.test(code)) next.code = t("admin.msg.codeMustBe212Letters");
    setErrors(next);
    if (Object.keys(next).length > 0) return;
    setBusy(true);
    setSaveError(null);
    try {
      onCreated(await createDepartment(name, code, values.nameHi.trim() || null));
    } catch (reason) {
      setSaveError(reason instanceof ApiError ? reason.message : t("admin.msg.departmentCouldNotBeCreated"));
      setBusy(false);
    }
  }

  return (
    <Modal
      open
      onClose={onClose}
      title={t("admin.departments.createDepartment")}
      loading={busy}
      actions={
        <>
          <Button onClick={onClose}>{t("common.cancel")}</Button>
          <Button type="submit" form={FORM_ID} variant="contained">{t("admin.departments.createDepartment")}</Button>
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
            slotProps={{ ...SHRUNK, htmlInput: { maxLength: 12, autoCapitalize: "characters" } }}
          />
        </Stack>
      </form>
    </Modal>
  );
}
