"use client";

import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";

import { StatusChip } from "@/components/ui/StatusChip";
import { formatDateRange } from "@/lib/dates";
import { useLocale, translate } from "@/lib/i18n";
import { meridian } from "@/styles/theme";
import { VERIFICATION_STATUS_LABELS } from "../constants";
import { formatDateTime, truncateHash } from "../lib/formatters";
import type { AuditIntegrityCheck, AuditLogArchive } from "../types";

/** "audit_logs_2026_11" is the store for one month: show the month. */
function partitionTitle(name: string, locale: "en" | "hi"): string {
  const match = /_(\d{4})_(\d{2})$/.exec(name);
  if (!match) return name;
  return new Intl.DateTimeFormat(locale === "hi" ? "hi-IN" : "en-IN", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, 1)));
}

type Props = {
  checks: AuditIntegrityCheck[];
  archives: AuditLogArchive[];
  loading: boolean;
  verifying?: boolean;
  onRunVerify?: () => void;
};

export function IntegrityArchivePanel({
  checks,
  archives,
  loading,
  verifying = false,
  onRunVerify,
}: Props) {
  const { t, locale } = useLocale();
  if (loading) {
    return (
      <Typography sx={{ color: meridian.textSecondary, p: 2 }}>{t("audit.integrity.loading")}</Typography>
    );
  }

  return (
    <Stack spacing={2.5}>
      <Box
        sx={{
          borderRadius: "16px",
          border: `1px solid ${meridian.border}`,
          background: `linear-gradient(180deg, ${meridian.surface} 0%, #fbfcfe 100%)`,
          boxShadow: "0 1px 2px rgb(0 31 84 / 0.04), 0 12px 32px rgb(0 31 84 / 0.06)",
          p: 2.5,
        }}
      >
        <Stack direction="row" sx={{ justifyContent: "space-between", alignItems: "center", gap: 1.5, mb: 1.5, flexWrap: "wrap" }}>
          <Typography sx={{ m: 0, fontSize: "1.0625rem", fontWeight: 700, color: meridian.textPrimary }}>
            {t("audit.integrity.checksTitle")}
          </Typography>
          {onRunVerify ? (
            <Button
              size="small"
              variant="outlined"
              disabled={verifying}
              onClick={onRunVerify}
              sx={{ textTransform: "none", fontWeight: 600 }}
            >
              {verifying ? t("audit.integrity.verifying") : t("audit.integrity.sealAndVerify")}
            </Button>
          ) : null}
        </Stack>
        {checks.length === 0 ? (
          <Typography sx={{ color: meridian.textSecondary, fontSize: "0.875rem" }}>{t("audit.integrity.noChecks")}</Typography>
        ) : (
          <Stack spacing={1.5}>
            {checks.map((c) => (
              <Box
                key={c.id}
                sx={{
                  p: 1.75,
                  borderRadius: "12px",
                  border: `1px solid ${meridian.border}`,
                  bgcolor: c.chain_valid ? meridian.surface : "#fef2f2",
                }}
              >
                <Stack direction="row" sx={{ justifyContent: "space-between", gap: 1, mb: 0.75 }}>
                  <Typography sx={{ fontWeight: 700, fontSize: "0.875rem" }}>{partitionTitle(c.partition_name, locale)}</Typography>
                  <StatusChip
                    status={c.chain_valid ? "verified" : "failed"}
                    label={c.chain_valid ? t("audit.ui.chainValid") : t("audit.ui.chainBroken")}
                  />
                </Stack>
                <Typography sx={{ fontSize: "0.75rem", color: meridian.textSecondary }}>{t("audit.ui.checked")}{" "}{formatDateTime(c.checked_at)} · {c.rows_checked.toLocaleString("en-IN")}{" "}{t("audit.ui.rows")}</Typography>
                <Typography sx={{ fontSize: "0.75rem", color: meridian.textSecondary }}>{t("audit.ui.signaturesValidSignaturesValidInvalidSignatures", { signatures_valid: c.signatures_valid, signatures_invalid: c.signatures_invalid, value: c.first_mismatch_id ? translate("audit.msg.firstMismatchFirstMismatchId", undefined, { first_mismatch_id: c.first_mismatch_id }) : "", value2: c.alerted ? " · alerted" : "" })}</Typography>
              </Box>
            ))}
          </Stack>
        )}
      </Box>

      <Box
        sx={{
          borderRadius: "16px",
          border: `1px solid ${meridian.border}`,
          background: `linear-gradient(180deg, ${meridian.surface} 0%, #fbfcfe 100%)`,
          boxShadow: "0 1px 2px rgb(0 31 84 / 0.04), 0 12px 32px rgb(0 31 84 / 0.06)",
          p: 2.5,
        }}
      >
        <Typography sx={{ m: 0, mb: 1.5, fontSize: "1.0625rem", fontWeight: 700, color: meridian.textPrimary }}>{t("audit.ui.archives")}</Typography>
        {archives.length === 0 ? (
          <Typography sx={{ color: meridian.textSecondary, fontSize: "0.875rem" }}>{t("audit.ui.noArchives")}</Typography>
        ) : (
          <Stack spacing={1.5}>
            {archives.map((a) => (
              <Box
                key={a.id}
                sx={{
                  p: 1.75,
                  borderRadius: "12px",
                  border: `1px solid ${meridian.border}`,
                }}
              >
                <Stack direction="row" sx={{ justifyContent: "space-between", gap: 1, mb: 0.75 }}>
                  <Typography sx={{ fontWeight: 700, fontSize: "0.875rem" }}>{partitionTitle(a.partition_name, locale)}</Typography>
                  <StatusChip
                    status={a.verification_status}
                    label={VERIFICATION_STATUS_LABELS[a.verification_status]}
                  />
                </Stack>
                <Typography sx={{ fontSize: "0.75rem", color: meridian.textSecondary }}>
                  {formatDateRange(a.period_start, a.period_end, locale)} · {a.row_count.toLocaleString("en-IN")}{" "}{t("audit.ui.rows")}</Typography>
                <Typography sx={{ fontSize: "0.75rem", color: meridian.textSecondary, fontFamily: "ui-monospace, monospace" }}>
                  {a.object_storage_bucket}/{a.object_storage_key}
                </Typography>
                <Typography sx={{ fontSize: "0.75rem", color: meridian.textSecondary }}>{t("audit.ui.hashArchiveFileHashArchivedArchived", { archive_file_hash: truncateHash(a.archive_file_hash), archived_at: formatDateTime(a.archived_at) })}</Typography>
              </Box>
            ))}
          </Stack>
        )}
      </Box>
    </Stack>
  );
}
