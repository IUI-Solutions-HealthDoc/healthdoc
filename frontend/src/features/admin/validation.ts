import type { RealmRole, User } from "./types";
import { translate } from "@/lib/i18n";
import { REALM_ROLE_LABELS } from "./constants";
import { blockedBy, needsDepartment } from "./role-policy";

export type FieldErrors = Record<string, string>;

export const FACILITY_STAFF_ROLES: readonly RealmRole[] = [
  "receptionist",
  "doctor",
  "nurse",
  "lab_tech",
  "radiology_tech",
  "pharmacist",
  "emergency",
  "supervisor",
  "billing",
  "admin",
  "hod",
  "auditor",
];

const USERNAME_PATTERN = /^[A-Za-z0-9._-]+$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const E164_MOBILE_PATTERN = /^\+[1-9]\d{6,14}$/;
const INDIAN_MOBILE_PATTERN = /^\+91\d{10}$/;

export const PROFILE_FIELD_LIMITS = {
  full_name: 150,
  designation: 100,
  employee_id: 30,
  registration_number: 50,
  qualification: 100,
} as const;

export function optionalEmail(value: string): string | undefined {
  const next = value.trim();
  if (next && !EMAIL_PATTERN.test(next)) return translate("admin.msg.enterAValidEmailAddress");
  return undefined;
}

export function optionalMobile(value: string): string | undefined {
  const next = value.trim();
  if (!next) return undefined;
  if (next.startsWith("+91")) {
    if (!INDIAN_MOBILE_PATTERN.test(next)) {
      return translate("admin.msg.useIndianE164Format91");
    }
    return undefined;
  }
  if (!E164_MOBILE_PATTERN.test(next)) {
    return translate("admin.msg.enterValidPhoneNumber");
  }
  return undefined;
}

function optionalMaxLength(value: string | null | undefined, max: number, label: string): string | undefined {
  const next = (value ?? "").trim();
  if (next.length > max) {
    return `${label} must be ${max} characters or fewer.`;
  }
  return undefined;
}

function usernameError(value: string): string | undefined {
  const next = value.trim();
  if (!next) return translate("admin.msg.usernameIsRequired");
  if (next.length < 3) return translate("admin.msg.usernameMustBeAtLeast3");
  if (next.length > 100) return translate("admin.msg.usernameMustBeAtMost100");
  if (!USERNAME_PATTERN.test(next)) {
    return translate("admin.msg.useLettersNumbersDotsHyphensOr");
  }
  return undefined;
}

function roleError(roles: RealmRole[]): string | undefined {
  if (roles.length === 0) return translate("admin.msg.selectAtLeastOneStaffRole");
  if (roles.some((role) => !FACILITY_STAFF_ROLES.includes(role))) {
    return translate("admin.msg.patientAndPlatformSuperadminRolesCannot");
  }
  const clash = roles.find((role) => blockedBy(role, roles).length > 0);
  if (clash) {
    if (roles.includes("auditor")) return translate("admin.roles.auditorAlone");
    return translate("admin.roles.cannotCombine", undefined, {
      role: REALM_ROLE_LABELS[clash],
      others: blockedBy(clash, roles).map((role) => REALM_ROLE_LABELS[role]).join(", "),
    });
  }
  return undefined;
}

function departmentError(roles: RealmRole[], departmentId: string): string | undefined {
  if (needsDepartment(roles) && !departmentId) return translate("admin.roles.hodNeedsDepartment");
  return undefined;
}

function compact(errors: FieldErrors): FieldErrors {
  return Object.fromEntries(Object.entries(errors).filter(([, value]) => Boolean(value)));
}

