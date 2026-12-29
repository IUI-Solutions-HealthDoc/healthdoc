"use client";

import { useEffect, useState } from "react";
import Button from "@mui/material/Button";
import MenuItem from "@mui/material/MenuItem";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";

import { Modal } from "@/components/ui/Modal";
import { meridian } from "@/styles/theme";
import { useLocale, translate } from "@/lib/i18n";
import { PAYMENT_MODES, paymentModeLabel } from "../lib/labels";
import { extractValidationErrors } from "../lib/errors";
import { isMoneyTyping, toMoney } from "../lib/money";
import type { CollectPaymentInput, PaymentMode } from "../types";

type Props = {
  open: boolean;
  balanceDue: number;
  busy?: boolean;
  onClose: () => void;
  onSubmit: (body: CollectPaymentInput) => Promise<void> | void;
};

export function CollectPaymentModal({
  open,
  balanceDue,
  busy,
  onClose,
  onSubmit,
}: Props) {
  const { t } = useLocale();
  const [typed, setTyped] = useState(balanceDue.toFixed(2));
  const amount = Number(typed) || 0;
  const [mode, setMode] = useState<PaymentMode>("cash");
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setTyped(balanceDue.toFixed(2));
      setMode("cash");
      setFieldErrors({});
      setErrorMessage(null);
    }
  }, [open, balanceDue]);

  const handleSave = async () => {
    setFieldErrors({});
    setErrorMessage(null);

    if (amount <= 0) {
      setFieldErrors({ amount: translate("billing.collect.errAmountPositive") });
      setErrorMessage(translate("billing.collect.errEnterAmount"));
      return;
    }
    if (amount > balanceDue + 0.001) {
      setFieldErrors({ amount: translate("billing.msg.amountCannotExceedBalanceDueOf", undefined, { value: balanceDue.toFixed(2) }) });
      setErrorMessage(translate("billing.msg.amountCannotExceedTheRemainingBalance", undefined, { value: balanceDue.toFixed(2) }));
      return;
    }

    try {
      await onSubmit({
        amount: toMoney(amount),
        mode,
        currency: "INR",
      });
      onClose();
    } catch (err) {
      const extracted = extractValidationErrors(err);
      setFieldErrors(extracted.fieldErrors);
      setErrorMessage(extracted.summary || (err instanceof Error ? err.message : translate("billing.collect.paymentFailed")));
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t("billing.collectPayment")}
      size="sm"
      loading={busy}
      actions={
        <>
          <Button onClick={onClose} sx={{ textTransform: "none" }} disabled={busy}>
            {t("billing.collect.cancel")}
          </Button>
          <Button
            variant="contained"
            onClick={() => void handleSave()}
            disabled={busy}
            sx={{ textTransform: "none", fontWeight: 600, borderRadius: "10px" }}
          >
            {t("billing.collect.submit")}
          </Button>
        </>
      }
    >
      <Stack spacing={2} sx={{ pt: 1 }}>
        {errorMessage ? (
          <Typography
            role="alert"
            sx={{
              p: 1.25,
              borderRadius: "10px",
              backgroundColor: "rgb(239 68 68 / 0.08)",
              border: `1px solid rgb(239 68 68 / 0.25)`,
              color: meridian.danger,
              fontSize: "0.8125rem",
              fontWeight: 500,
            }}
          >
            {errorMessage}
          </Typography>
        ) : null}
        <TextField
          type="text"
          label={t("billing.collect.amountLabel")}
          size="small"
          value={typed}
          error={Boolean(fieldErrors.amount)}
          helperText={fieldErrors.amount || translate("billing.msg.balanceDueValue", undefined, { value: balanceDue.toFixed(2) })}
          onChange={(e) => {
            if (!isMoneyTyping(e.target.value)) return;
            const next = Number(e.target.value) || 0;
            setTyped(e.target.value);
            if (fieldErrors.amount) {
              setFieldErrors((prev) => ({ ...prev, amount: "" }));
            }
            // The banner repeats the amount error; once the amount is back
            // within the balance it must go too, not linger until submit.
            if (next > 0 && next <= balanceDue + 0.001) setErrorMessage(null);
          }}
          id="collect-payment-amount"
          name="amount"
          slotProps={{ htmlInput: { inputMode: "decimal" } }}
          fullWidth
        />
        <TextField
          select
          id="collect-payment-mode"
          name="mode"
          label={t("billing.collect.modeLabel")}
          size="small"
          value={mode}
          error={Boolean(fieldErrors.mode)}
          helperText={fieldErrors.mode}
          onChange={(e) => {
            setMode(e.target.value as PaymentMode);
            if (fieldErrors.mode) {
              setFieldErrors((prev) => ({ ...prev, mode: "" }));
            }
          }}
          fullWidth
        >
          {PAYMENT_MODES.map((m) => (
            <MenuItem key={m} value={m}>
              {paymentModeLabel(t, m)}
            </MenuItem>
          ))}
        </TextField>
      </Stack>
    </Modal>
  );
}
