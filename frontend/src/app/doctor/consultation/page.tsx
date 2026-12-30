"use client";

import { useEffect, useState } from "react";
import Box from "@mui/material/Box";
import CircularProgress from "@mui/material/CircularProgress";
import Typography from "@mui/material/Typography";

import { PageHeading } from "@/components/common/PageHeading";
import { ConsultationWorkspace } from "@/features/doctor";
import { useLocale, translate } from "@/lib/i18n";
import { getPatient, getQueueToken } from "@/features/doctor/api";
import { doctorPageSx } from "@/features/doctor/panelSx";
import type { EncounterContext } from "@/features/doctor/types";
import { api } from "@/lib/api";
import { listEmergencyWorklist } from "@/features/emergency/api";
import { getMe } from "@/features/session/api";
import { ageInDays } from "@/lib/vital-ranges";
import { useAuth } from "@/providers/auth-provider";
import { usePageTitle } from "@/lib/use-page-title";

interface VisitRecord {
  id: string;
  visit_number: string;
  patient_id: string;
  facility_id: string;
  visit_type: string;
  status: string;
  visit_date: string;
}

/**
 * The queue token or visit_id is read from the URL in an effect rather than with
 * `useSearchParams`.
 *
 * `useSearchParams` suspends during prerender, and the Suspense boundary it
 * requires was leaving this route's subtree unhydrated. Reading `window.location`
 * after mount keeps the whole page a normal client tree.
 */
export default function Page() {
  const { t } = useLocale();
  usePageTitle(t("doctor.consultationTitle"));
  // Only a re-run trigger once sign-in settles; never the provider id (see below).
  const { user } = useAuth();
  const [context, setContext] = useState<EncounterContext | null>(null);
  const [message, setMessage] = useState<{ tone: "instruction" | "error"; text: string } | null>(null);

  useEffect(() => {
    let cancelled = false;
    const params = new URLSearchParams(window.location.search);
    const tokenId = params.get("token");
    const visitId = params.get("visit_id");
    const wardRound = params.get("ward_round") === "1";

    if (!tokenId && !visitId) {
      setMessage({
        tone: "instruction",
        text: translate("doctor.msg.openAPatientFromTheLive"),
      });
      setContext(null);
      return;
    }

    void (async () => {
      try {
        // The encounter's provider must be a HealthDoc staff id. The auth user's
        // id is the Keycloak subject, which the backend rightly refuses as
        // provider_not_in_facility — every token-free (emergency, teleconsult,
        // IPD) consultation failed to save with 422 on 29 Sep 2026.
        const me = await getMe();
        if (cancelled) return;
        if (tokenId) {
          const token = await getQueueToken(tokenId);
          if (cancelled) return;
          if (!token) {
            setMessage({ tone: "error", text: translate("doctor.msg.queueTokenNotFound") });
            setContext(null);
            return;
          }
          // The visit number, so the header shows VST-... and not a UUID (QA 12 Oct 2026).
          const tokenVisit = await api<VisitRecord>(`/visits/${token.visit_id}`).catch(() => null);
          if (cancelled) return;
          setMessage(null);
          setContext({
            visit_id: token.visit_id,
            visit_number: tokenVisit?.visit_number ?? null,
            patient_id: token.patient_id,
            patient_name: token.full_name,
            uhid: token.uhid,
            age_years: token.age_years,
            age_days: token.age_days ?? null,
            sex: token.sex,
            provider_user_id: token.provider_user_id || me.id,
            provider_name: token.provider_name || me.full_name || translate("doctor.msg.assignedDoctor"),
            department: token.department ?? "OPD",
            token_display: token.token_display,
          });
        } else if (visitId) {
          const visit = await api<VisitRecord>(`/visits/${visitId}`);
          if (cancelled) return;
          if (!visit) {
            setMessage({ tone: "error", text: translate("doctor.msg.visitNotFound") });
            setContext(null);
            return;
          }
          const patient = await getPatient(visit.patient_id);
          if (cancelled) return;
          if (!patient) {
            setMessage({ tone: "error", text: translate("doctor.msg.patientRecordNotFoundForThis") });
            setContext(null);
            return;
          }
          const isEmergency = visit.visit_type === "emergency";
          const isIpd = visit.visit_type === "ipd";
          // Without the triage the consultation still opens; it only starts empty.
          const triage = isEmergency && !wardRound
            ? (await listEmergencyWorklist().catch(() => [])).find((item) => item.visit_id === visit.id)
            : undefined;
          if (cancelled) return;
          setMessage(null);
          setContext({
            visit_id: visit.id,
            visit_number: visit.visit_number,
            patient_id: patient.id,
            patient_name: patient.full_name,
            uhid: patient.uhid || patient.thid || translate("receptionist.noIdentifier"),
            age_years: patient.age_years ?? null,
            age_days: ageInDays(patient.dob),
            sex: patient.sex || "unknown",
            provider_user_id: me.id,
            provider_name: me.full_name || translate("doctor.msg.attendingDoctor"),
            ward_round: wardRound,
            emergency: isEmergency,
            triage_acuity: triage?.acuity_level ?? null,
            triage_complaint: triage?.chief_complaint ?? null,
            department: wardRound || isIpd ? translate("doctor.msg.inpatient") : isEmergency ? translate("role.emergency") : "OPD",
            token_display: isEmergency && !wardRound ? `EMERGENCY · ${visit.visit_number}` : visit.visit_number,
          });
        }
      } catch (e) {
        if (cancelled) return;
        setMessage({
          tone: "error",
          text: e instanceof Error ? e.message : translate("doctor.msg.failedToLoadEncounterContext"),
        });
        setContext(null);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [user]);

  return (
    <Box sx={doctorPageSx}>
      {message ? (
        <Box
          role={message.tone === "error" ? "alert" : undefined}
          sx={{
            border: "1px solid",
            borderColor: message.tone === "error" ? "error.light" : "divider",
            borderRadius: 2,
            bgcolor: message.tone === "error" ? "rgba(211, 47, 47, 0.08)" : "background.paper",
            p: 3,
          }}
        >
          <Typography component="h1" sx={{ fontSize: "1.25rem", fontWeight: 700 }}>
            {t("doctor.consultationTitle")}
          </Typography>
          <Typography sx={{ mt: 1, color: "text.secondary" }}>{message.text}</Typography>
        </Box>
      ) : !context ? (
        <Box sx={{ display: "flex", justifyContent: "center", py: 6 }}>
          <CircularProgress size={28} />
        </Box>
      ) : (
        <>
          <PageHeading titleKey="doctor.consultationTitle" className="mb-4 space-y-1" />
          <ConsultationWorkspace context={context} />
        </>
      )}
    </Box>
  );
}