export function validateCreateUser(values: {
  username: string;
  fullName: string;
  email: string;
  mobile: string;
  temporaryPassword: string;
  roles: RealmRole[];
  departmentId: string;
  designation?: string;
  employeeId?: string;
  registrationNumber?: string;
  qualification?: string;
}): FieldErrors {
  const trimmedName = (values.fullName ?? "").trim();
  return compact({
    username: usernameError(values.username) ?? "",
    fullName: !trimmedName
      ? translate("admin.msg.fullNameIsRequired")
      : optionalMaxLength(trimmedName, PROFILE_FIELD_LIMITS.full_name, "Full name") ?? "",
    email: optionalEmail(values.email) ?? "",
    mobile: optionalMobile(values.mobile) ?? "",
    designation: optionalMaxLength(values.designation, PROFILE_FIELD_LIMITS.designation, "Designation") ?? "",
    employeeId: optionalMaxLength(values.employeeId, PROFILE_FIELD_LIMITS.employee_id, "Employee ID") ?? "",
    registrationNumber:
      optionalMaxLength(values.registrationNumber, PROFILE_FIELD_LIMITS.registration_number, "Registration number") ?? "",
    qualification: optionalMaxLength(values.qualification, PROFILE_FIELD_LIMITS.qualification, "Qualification") ?? "",
    temporaryPassword:
      values.temporaryPassword.length >= 8
        ? ""
        : translate("admin.msg.temporaryPasswordMustBeAtLeast"),
    roles: roleError(values.roles) ?? "",
    departmentId: departmentError(values.roles, values.departmentId) ?? "",
  });
}

export function validateAccountRequest(values: {
  fullName: string;
  username: string;
  email: string;
  mobile: string;
  justification: string;
  roles: RealmRole[];
  departmentId: string;
  designation?: string;
  employeeId?: string;
  registrationNumber?: string;
  qualification?: string;
}): FieldErrors {
  const trimmedName = (values.fullName ?? "").trim();
  return compact({
    fullName: !trimmedName
      ? translate("admin.msg.fullNameIsRequired")
      : optionalMaxLength(trimmedName, PROFILE_FIELD_LIMITS.full_name, "Full name") ?? "",
    username: usernameError(values.username) ?? "",
    email: optionalEmail(values.email) ?? "",
    mobile: optionalMobile(values.mobile) ?? "",
    designation: optionalMaxLength(values.designation, PROFILE_FIELD_LIMITS.designation, "Designation") ?? "",
    employeeId: optionalMaxLength(values.employeeId, PROFILE_FIELD_LIMITS.employee_id, "Employee ID") ?? "",
    registrationNumber:
      optionalMaxLength(values.registrationNumber, PROFILE_FIELD_LIMITS.registration_number, "Registration number") ?? "",
    qualification: optionalMaxLength(values.qualification, PROFILE_FIELD_LIMITS.qualification, "Qualification") ?? "",
    justification:
      values.justification.trim().length >= 10
        ? ""
        : translate("admin.msg.explainWhyThisAccountIsNeeded"),
    roles: roleError(values.roles) ?? "",
    departmentId: departmentError(values.roles, values.departmentId) ?? "",
  });
}

export function validateUserProfile(user: User): FieldErrors {
  const registrationErrors: FieldErrors = {};
  const kind = user.registration_identifier_type?.trim() ?? "";
  const system = user.registration_identifier_system?.trim() ?? "";
  if (kind || system) {
    if (!kind || kind.length > 50) registrationErrors.registration_identifier_type = translate("admin.msg.enterTheVerifiedIdentifierTypeUp");
    if (!user.registration_number?.trim() || user.registration_number.trim().length > 50) registrationErrors.registration_number = translate("admin.msg.enterTheClinicianSRealRegistration");
    try {
      const uri = new URL(system);
      if (!/^https?:$/.test(uri.protocol) || !uri.hostname || uri.username || uri.password || uri.search || uri.hash || /\s/.test(system) || system.length > 255) throw new Error("invalid");
    } catch {
      registrationErrors.registration_identifier_system = translate("admin.msg.enterTheIssuingRegistrySHttp");
    }
  }
  const trimmedName = (user.full_name ?? "").trim();
  return compact({
    ...registrationErrors,
    full_name: !trimmedName
      ? translate("admin.msg.fullNameIsRequired")
      : optionalMaxLength(trimmedName, PROFILE_FIELD_LIMITS.full_name, "Full name") ?? "",
    email: optionalEmail(user.email ?? "") ?? "",
    mobile: optionalMobile(user.mobile ?? "") ?? "",
    designation: optionalMaxLength(user.designation, PROFILE_FIELD_LIMITS.designation, "Designation") ?? "",
    employee_id: optionalMaxLength(user.employee_id, PROFILE_FIELD_LIMITS.employee_id, "Employee ID") ?? "",
    registration_number:
      registrationErrors.registration_number ??
      optionalMaxLength(user.registration_number, PROFILE_FIELD_LIMITS.registration_number, "Registration number") ??
      "",
    qualification: optionalMaxLength(user.qualification, PROFILE_FIELD_LIMITS.qualification, "Qualification") ?? "",
  });
}
