"use client";

import { formatAgeSexShort } from "@/lib/format-age";
import { useEffect, useState } from "react";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Typography from "@mui/material/Typography";
import Link from "next/link";

import { ACUITY_BADGE_KEYS, byUrgency, listEmergencyWorklist, type EmergencyWorklistItem } from "@/features/emergency/api";
import { getMyProfile, type MyProfile } from "@/features/session/api";
import { formatDateTime } from "@/lib/api";
import { meridian } from "@/styles/theme";
import { useLocale } from "@/lib/i18n";
import { doctorPageHeaderSx } from "../panelSx";
import { useDoctorQueue } from "../hooks/useDoctorQueue";
import { BreakGlassGate } from "./BreakGlassGate";
import { DoctorQueuePanel } from "./DoctorQueuePanel";
import { PatientSummarySidebar } from "./PatientSummarySidebar";
import { usePageTitle } from "@/lib/use-page-title";

/**
 * Week 2 — doctor dashboard. Queue worklist + patient summary side-by-side
 * (fixed desktop two-column layout — no responsive breakpoints by design).
 */
/** Old visits are listed apart, and a patient waiting for a bed is the ward's next step. */
const awaitsCare = (arrival: EmergencyWorklistItem) => !arrival.stale && !arrival.admission_ordered;

