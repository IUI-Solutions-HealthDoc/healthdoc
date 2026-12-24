"use client";

import Box from "@mui/material/Box";
import Chip from "@mui/material/Chip";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";

import { meridian } from "@/styles/theme";
import { SCHEME_OPTIONS } from "../constants";
import type { SchemeOptionCode } from "../types";
import { useLocale } from "@/lib/i18n";

type Props = {
  value: SchemeOptionCode;
  /** The invoice is no longer a draft, so its scheme is a record, not a choice. */
  readOnly?: boolean;
  /** Also blocks a choice while another change is being saved. */
  disabled?: boolean;
  onChange: (code: SchemeOptionCode) => void;
};

export function SchemeSelector({
  value,
  readOnly = false,
  disabled: busy = false,
  onChange,
}: Props) {
  const { t } = useLocale();
  const disabled = readOnly || busy;
  return (
    <Box
      sx={{
        borderRadius: "16px",
        border: `1px solid ${meridian.border}`,
        background: `linear-gradient(180deg, ${meridian.surface} 0%, #fbfcfe 100%)`,
        boxShadow: "0 1px 2px rgb(0 31 84 / 0.04), 0 12px 32px rgb(0 31 84 / 0.06)",
        p: 2.5,
      }}
    >
      <Typography
        sx={{
          m: 0,
          mb: 0.5,
          fontSize: "1.0625rem",
          fontWeight: 700,
          color: meridian.textPrimary,
        }}
      >{t("billing.ui.invoiceScheme")}</Typography>
      <Typography sx={{ m: 0, mb: 2, fontSize: "0.8125rem", color: meridian.textSecondary }}>
        {readOnly ? t("billing.ui.readOnlySchemeRecordedOnThis") : t("billing.ui.chooseTheInvoiceScheme")}
      </Typography>

      <Stack direction="row" useFlexGap sx={{ gap: 1, flexWrap: "wrap" }}>
        {SCHEME_OPTIONS.map((opt) => {
          const selected = value === opt.code;
          return (
            <Chip
              key={opt.code}
              label={opt.label}
              clickable={!disabled}
              onClick={() => !disabled && onChange(opt.code)}
              sx={{
                height: 32,
                borderRadius: "10px",
                fontWeight: 600,
                border: `1px solid ${selected ? meridian.brandPrimary : meridian.border}`,
                backgroundColor: selected ? "#e8eef5" : meridian.surface,
                color: selected ? meridian.brandPrimary : meridian.textPrimary,
                opacity: disabled ? 0.6 : 1,
              }}
            />
          );
        })}
      </Stack>

      {readOnly ? null : (
        <Typography sx={{ m: 0, mt: 2, fontSize: "0.75rem", color: meridian.textSecondary }}>
          {t("billing.ui.schemeRepricesCharges")}
        </Typography>
      )}
    </Box>
  );
}
