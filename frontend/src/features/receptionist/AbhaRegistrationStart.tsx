"use client";

import { useRef, useState } from "react";
import type { ReactNode } from "react";

import { ApiError, newIdempotencyKey } from "@/lib/api";
import { formatDate } from "@/lib/dates";
import { useLocale, translate } from "@/lib/i18n";
import type { MessageKey } from "@/lib/i18n";
import { sexLabel } from "@/lib/sex-label";

import { linkRegisteredAbha } from "./api";
import { AbhaLogin } from "./AbhaLogin";
import type { AbhaChart, AbhaIdentityLinked, AbhaRegistrationOffer } from "./types";
import { useDeskRequest } from "./useDeskRequest";

interface Props {
  /** The verified ABHA the form was filled from. */
  offer: AbhaRegistrationOffer | null;
  onFill: (offer: AbhaRegistrationOffer) => void;
  onClear: () => void;
  /** The person already has a chart: carry on with that one. */
  onExisting: (chart: AbhaChart, linked: AbhaIdentityLinked | null) => void;
  /** A verified ABHA whose person may already have a chart here. The form owns it,
   *  because its own buttons must go while the desk is comparing the two. */
  review: AbhaRegistrationOffer | null;
  onReview: (offer: AbhaRegistrationOffer | null) => void;
  /** Open the ABHA steps at once: the desk chose to register with ABHA. */
  startOpen?: boolean;
  /** The registration form, withheld while a chart they may already have is shown. */
  children: ReactNode;
}

const SECONDARY = "rounded-md border border-border px-3 py-2 text-sm disabled:opacity-50";

type Row = [label: MessageKey, abha: string | null | undefined, hospital?: string | null];

