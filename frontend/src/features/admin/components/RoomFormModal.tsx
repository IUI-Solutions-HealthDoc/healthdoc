"use client";

import { useState } from "react";
import Alert from "@mui/material/Alert";
import Button from "@mui/material/Button";
import MenuItem from "@mui/material/MenuItem";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";

import { Modal } from "@/components/ui/Modal";
import { ApiError } from "@/lib/api";
import { useLocale } from "@/lib/i18n";
import { createRoom, type Department, type Room } from "../api/departments";

const FORM_ID = "create-room-form";
/** Same characters the server accepts for a room. */
const ROOM_PATTERN = /^[A-Za-z0-9 _./-]+$/;
const SHRUNK = { inputLabel: { shrink: true } };

type Field = "departmentId" | "roomNumber";

/** Mounted only while open, so closing it is what clears the fields. */
export function RoomFormModal({ departments, departmentId, onClose, onCreated }: {
  departments: Department[];
  /** Chosen for the user when they came from that department's row. */
  departmentId: string;
  onClose: () => void;
  onCreated: (room: Room) => void;
}) {
  const { localizeField, t } = useLocale();
  const [values, setValues] = useState<Record<Field, string>>({ departmentId, roomNumber: "" });
  const [errors, setErrors] = useState<Partial<Record<Field, string>>>({});
  const [saveError, setSaveError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const active = departments.filter((department) => department.is_active);

  const setField = (field: Field, value: string) => {
    setValues((current) => ({ ...current, [field]: value }));
    setErrors((current) => ({ ...current, [field]: undefined }));
    setSaveError(null);
  };

  const departmentLabel = (id: string) => {
    const found = active.find((department) => department.id === id);
    return found ? `${localizeField(found.name, found.name_hi)} (${found.code})` : null;
  };

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    const roomNumber = values.roomNumber.trim();
    const next: Partial<Record<Field, string>> = {};
    if (!values.departmentId) next.departmentId = t("admin.msg.selectADepartment");
    if (!roomNumber) next.roomNumber = t("admin.msg.roomNumberOrNameIsRequired");
    else if (!ROOM_PATTERN.test(roomNumber)) next.roomNumber = t("admin.departments.roomInvalid");
    setErrors(next);
    if (Object.keys(next).length > 0) return;
    setBusy(true);
    setSaveError(null);
    try {
      onCreated(await createRoom(values.departmentId, roomNumber));
    } catch (reason) {
      setSaveError(reason instanceof ApiError ? reason.message : t("admin.msg.roomCouldNotBeCreated"));
      setBusy(false);
    }
  }

  return (
    <Modal
      open
      onClose={onClose}
      title={t("admin.departments.createRoom")}
      loading={busy}
      actions={
        <>
          <Button onClick={onClose}>{t("common.cancel")}</Button>
          <Button type="submit" form={FORM_ID} variant="contained">{t("admin.departments.createRoom")}</Button>
        </>
      }
    >
      <form id={FORM_ID} noValidate onSubmit={(event) => void submit(event)}>
        <Stack spacing={2.5} sx={{ pt: 1 }}>
          {saveError ? <Alert severity="error">{saveError}</Alert> : null}
          <TextField
            required
            select
            label={t("monitor.department")}
            value={values.departmentId}
            onChange={(event) => setField("departmentId", event.target.value)}
            error={Boolean(errors.departmentId)}
            helperText={errors.departmentId ?? t("admin.departments.roomDepartmentHelp")}
            slotProps={{
              ...SHRUNK,
              select: {
                displayEmpty: true,
                renderValue: (value) => departmentLabel(value as string) ?? (
                  <Typography component="span" sx={{ color: "text.secondary" }}>
                    {t("admin.departments.selectDepartment")}
                  </Typography>
                ),
              },
            }}
          >
            <MenuItem value="" disabled>{t("admin.departments.selectDepartment")}</MenuItem>
            {active.map((department) => (
              <MenuItem key={department.id} value={department.id}>{departmentLabel(department.id)}</MenuItem>
            ))}
          </TextField>
          <TextField
            required
            autoFocus={Boolean(departmentId)}
            label={t("admin.ui.roomNumberName")}
            value={values.roomNumber}
            onChange={(event) => setField("roomNumber", event.target.value)}
            placeholder={t("admin.departments.roomPlaceholder")}
            error={Boolean(errors.roomNumber)}
            helperText={errors.roomNumber ?? t("admin.departments.roomHelp")}
            slotProps={{ ...SHRUNK, htmlInput: { maxLength: 30 } }}
          />
        </Stack>
      </form>
    </Modal>
  );
}
