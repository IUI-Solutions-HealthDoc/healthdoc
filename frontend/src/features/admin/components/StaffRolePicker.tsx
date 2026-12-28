"use client";

import { useEffect, useState } from "react";
import Autocomplete from "@mui/material/Autocomplete";
import Box from "@mui/material/Box";
import MenuItem from "@mui/material/MenuItem";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";

import { useLocale } from "@/lib/i18n";
import { meridian } from "@/styles/theme";
import { listDepartments, type Department } from "../api/departments";
import { REALM_ROLE_LABELS } from "../constants";
import { designationsFor } from "../designations";
import { blockedBy, needsDepartment } from "../role-policy";
import type { RealmRole } from "../types";
import { FACILITY_STAFF_ROLES, PROFILE_FIELD_LIMITS } from "../validation";

const names = (roles: readonly RealmRole[]) => roles.map((role) => REALM_ROLE_LABELS[role]).join(", ");

/** The roles, department and designation of a new login. Shared by "New user"
 * and "New account request", so both follow the same rules. */
export function StaffRolePicker({
  roles, onRolesChange, departmentId, onDepartmentChange, designation, onDesignationChange, errors, disabled = false,
}: {
  roles: RealmRole[];
  onRolesChange: (roles: RealmRole[]) => void;
  departmentId: string;
  onDepartmentChange: (departmentId: string) => void;
  designation: string;
  onDesignationChange: (designation: string) => void;
  errors: { roles?: string; departmentId?: string; designation?: string };
  disabled?: boolean;
}) {
  const { localizeField, t } = useLocale();
  const [departments, setDepartments] = useState<Department[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);

  useEffect(() => {
    let current = true;
    listDepartments().then(
      (response) => { if (current) setDepartments(response.items.filter((item) => item.is_active)); },
      () => { if (current) setLoadFailed(true); },
    );
    return () => { current = false; };
  }, []);

  const unavailable = FACILITY_STAFF_ROLES.filter((role) => !roles.includes(role) && blockedBy(role, roles).length > 0);
  const reason = (role: RealmRole) => {
    const others = blockedBy(role, roles);
    if (role === "auditor" || others.includes("auditor")) return t("admin.roles.auditorAlone");
    return t("admin.roles.cannotCombine", { role: REALM_ROLE_LABELS[role], others: names(others) });
  };
  const required = needsDepartment(roles);
  const surface = { "& .MuiInputBase-root": { bgcolor: meridian.surface } };

  return (
    <Stack spacing={2}>
      <Box>
        <Autocomplete<RealmRole, true>
          multiple
          disableCloseOnSelect
          size="small"
          disabled={disabled}
          options={[...FACILITY_STAFF_ROLES]}
          value={roles}
          onChange={(_event, next) => onRolesChange(next)}
          getOptionLabel={(role) => REALM_ROLE_LABELS[role]}
          getOptionDisabled={(role) => unavailable.includes(role)}
          renderOption={({ key, ...props }, role) => (
            <li key={key} {...props}>
              <span>
                <span className="block">{REALM_ROLE_LABELS[role]}</span>
                {unavailable.includes(role) ? <span className="block text-xs">{reason(role)}</span> : null}
              </span>
            </li>
          )}
          renderInput={(params) => (
            <TextField
              {...params}
              required
              label={t("admin.ui.applicationRoles")}
              placeholder={roles.length === 0 ? t("admin.roles.choose") : undefined}
              error={Boolean(errors.roles)}
              helperText={errors.roles}
              sx={surface}
            />
          )}
        />
        {unavailable.length > 0 ? (
          <Typography role="status" sx={{ mt: 1, fontSize: "0.75rem", color: meridian.textSecondary }}>
            {roles.includes("auditor")
              ? t("admin.roles.auditorAlone")
              : t("admin.roles.unavailable", { chosen: names(roles), blocked: names(unavailable) })}
          </Typography>
        ) : null}
      </Box>
      <TextField
        select
        fullWidth
        size="small"
        required={required}
        disabled={disabled}
        label={required ? t("monitor.department") : t("admin.ui.departmentOptional")}
        value={departments?.some((item) => item.id === departmentId) ? departmentId : ""}
        onChange={(event) => onDepartmentChange(event.target.value)}
        error={Boolean(errors.departmentId) || loadFailed}
        helperText={
          loadFailed
            ? t("admin.roles.departmentsNotLoaded")
            : errors.departmentId ?? t("admin.roles.departmentHint")
        }
        sx={surface}
      >
        <MenuItem value="">{t("admin.roles.noDepartment")}</MenuItem>
        {(departments ?? []).map((item) => (
          <MenuItem key={item.id} value={item.id}>
            {`${localizeField(item.name, item.name_hi)} (${item.code})`}
          </MenuItem>
        ))}
      </TextField>
      {/* The list follows the roles. Anything else can be typed. */}
      <Autocomplete<string, false, false, true>
        freeSolo
        size="small"
        disabled={disabled}
        options={designationsFor(roles)}
        inputValue={designation}
        onInputChange={(_event, next) => onDesignationChange(next)}
        renderInput={(params) => (
          <TextField
            {...params}
            label={t("common.ui.designation")}
            error={Boolean(errors.designation)}
            helperText={errors.designation ?? t("admin.roles.designationHint")}
            slotProps={{
              ...params.slotProps,
              htmlInput: { ...params.slotProps?.htmlInput, maxLength: PROFILE_FIELD_LIMITS.designation },
            }}
            sx={surface}
          />
        )}
      />
    </Stack>
  );
}