/** The ABHA's details (VRFY_ABHA_305), beside a hospital record to compare with (308). */
function AbhaDetails({ offer, chart }: { offer: AbhaRegistrationOffer; chart?: AbhaChart }) {
  const { t, locale } = useLocale();
  const day = (value: string | null | undefined) => value && formatDate(value, locale);
  const age = chart && chart.age_years !== null ? t("receptionist.abha.ageYears", { years: chart.age_years }) : null;
  const rows: Row[] = [
    ["field.uhid", null, chart?.uhid ?? chart?.thid],
    ["field.name", offer.name, chart?.full_name],
    ["field.dob", day(offer.date_of_birth) ?? (offer.year_of_birth === null ? null : String(offer.year_of_birth)), day(chart?.dob) ?? age],
    ["field.sex", offer.sex && sexLabel(t, offer.sex), chart?.sex && sexLabel(t, chart.sex)],
    ["field.mobile", offer.mobile, chart?.mobile_masked],
    ["field.abha", offer.abha_number, chart?.abha_number],
    ["receptionist.abha.fieldAddress", offer.abha_address, chart?.abha_address],
    // A chart's address is one line here, so the ABHA's is too when they are compared.
    ...(chart ? [
      ["field.address", [offer.address, offer.district, offer.state, offer.pincode].filter(Boolean).join(", "), chart.address],
    ] as Row[] : [
      ["field.address", offer.address], ["field.district", offer.district],
      ["field.state", offer.state], ["field.pincode", offer.pincode],
    ] as Row[]),
  ];
  return (
    <div className="flex flex-wrap gap-4">
      {offer.photo ? (
        // eslint-disable-next-line @next/next/no-img-element -- a data URI, not an optimisable asset
        <img src={offer.photo} alt={t("receptionist.abha.profilePhoto")} className="h-28 w-24 rounded border border-border object-cover" />
      ) : null}
      <table className="flex-1 text-left text-sm">
        {chart ? (
          <thead>
            <tr>
              <td />
              <th scope="col" className="pr-4 font-sans font-medium">{t("receptionist.abha.columnAbha")}</th>
              <th scope="col" className="font-sans font-medium">{t("receptionist.abha.columnHospital")}</th>
            </tr>
          </thead>
        ) : null}
        <tbody>
          {rows.map(([label, abha, hospital]) => (abha || hospital ? (
            <tr key={label}>
              <th scope="row" className="pr-4 align-top font-sans font-normal text-muted-foreground">{t(label)}</th>
              <td className="pr-4 align-top">{abha ?? "—"}</td>
              {chart ? <td className="align-top">{hospital ?? "—"}</td> : null}
            </tr>
          ) : null))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * M1 VRFY_ABHA_301-308 and CRT_ABHA_116: fill the registration form from an ABHA
 * the patient proves, unless they turn out to have a chart here already.
 */
export function AbhaRegistrationStart({
  offer, onFill, onClear, onExisting, review, onReview, startOpen = false, children,
}: Props) {
  const { t } = useLocale();
  const { busy, run } = useDeskRequest();
  const [open, setOpen] = useState(startOpen);
  const [createLater, setCreateLater] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Kept per chart, so pressing the button again after a lost answer replays the
  // link instead of being told that the verification was already used.
  const linkKeys = useRef<Record<string, string>>({});

  function verified(result: AbhaIdentityLinked) {
    const proved = result.registration;
    if (!proved) return;
    setOpen(false);
    if (proved.linked_charts.length || proved.returning_charts.length) onReview(proved);
    else onFill(proved);
  }

  function close() {
    setOpen(false);
    onReview(null);
    setError(null);
  }

  function linkTo(chart: AbhaChart, proved: AbhaRegistrationOffer) {
    setError(null);
    const key = (linkKeys.current[chart.patient_id] ??= newIdempotencyKey());
    void run(
      () => linkRegisteredAbha(proved.ticket, chart.patient_id, key),
      (linked) => onExisting(chart, linked),
      (reason) => setError(reason instanceof ApiError ? reason.message : translate("receptionist.abha.linkError")),
    );
  }

  if (review) {
    return (
      <section className="space-y-5">
        {review.linked_charts.map((chart) => (
          <div key={chart.patient_id} className="space-y-3">
            <p role="alert" className="font-medium">{t("receptionist.abha.alreadyLinked", { uhid: chart.uhid ?? chart.thid ?? "" })}</p>
            <AbhaDetails offer={review} chart={chart} />
            <button type="button" onClick={() => onExisting(chart, null)} className={SECONDARY}>{t("common.useThisPatient")}</button>
          </div>
        ))}
        {review.returning_charts.length ? <p role="alert" className="font-medium">{t("receptionist.abha.returning")}</p> : null}
        {review.returning_charts.map((chart) => (
          <div key={chart.patient_id} className="space-y-3">
            <AbhaDetails offer={review} chart={chart} />
            <button type="button" disabled={busy} onClick={() => linkTo(chart, review)} className={SECONDARY}>{t("receptionist.abha.linkToChart")}</button>
          </div>
        ))}
        {error ? <p role="alert" className="text-sm text-danger">{error}</p> : null}
        <div className="flex gap-3">
          {/* No second chart for an ABHA that one already holds. */}
          {review.linked_charts.length ? null : (
            <button type="button" disabled={busy} onClick={() => { close(); onFill(review); }} className={SECONDARY}>{t("receptionist.abha.differentPerson")}</button>
          )}
          <button type="button" disabled={busy} onClick={() => { close(); setOpen(true); }} className="text-sm underline">{t("receptionist.abha.startAgain")}</button>
        </div>
      </section>
    );
  }

  return (
    <div className="space-y-5">
      <section className="space-y-3 rounded-lg border border-border bg-muted/20 p-4">
        <h3 className="font-medium">{t("receptionist.abha.fillTitle")}</h3>
        {offer ? (
          <>
            <p role="status" className="text-sm">{t("receptionist.abha.filled")}</p>
            <AbhaDetails offer={offer} />
            <button type="button" onClick={onClear} className="text-sm underline">{t("receptionist.abha.fillClear")}</button>
          </>
        ) : open ? (
          <>
            <AbhaLogin patientId={null} onVerified={verified} onCreateNew={() => { close(); setCreateLater(true); }} />
            <button type="button" onClick={close} className="text-sm underline">{t("receptionist.abha.fillCancel")}</button>
          </>
        ) : (
          <>
            <p role={createLater ? "status" : undefined} className="text-sm text-muted-foreground">{t(createLater ? "receptionist.abha.createAfter" : "receptionist.abha.fillIntro")}</p>
            <button type="button" onClick={() => { setCreateLater(false); setOpen(true); }} className={SECONDARY}>{t("receptionist.abha.fillStart")}</button>
          </>
        )}
      </section>
      {children}
    </div>
  );
}
