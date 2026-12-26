"use client";

import { useEffect, useState } from "react";
import Box from "@mui/material/Box";
import Chip from "@mui/material/Chip";
import MenuItem from "@mui/material/MenuItem";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";

import { useLocale } from "@/lib/i18n";
import { meridian } from "@/styles/theme";
import { listDepartments, type Department } from "../api/departments";
import { REALM_ROLE_LABELS } from "../constants";
import { blockedBy, needsDepartment } from "../role-policy";
import type { RealmRole } from "../types";
import { FACILITY_STAFF_ROLES } from "../validation";

const names = (roles: readonly RealmRole[]) => roles.map((role) => REALM_ROLE_LABELS[role]).join(", ");

/** The roles of a new login and the department it belongs to. Shared by "New
 * user" and "New account request", so both follow the same rules. */
export function StaffRolePicker({ roles, onRolesChange, departmentId, onDepartmentChange, errors, disabled = false }: {
  roles: RealmRole[];
  onRolesChange: (roles: RealmRole[]) => void;
  departmentId: string;
  onDepartmentChange: (departmentId: string) => void;
  errors: { roles?: string; departmentId?: string };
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

  return (
    <Box>
      <Stack direction="row" useFlexGap sx={{ flexWrap: "wrap", gap: 0.75 }}>
        {FACILITY_STAFF_ROLES.map((role) => {
          const selected = roles.includes(role);
          const blocked = unavailable.includes(role);
          return (
            <Tooltip key={role} placement="top" title={blocked ? reason(role) : ""}>
              {/* A disabled chip gets no pointer events, so the tooltip needs an element of its own. */}
              <span>
                <Chip
                  clickable
                  disabled={disabled || blocked}
                  aria-pressed={selected}
                  label={REALM_ROLE_LABELS[role]}
                  onClick={() => onRolesChange(selected ? roles.filter((item) => item !== role) : [...roles, role])}
                  variant={selected ? "filled" : "outlined"}
                  sx={{
                    fontWeight: 600,
                    height: 30,
                    borderColor: selected ? "transparent" : meridian.border,
                    bgcolor: selected ? meridian.brandPrimary : meridian.surface,
                    color: selected ? "#ffffff" : meridian.textPrimary,
                    "&:hover": {
                      bgcolor: selected ? meridian.brandDeep : "#e8eef5",
                    },
                  }}
                />
              </span>
            </Tooltip>
          );
        })}
      </Stack>
      {unavailable.length > 0 ? (
        <Typography role="status" sx={{ mt: 1, fontSize: "0.75rem", color: meridian.textSecondary }}>
          {roles.includes("auditor")
            ? t("admin.roles.auditorAlone")
            : t("admin.roles.unavailable", { chosen: names(roles), blocked: names(unavailable) })}
        </Typography>
      ) : null}
      {errors.roles ? (
        <Typography role="alert" sx={{ mt: 1, fontSize: "0.75rem", color: meridian.danger }}>
          {errors.roles}
        </Typography>
      ) : null}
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
        sx={{ mt: 2, "& .MuiInputBase-root": { bgcolor: meridian.surface } }}
      >
        <MenuItem value="">{t("admin.roles.noDepartment")}</MenuItem>
        {(departments ?? []).map((item) => (
          <MenuItem key={item.id} value={item.id}>
            {`${localizeField(item.name, item.name_hi)} (${item.code})`}
          </MenuItem>
        ))}
      </TextField>
    </Box>
  );
}
