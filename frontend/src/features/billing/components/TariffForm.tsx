"use client";

import { useRef, useState } from "react";
import { Alert, Button, MenuItem, Stack, TextField, Typography } from "@mui/material";
import { Modal } from "@/components/ui/Modal";
import { ApiError, formatMoney, newIdempotencyKey } from "@/lib/api";
import { formatDate, localToday } from "@/lib/dates";
import { useLocale } from "@/lib/i18n";
import { createTariff } from "../api/chargeMaster";
import { CHARGE_CATEGORIES, chargeCategoryLabel } from "../lib/labels";
import { tariffFormSchema } from "../lib/tariff-form";
import type { ChargeCategory, ChargeMaster, TariffCreateInput } from "../types";

/** Labels stay in the border notch, so they never cover a placeholder. */
const SHRUNK = { inputLabel: { shrink: true } };

/** The server answered and refused, so nothing was written and the form can be
 * corrected. Anything else (5xx, timeout, dropped connection) may have saved. */
function wasRefused(error: unknown): boolean {
  return error instanceof ApiError && [400, 409, 422].includes(error.code);
}

/** First date a revision may start: the day after the version it replaces. */
function dayAfter(date: string): string {
  const next = new Date(`${date}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  return next.toISOString().slice(0, 10);
}

export function TariffForm({ revision, onClose, onSaved }: {
  revision: ChargeMaster | null; onClose: () => void; onSaved: () => void;
}) {
  const { t, locale } = useLocale();
  // A price starts today or later. A revision also starts after the version it replaces.
  const today = localToday();
  const afterCurrent = revision ? dayAfter(revision.effective_from) : today;
  const earliest = afterCurrent > today ? afterCurrent : today;
  const [values, setValues] = useState({ charge_code: revision?.charge_code ?? "",
    description: revision?.description ?? "", description_hi: revision?.description_hi ?? "",
    charge_category: revision?.charge_category ?? "",
    unit_price: "", effective_from: earliest, scheme_code: revision?.scheme_code ?? "" });
  const [errors, setErrors] = useState<Record<string, string[] | undefined>>({});
  const [review, setReview] = useState<TariffCreateInput | null>(null);
  const [error, setError] = useState<{ message: string; refused: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const [actionKey, setActionKey] = useState(newIdempotencyKey);
  const close = () => { if (!saving.current) onClose(); };
  const schemeGeneral = t("billing.tariff.schemeGeneral");

  function setField(field: keyof typeof values, value: string) {
    setValues((current) => ({ ...current, [field]: value }));
    setErrors((current) => ({ ...current, [field]: undefined }));
  }

  function validate() {
    const parsed = tariffFormSchema.safeParse(values);
    if (!parsed.success) { setErrors(parsed.error.flatten().fieldErrors); return; }
    if (parsed.data.effective_from < earliest) {
      setErrors({
        effective_from: [revision && earliest > today
          ? t("billing.tariff.form.effectiveAfterDate", { date: formatDate(revision.effective_from, locale) })
          : t("billing.tariff.form.effectiveNotPast")],
      });
      return;
    }
    setErrors({}); setReview(parsed.data);
  }

  function backToEdit() {
    // A corrected form is a new request, so it does not reuse the refused key.
    if (error) setActionKey(newIdempotencyKey());
    setError(null); setReview(null);
  }

  async function save() {
    if (!review || saving.current || error) return;
    saving.current = true; setBusy(true);
    try { await createTariff(review, actionKey); onSaved(); }
    catch (error) {
      setError({
        message: error instanceof Error ? error.message : t("billing.tariff.form.saveFailed"),
        refused: wasRefused(error),
      });
    } finally { saving.current = false; setBusy(false); }
  }

  const modalTitle = review
    ? t("billing.tariff.form.reviewTitle")
    : revision
      ? t("billing.tariff.form.reviseTitle")
      : t("billing.tariff.form.newTitle");

  return <Modal open onClose={close} title={modalTitle}
    loading={busy} actions={<>
      <Button onClick={close}>{error && !error.refused ? t("billing.tariff.closeCheckCatalogue") : t("billing.common.cancel")}</Button>
      {review ? <>
        {(!error || error.refused) && <Button onClick={backToEdit}>{t("billing.tariff.form.backEdit")}</Button>}
        {!error && <Button variant="contained" onClick={() => void save()}>{t("billing.tariff.form.saveVersion")}</Button>}
      </> : <Button variant="contained" onClick={validate}>{t("billing.tariff.form.reviewButton")}</Button>}
    </>}>
    <Stack spacing={2}>
      {error && <Alert severity="error">
        <Typography variant="body2">{error.message}</Typography>
        {!error.refused && <Typography variant="body2" sx={{ mt: 1 }}>{t("billing.tariff.form.saveErrorHint")}</Typography>}
      </Alert>}
      {review ? <>
        <Typography>{t("billing.tariff.form.reviewCodeScheme", {
          code: review.charge_code,
          scheme: review.scheme_code ?? schemeGeneral,
        })}</Typography>
        <Typography>{review.description} · {chargeCategoryLabel(t, review.charge_category)}</Typography>
        <Typography>{t("billing.tariff.form.reviewDetails", {
          price: formatMoney(review.unit_price),
          effectiveFrom: formatDate(review.effective_from, locale),
        })}</Typography>
        <Alert severity="warning">{t("billing.tariff.form.reviewWarning")}</Alert>
      </> : <>
        <Typography variant="body2">{t("billing.tariff.form.hint")}</Typography>
        {revision && <Alert severity="info">{t("billing.tariff.form.revisionInfo", {
          effectiveFrom: formatDate(revision.effective_from, locale),
          price: formatMoney(revision.unit_price),
        })}</Alert>}
        <TextField required label={t("billing.tariff.form.chargeCode")} value={values.charge_code} disabled={!!revision}
          placeholder={t("billing.tariff.form.chargeCodePlaceholder")} slotProps={SHRUNK}
          error={!!errors.charge_code} helperText={errors.charge_code?.[0] ?? t("billing.tariff.form.chargeCodeHint")}
          onChange={(e) => setField("charge_code", e.target.value)} />
        <TextField required label={t("billing.tariff.form.description")} value={values.description}
          placeholder={t("billing.tariff.form.descriptionPlaceholder")} slotProps={SHRUNK}
          error={!!errors.description} helperText={errors.description?.[0] ?? t("billing.tariff.form.descriptionHint")}
          onChange={(e) => setField("description", e.target.value)} />
        <TextField label={t("billing.descriptionHi")} value={values.description_hi}
          placeholder={t("billing.tariff.form.descriptionHiPlaceholder")} slotProps={SHRUNK}
          error={!!errors.description_hi} helperText={errors.description_hi?.[0] ?? t("billing.tariff.form.descriptionHiHint")}
          onChange={(e) => setField("description_hi", e.target.value)} />
        <TextField required select label={t("billing.tariff.form.category")} value={values.charge_category} disabled={!!revision}
          slotProps={{
            ...SHRUNK,
            select: {
              displayEmpty: true,
              renderValue: (value) => value
                ? chargeCategoryLabel(t, value as ChargeCategory)
                : <Typography component="span" sx={{ color: "text.secondary" }}>{t("billing.tariff.form.categoryPlaceholder")}</Typography>,
            },
          }}
          error={!!errors.charge_category} helperText={errors.charge_category ? t("billing.tariff.form.selectCategory") : t("billing.tariff.form.categoryHint")}
          onChange={(e) => setField("charge_category", e.target.value)}>
          <MenuItem value="" disabled>{t("billing.tariff.form.categoryPlaceholder")}</MenuItem>
          {CHARGE_CATEGORIES.map((code) => (
            <MenuItem key={code} value={code}>{chargeCategoryLabel(t, code)}</MenuItem>
          ))}
        </TextField>
        <TextField required label={t("billing.tariff.form.unitPrice")} value={values.unit_price}
          placeholder={t("billing.tariff.form.unitPricePlaceholder")} slotProps={{ ...SHRUNK, htmlInput: { inputMode: "decimal" } }}
          error={!!errors.unit_price} helperText={errors.unit_price?.[0] ?? t("billing.tariff.form.unitPriceHint")}
          onChange={(e) => setField("unit_price", e.target.value)} />
        <TextField required label={t("billing.tariff.form.effectiveFrom")} type="date" value={values.effective_from}
          slotProps={{ ...SHRUNK, htmlInput: { min: earliest } }}
          error={!!errors.effective_from} helperText={errors.effective_from?.[0] ?? t("billing.tariff.form.effectiveFromHint")}
          onChange={(e) => setField("effective_from", e.target.value)} />
        <TextField label={t("billing.tariff.form.schemeCode")} value={values.scheme_code} disabled={!!revision}
          placeholder={t("billing.tariff.form.schemePlaceholder")} slotProps={SHRUNK}
          error={!!errors.scheme_code} helperText={errors.scheme_code?.[0] ?? t("billing.tariff.form.schemeHint")}
          onChange={(e) => setField("scheme_code", e.target.value)} />
      </>}
    </Stack>
  </Modal>;
}
