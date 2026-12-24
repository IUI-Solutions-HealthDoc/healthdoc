"use client";

import { useEffect, useState } from "react";

import { useLocale } from "@/lib/i18n";
import type { MessageKey } from "@/lib/i18n";

import { getAbhaProfile } from "./api";
import type { AbhaProfile } from "./types";

const GENDERS: Partial<Record<string, MessageKey>> = {
  M: "mch.sex.male", F: "mch.sex.female", O: "mch.sex.other", U: "mch.sex.unknown",
};

/** M1 CRT_ABHA_113: the ABHA's own details after linking, as ABDM holds them. */
export function AbhaProfileDetails({ patientId }: { patientId: string }) {
  const { t } = useLocale();
  const [profile, setProfile] = useState<AbhaProfile | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let disposed = false;
    getAbhaProfile(patientId).then(
      (loaded) => { if (!disposed) setProfile(loaded); },
      () => { if (!disposed) setFailed(true); },
    );
    return () => { disposed = true; };
  }, [patientId, attempt]);

  if (failed) {
    return (
      <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
        <span>{t("receptionist.abha.profileFailed")}</span>
        <button type="button" onClick={() => { setFailed(false); setAttempt((n) => n + 1); }} className="underline">{t("common.retry")}</button>
      </div>
    );
  }
  if (!profile) return <p role="status" className="text-sm text-muted-foreground">{t("receptionist.abha.profileLoading")}</p>;

  const gender = profile.gender ? GENDERS[profile.gender.toUpperCase()] : undefined;
  const rows: [MessageKey, string | null][] = [
    ["field.name", profile.name],
    ["field.dob", profile.date_of_birth],
    ["admin.ui.gender", gender ? t(gender) : profile.gender],
    ["field.mobile", profile.mobile],
    ["field.address", profile.address],
    ["field.district", profile.district],
    ["field.state", profile.state],
    ["field.pincode", profile.pincode],
  ];
  return (
    <div className="space-y-2">
      <p className="text-sm font-medium">{t("receptionist.abha.profileTitle")}</p>
      <div className="flex flex-wrap gap-4">
        {profile.photo ? (
          // eslint-disable-next-line @next/next/no-img-element -- a data URI, not an optimisable asset
          <img src={profile.photo} alt={t("receptionist.abha.profilePhoto")} className="h-28 w-24 rounded border border-border object-cover" />
        ) : null}
        <dl className="grid flex-1 grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
          {rows.map(([label, value]) => (value ? (
            <div key={label} className="contents"><dt className="text-muted-foreground">{t(label)}</dt><dd>{value}</dd></div>
          ) : null))}
        </dl>
      </div>
    </div>
  );
}
