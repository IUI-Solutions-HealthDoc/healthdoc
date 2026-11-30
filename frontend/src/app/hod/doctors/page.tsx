"use client";

/**
 * A head of department sees their department's doctors' patients, their own
 * included. A consultant who is also HOD opens in the HOD workspace (role
 * precedence), so without this they had no view of whom they saw.
 */
import { DoctorPatientsView } from "@/features/doctor-view/DoctorPatientsView";

export default function Page() {
  return <DoctorPatientsView pickDoctor />;
}
