"use client";

import { useState } from "react";
import CloseIcon from "@mui/icons-material/Close";
import Button from "@mui/material/Button";
import Checkbox from "@mui/material/Checkbox";
import Dialog from "@mui/material/Dialog";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import FormControlLabel from "@mui/material/FormControlLabel";
import IconButton from "@mui/material/IconButton";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";

import { toast } from "@/components/ui/toast";
import { meridian } from "@/styles/theme";
import { createAccountRequest } from "../api";
import { REALM_ROLE_LABELS } from "../constants";
import type { RealmRole, UserAccountRequest } from "../types";
import {
  FACILITY_STAFF_ROLES,
  type FieldErrors,
  PROFILE_FIELD_LIMITS,
  optionalEmail,
  optionalMobile,
  validateAccountRequest,
} from "../validation";
import { PhoneInput } from "./PhoneInput";
import { useLocale, translate } from "@/lib/i18n";

type Props = {
  open: boolean;
  onClose: () => void;
  onCreated: (row: UserAccountRequest) => void;
};

export function CreateAccountRequestModal({ open, onClose, onCreated }: Props) {
  const { t } = useLocale();
  const [busy, setBusy] = useState(false);
  const [requested_for_full_name, setName] = useState("");
  const [requested_username, setUsername] = useState("");
  const [justification, setJustification] = useState("");
  const [designation, setDesignation] = useState("");
  const [employee_id, setEmployeeId] = useState("");
  const [email, setEmail] = useState("");
  const [mobile, setMobile] = useState("");
  const [registration_number, setReg] = useState("");
  const [qualification, setQual] = useState("");
  const [roles, setRoles] = useState<RealmRole[]>([]);
  const [errors, setErrors] = useState<FieldErrors>({});

  const clearError = (field: string) => {
    setErrors((current) => {
      if (!current[field]) return current;
      const next = { ...current };
      delete next[field];
      return next;
    });
  };

  const setFieldError = (field: string, message?: string) => {
    setErrors((current) => {
      if (!message) {
        if (!current[field]) return current;
        const next = { ...current };
        delete next[field];
        return next;
      }
      return { ...current, [field]: message };
    });
  };

  const toggleRole = (role: RealmRole) => {
    clearError("roles");
    setRoles((prev) =>
      prev.includes(role) ? prev.filter((r) => r !== role) : [...prev, role],
    );
  };

  const reset = () => {
    setName("");
    setUsername("");
    setJustification("");
    setDesignation("");
    setEmployeeId("");
    setEmail("");
    setMobile("");
    setReg("");
    setQual("");
    setRoles([]);
    setErrors({});
  };

  const handleClose = () => {
    if (busy) return;
    reset();
    onClose();
  };

  const submit = async () => {
    const validationErrors = validateAccountRequest({
      fullName: requested_for_full_name,
      username: requested_username,
      email,
      mobile,
      designation,
      employeeId: employee_id,
      registrationNumber: registration_number,
      qualification,
      justification,
      roles,
    });
    setErrors(validationErrors);
    if (Object.keys(validationErrors).length > 0) {
      toast.error(translate("admin.msg.pleaseCorrectTheHighlightedFieldsBefore2"));
      return;
    }
    setBusy(true);
    try {
      const row = await createAccountRequest({
        // No facility_id: the request is raised at the authenticated user's own
        // facility, derived server-side. This used to send a mock constant.
        requested_for_full_name: requested_for_full_name.trim(),
        requested_username: requested_username.trim(),
        requested_roles: roles,
        designation: designation.trim() || null,
        employee_id: employee_id.trim() || null,
        registration_number: registration_number.trim() || null,
        qualification: qualification.trim() || null,
        email: email.trim() || null,
        mobile: mobile.trim() || null,
        justification: justification.trim(),
      });
      toast.success(translate("admin.msg.accountRequestFiled"));
      onCreated(row);
      reset();
      onClose();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : translate("admin.msg.createFailed"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onClose={handleClose} fullWidth maxWidth="sm">
      <DialogTitle
        sx={{
          fontWeight: 700,
          color: meridian.textPrimary,
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 1,
        }}
      >
        <span>{t("admin.ui.newAccountRequest0028")}</span>
        <IconButton
          aria-label={t("common.close")}
          onClick={handleClose}
          disabled={busy}
          size="small"
          sx={{ color: meridian.textSecondary }}
        >
          <CloseIcon fontSize="small" />
        </IconButton>
      </DialogTitle>
      <DialogContent>
        <Typography sx={{ mb: 2, fontSize: "0.8125rem", color: meridian.textSecondary }}>{t("admin.ui.makerCheckerADifferentUserMust")}</Typography>
        <Stack spacing={1.5}>
          <TextField
            label={t("field.fullName")}
            size="small"
            required
            value={requested_for_full_name}
            onChange={(e) => {
              setName(e.target.value);
              clearError("fullName");
            }}
            slotProps={{ htmlInput: { maxLength: PROFILE_FIELD_LIMITS.full_name } }}
            error={Boolean(errors.fullName)}
            helperText={errors.fullName}
          />
          <TextField
            label={t("admin.ui.username")}
            size="small"
            required
            value={requested_username}
            onChange={(e) => {
              setUsername(e.target.value);
              clearError("username");
            }}
            error={Boolean(errors.username)}
            helperText={errors.username ?? t("admin.ui.lettersNumbersDotsHyphensOrUnderscores")}
          />
          <TextField
            label={t("admin.ui.justification")}
            size="small"
            required
            multiline
            minRows={2}
            value={justification}
            onChange={(e) => {
              setJustification(e.target.value);
              clearError("justification");
            }}
            error={Boolean(errors.justification)}
            helperText={errors.justification ?? t("admin.ui.atLeast10CharactersForThe")}
          />
          <TextField
            label={t("admin.ui.designation")}
            size="small"
            value={designation}
            onChange={(e) => {
              setDesignation(e.target.value);
              clearError("designation");
            }}
            slotProps={{ htmlInput: { maxLength: PROFILE_FIELD_LIMITS.designation } }}
            error={Boolean(errors.designation)}
            helperText={errors.designation}
          />
          <TextField
            label={t("admin.ui.employeeId")}
            size="small"
            value={employee_id}
            onChange={(e) => {
              setEmployeeId(e.target.value);
              clearError("employeeId");
            }}
            slotProps={{ htmlInput: { maxLength: PROFILE_FIELD_LIMITS.employee_id } }}
            error={Boolean(errors.employeeId)}
            helperText={errors.employeeId}
          />
          <TextField
            label={t("admin.ui.email")}
            type="email"
            size="small"
            value={email}
            onChange={(e) => {
              setEmail(e.target.value);
              clearError("email");
            }}
            onBlur={() => setFieldError("email", optionalEmail(email))}
            error={Boolean(errors.email)}
            helperText={errors.email}
          />
          <PhoneInput
            label={t("field.mobile")}
            value={mobile}
            onChange={(nextVal) => {
              setMobile(nextVal);
              clearError("mobile");
            }}
            onBlur={() => setFieldError("mobile", optionalMobile(mobile))}
            error={Boolean(errors.mobile)}
            helperText={errors.mobile ?? t("admin.ui.phoneFormatHint")}
          />
          <TextField
            label={t("admin.ui.registrationNumber2")}
            size="small"
            value={registration_number}
            onChange={(e) => {
              setReg(e.target.value);
              clearError("registrationNumber");
            }}
            slotProps={{ htmlInput: { maxLength: PROFILE_FIELD_LIMITS.registration_number } }}
            error={Boolean(errors.registrationNumber)}
            helperText={errors.registrationNumber}
          />
          <TextField
            label={t("admin.ui.qualification")}
            size="small"
            value={qualification}
            onChange={(e) => {
              setQual(e.target.value);
              clearError("qualification");
            }}
            slotProps={{ htmlInput: { maxLength: PROFILE_FIELD_LIMITS.qualification } }}
            error={Boolean(errors.qualification)}
            helperText={errors.qualification}
          />
          <Typography sx={{ fontSize: "0.8125rem", fontWeight: 600 }}>{t("admin.ui.staffRoles")}</Typography>
          <Typography sx={{ fontSize: "0.75rem", color: meridian.textSecondary }}>{t("admin.ui.multipleRolesAreSupportedPatientAnd")}</Typography>
          <Stack direction="row" useFlexGap sx={{ flexWrap: "wrap", gap: 0.5 }}>
            {FACILITY_STAFF_ROLES.map((role) => (
              <FormControlLabel
                key={role}
                control={
                  <Checkbox
                    size="small"
                    checked={roles.includes(role)}
                    onChange={() => toggleRole(role)}
                  />
                }
                label={REALM_ROLE_LABELS[role]}
              />
            ))}
          </Stack>
          {errors.roles ? (
            <Typography sx={{ fontSize: "0.75rem", color: meridian.danger }}>
              {errors.roles}
            </Typography>
          ) : null}
        </Stack>
      </DialogContent>
      <DialogActions sx={{ px: 3, pb: 2 }}>
        <Button onClick={handleClose} disabled={busy} sx={{ textTransform: "none" }}>{t("common.cancel")}</Button>
        <Button
          variant="contained"
          disabled={busy}
          onClick={() => void submit()}
          sx={{
            textTransform: "none",
            fontWeight: 600,
            borderRadius: "10px",
            bgcolor: meridian.brandPrimary,
          }}
        >{t("admin.ui.submitRequest")}</Button>
      </DialogActions>
    </Dialog>
  );
}