export function DoctorDashboard() {
  const { t } = useLocale();
  usePageTitle(t("sidebar.doctorQueue"));
  const { patients, loading, error, selected, select } = useDoctorQueue();
  const [emergencyArrivals, setEmergencyArrivals] = useState<EmergencyWorklistItem[]>([]);
  const [profile, setProfile] = useState<MyProfile | null>(null);

  useEffect(() => {
    let cancelled = false;
    const loadProfile = () => {
      getMyProfile()
        .then((data) => {
          if (!cancelled) setProfile(data);
        })
        .catch(() => {});
    };
    loadProfile();
    window.addEventListener("healthdoc:me-updated", loadProfile);
    return () => {
      cancelled = true;
      window.removeEventListener("healthdoc:me-updated", loadProfile);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    listEmergencyWorklist()
      .then((rows) => {
        if (!cancelled) setEmergencyArrivals(rows);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  // Prefer in_service, else waiting/called/recalled, else first row.
  useEffect(() => {
    if (loading || selected || patients.length === 0) return;
    const preferred =
      patients.find((p) => p.status === "in_service") ??
      patients.find(
        (p) => p.status === "waiting" || p.status === "called" || p.status === "recalled",
      ) ??
      patients[0];
    select(preferred);
  }, [loading, patients, selected, select]);

  return (
    <Box sx={{ display: "flex", flexDirection: "column", gap: 2.5 }}>
      <Box sx={doctorPageHeaderSx}>
        <Typography
          sx={{
            m: 0,
            mb: 0.5,
            fontSize: "0.6875rem",
            fontWeight: 700,
            letterSpacing: "0.08em",
            textTransform: "uppercase",
            color: meridian.textSecondary,
          }}
        >{t("doctor.ui.opdEmergencyDoctor")}</Typography>
        <Typography
          component="h1"
          sx={{
            m: 0,
            fontSize: { xs: "1.375rem", md: "1.5rem" },
            fontWeight: 700,
            letterSpacing: "-0.03em",
            color: meridian.textPrimary,
            lineHeight: 1.2,
          }}
        >
          {t("doctor.dashboardTitle")}
        </Typography>
        <Typography
          sx={{
            m: 0,
            mt: 0.6,
            fontSize: "0.875rem",
            color: meridian.textSecondary,
            maxWidth: 560,
            lineHeight: 1.45,
          }}
        >
          {t("doctor.dashboardSubtitle")}
        </Typography>
        {profile ? (
          <Box
            sx={{
              mt: 1.5,
              display: "flex",
              flexWrap: "wrap",
              alignItems: "center",
              gap: 1,
              fontSize: "0.75rem",
              color: meridian.textSecondary,
            }}
          >
            <Box
              component="span"
              sx={{
                px: 1.25,
                py: 0.35,
                borderRadius: "999px",
                bgcolor: "rgba(0, 31, 84, 0.06)",
                color: meridian.textPrimary,
                fontWeight: 600,
              }}
            >
              {profile.full_name}
              {profile.designation ? ` · ${profile.designation}` : ""}
            </Box>
            {profile.department ? (
              <Box component="span" sx={{ px: 1.25, py: 0.35, borderRadius: "999px", bgcolor: meridian.muted }}>
                {profile.department.name}
              </Box>
            ) : null}
            {/* Shown when missing too: a doctor whose number was never entered
                otherwise sees nothing and cannot tell anyone. */}
            <Box component="span" sx={{ px: 1.25, py: 0.35, borderRadius: "999px", bgcolor: meridian.muted }}>
              {t("admin.ui.employeeId2")}: {profile.employee_id || t("doctor.idNotRecorded")}
            </Box>
            <Box component="span" sx={{ px: 1.25, py: 0.35, borderRadius: "999px", bgcolor: meridian.muted }}>
              {t("doctor.medicalRegistrationNumber")}: {profile.registration_number || t("doctor.idNotRecorded")}
            </Box>
            {profile.qualification ? (
              <Box component="span" sx={{ px: 1.25, py: 0.35, borderRadius: "999px", bgcolor: meridian.muted }}>
                {profile.qualification}
              </Box>
            ) : null}
            <Link
              href="/profile"
              className="ml-1 font-semibold text-primary underline underline-offset-2 hover:opacity-80"
            >
              {t("profile.viewMyProfile")}
            </Link>
          </Box>
        ) : null}
      </Box>

      {(() => {
        const old = emergencyArrivals.filter((a) => a.stale);
        return old.length > 0 ? (
          <Alert severity="warning" sx={{ borderRadius: "12px" }}>
            {t("doctor.staleEmergencyVisits", {
              count: old.length,
              visits: old.map((a) => `${a.visit_number} (${formatDateTime(a.arrival_time)})`).join(", "),
            })}
          </Alert>
        ) : null;
      })()}

      {emergencyArrivals.some(awaitsCare) && (
        <Box
          sx={{
            p: 2,
            borderRadius: "12px",
            bgcolor: "rgba(211, 47, 47, 0.08)",
            border: "1px solid",
            borderColor: "error.light",
          }}
        >
          <Typography sx={{ fontWeight: 700, fontSize: "0.9375rem", color: "error.main", mb: 1 }}>{t("doctor.ui.emergencyArrivalsAwaitingCareCount", { count: emergencyArrivals.filter(awaitsCare).length })}</Typography>
          <Box sx={{ display: "flex", flexWrap: "wrap", gap: 1.5 }}>
            {emergencyArrivals.filter(awaitsCare).sort(byUrgency).map((arr) => (
              <Box
                key={arr.visit_id}
                sx={{
                  display: "flex",
                  alignItems: "center",
                  gap: 1.5,
                  p: 1.25,
                  bgcolor: "background.paper",
                  borderRadius: "8px",
                  border: "1px solid",
                  borderColor: "divider",
                }}
              >
                <Box>
                  <Typography sx={{ fontWeight: 600, fontSize: "0.8125rem" }}>
                    {arr.full_name} · {arr.thid ?? arr.uhid}
                  </Typography>
                  <Typography sx={{ fontSize: "0.6875rem", color: "text.secondary" }}>{t("doctor.ui.sexVisitVisitNumberArrivedArrival", { sex: formatAgeSexShort(arr.age_years, arr.sex), visit_number: arr.visit_number, arrival_time: formatDateTime(arr.arrival_time) })}</Typography>
                  <Typography sx={{ fontSize: "0.75rem", fontWeight: 600, overflowWrap: "anywhere" }}>
                    {arr.acuity_level ? t(ACUITY_BADGE_KEYS[arr.acuity_level]) : t("doctor.notTriagedYet")}
                    {arr.seen_at ? ` · ${t("emergency.withDoctor")}` : ""}
                    {arr.chief_complaint ? ` · ${arr.chief_complaint}` : ""}
                  </Typography>
                </Box>
                <Button
                  component={Link}
                  href={`/doctor/consultation?visit_id=${arr.visit_id}`}
                  variant="contained"
                  color="error"
                  size="small"
                  sx={{ textTransform: "none", fontSize: "0.75rem", px: 1.5, py: 0.5 }}
                >{t("doctor.ui.consult")}</Button>
              </Box>
            ))}
          </Box>
        </Box>
      )}

      {error ? (
        <Alert severity="error" sx={{ borderRadius: "12px" }}>
          {error}
        </Alert>
      ) : null}

      <Box
        sx={{
          display: "grid",
          gridTemplateColumns: {
            xs: "minmax(0, 1fr)",
            lg: "minmax(0, 1fr) 300px",
            xl: "minmax(0, 1fr) 320px",
          },
          gap: { xs: 2, xl: 2.5 },
          alignItems: "start",
        }}
      >
        <DoctorQueuePanel
          patients={patients}
          loading={loading}
          selectedId={selected?.id ?? null}
          onSelect={select}
        />
        <Box sx={{ position: "sticky", top: 24 }}>
          <BreakGlassGate patient={selected}>
            <PatientSummarySidebar token={selected} />
          </BreakGlassGate>
        </Box>
      </Box>
    </Box>
  );
}
