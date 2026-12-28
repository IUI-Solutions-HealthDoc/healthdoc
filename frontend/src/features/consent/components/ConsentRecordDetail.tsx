"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Dialog from "@mui/material/Dialog";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";

import { StatusChip } from "@/components/ui/StatusChip";
import { toast } from "@/components/ui/toast";
import { newIdempotencyKey } from "@/lib/api";
import { useLocale, translate } from "@/lib/i18n";
import { meridian } from "@/styles/theme";
import { transitionConsentStatus, withdrawConsent } from "../api/consent";
import {
  consentChannelLabel,
  consentGrantedByLabel,
  consentPurposeLabel,
  consentStatusLabel,
} from "../i18nLabels";
import { formatDate, formatDateTime } from "../lib/formatters";
import type { ConsentRecord } from "../types";
import { ConsentAccessHistory } from "./ConsentAccessHistory";

type Props = {
  record: ConsentRecord | null;
  loading?: boolean;
  onRecordUpdated?: (next: ConsentRecord) => void;
  patientName?: string;
  patientUhid?: string | null;
  /** Whether this person may record a consent manager's decision; the server
   *  accepts it from a doctor or an admin only. */
  canDecide?: boolean;
};

export function ConsentRecordDetail({
  record,
  loading,
  onRecordUpdated,
  patientName,
  patientUhid,
  canDecide = true,
}: Props) {
  const { t } = useLocale();
  const [withdrawOpen, setWithdrawOpen] = useState(false);
  const [withdrawReason, setWithdrawReason] = useState("");
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);
  const busyRef = useRef(false);
  // One key per exact request: a retry after a lost response replays the
  // original write, while a changed reason or decision is a new request.
  const retryKeys = useRef(new Map<string, string>());
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const keyFor = useCallback((scope: string) => {
    let key = retryKeys.current.get(scope);
    if (!key) {
      key = newIdempotencyKey();
      retryKeys.current.set(scope, key);
    }
    return key;
  }, []);

  const handleWithdraw = useCallback(async () => {
    if (!record || !mounted.current || busyRef.current) return;
    const reason = withdrawReason.trim() || null;
    const scope = `withdraw|${record.id}|${reason ?? ""}`;
    busyRef.current = true;
    setBusy(true);
    try {
      const withdrawal = await withdrawConsent(
        record.id,
        { withdrawn_by_type: "patient", reason },
        keyFor(scope),
      );
      retryKeys.current.delete(scope);
      if (!mounted.current) return;
      toast.success(t("consent.withdrawnToast"));
      setWithdrawOpen(false);
      setWithdrawReason("");
      onRecordUpdated?.({
        ...record,
        status: "revoked",
        status_changed_at: withdrawal.withdrawn_at,
      });
    } catch (e) {
      if (!mounted.current) return;
      toast.error(e instanceof Error ? e.message : translate("consent.msg.withdrawalFailed"));
    } finally {
      busyRef.current = false;
      if (mounted.current) setBusy(false);
    }
  }, [record, withdrawReason, onRecordUpdated, t, keyFor]);

  const handleTransition = useCallback(
    async (status: "granted" | "denied") => {
      if (!record || !mounted.current || busyRef.current) return;
      const scope = `status|${record.id}|${status}`;
      busyRef.current = true;
      setBusy(true);
      try {
        const next = await transitionConsentStatus(record.id, { status }, keyFor(scope));
        retryKeys.current.delete(scope);
        if (!mounted.current) return;
        toast.success(t(status === "granted" ? "consent.msg.approved" : "consent.msg.denied"));
        onRecordUpdated?.(next);
      } catch (e) {
        if (!mounted.current) return;
        toast.error(e instanceof Error ? e.message : translate("consent.msg.transitionFailed"));
      } finally {
        busyRef.current = false;
        if (mounted.current) setBusy(false);
      }
    },
    [record, onRecordUpdated, keyFor, t],
  );
  if (loading) {
    return (
      <Typography sx={{ color: meridian.textSecondary, p: 2 }}>{t("consent.loadingDetail")}</Typography>
    );
  }

  if (!record) {
    return (
      <Box
        sx={{
          borderRadius: "16px",
          border: `1px dashed ${meridian.border}`,
          p: 4,
          textAlign: "center",
          color: meridian.textSecondary,
        }}
      >{t("consent.ui.selectAConsentRecordToReview")}</Box>
    );
  }

  return (
    <Stack spacing={2.5}>
      <Box
        sx={{
          borderRadius: "16px",
          border: `1px solid ${meridian.border}`,
          backgroundColor: meridian.surface,
          boxShadow: "0 1px 2px rgb(0 31 84 / 0.04), 0 12px 32px rgb(0 31 84 / 0.06)",
          p: 2.5,
        }}
      >
        <Stack direction="row" sx={{ justifyContent: "space-between", gap: 2, mb: 2 }}>
          <Box>
            <Typography sx={{ m: 0, fontSize: "1.0625rem", fontWeight: 700, color: meridian.textPrimary }}>
              {record.patient?.name ?? patientName ?? t("consent.unnamedPatient")}
            </Typography>
            {/* A record id here read as the record's title (QA 16 Oct 2026):
                purpose and date identify a consent to a person. */}
            <Typography sx={{ m: 0, mt: 0.4, fontSize: "0.8125rem", color: meridian.textSecondary }}>
              {[
                record.patient?.uhid ?? patientUhid,
                consentPurposeLabel(t, record.purpose_code, record.purpose_label),
                formatDateTime(record.granted_at ?? record.created_at),
              ].filter(Boolean).join(" · ")}
            </Typography>
          </Box>
          <StatusChip status={record.status} label={consentStatusLabel(t, record.status)} />
        </Stack>

        <Box
          sx={{
            display: "grid",
            gridTemplateColumns: { xs: "1fr", sm: "1fr 1fr" },
            gap: 1.75,
          }}
        >
          <Meta
            label={t("field.purpose")}
            value={consentPurposeLabel(t, record.purpose_code, record.purpose_label)}
          />
          <Meta
            label={t("field.channel")}
            value={consentChannelLabel(t, record.channel)}
          />
          <Meta
            label={t("receptionist.scanShare.expires")}
            value={record.expires_at ? formatDate(record.expires_at) : t("consent.noExpiry")}
          />
          <Meta label={t("consent.status.granted")} value={formatDateTime(record.granted_at)} />
          <Meta
            label={t("consent.ui.grantedBy")}
            value={consentGrantedByLabel(t, record.granted_by_type)}
          />
          {record.guardian_name ? (
            <Meta label={t("consent.ui.guardianName")} value={record.guardian_name} />
          ) : null}
          {record.guardian_relationship ? (
            <Meta
              label={t("consent.ui.guardianRelationship")}
              value={record.guardian_relationship}
            />
          ) : null}
          <Meta
            label={t("consent.statusChanged")}
            value={formatDateTime(record.status_changed_at)}
          />
        </Box>

        {record.status === "granted" ? (
          <Button
            size="small"
            variant="outlined"
            color="error"
            disabled={busy}
            onClick={() => setWithdrawOpen(true)}
            sx={{ mt: 1, textTransform: "none", fontWeight: 600, borderRadius: "10px" }}
          >
            {t("consent.withdraw")}
          </Button>
        ) : null}

        {record.status === "requested" && !canDecide ? (
          <Typography sx={{ mt: 1.5, fontSize: "0.8125rem", color: meridian.textSecondary }}>
            {t("consent.decisionByClinician")}
          </Typography>
        ) : null}

        {record.status === "requested" && canDecide ? (
          <Stack direction="row" spacing={1} sx={{ mt: 1 }}>
            <Button
              size="small"
              variant="contained"
              color="success"
              disabled={busy}
              onClick={() => void handleTransition("granted")}
              sx={{ textTransform: "none", fontWeight: 600, borderRadius: "10px" }}
            >
              {t("consent.approve")}
            </Button>
            <Button
              size="small"
              variant="outlined"
              color="error"
              disabled={busy}
              onClick={() => void handleTransition("denied")}
              sx={{ textTransform: "none", fontWeight: 600, borderRadius: "10px" }}
            >
              {t("consent.deny")}
            </Button>
          </Stack>
        ) : null}
      </Box>

      <Dialog open={withdrawOpen} onClose={() => setWithdrawOpen(false)} maxWidth="xs" fullWidth>
        <DialogTitle sx={{ fontWeight: 700 }}>{t("consent.withdraw")}</DialogTitle>
        <DialogContent>
          <Typography sx={{ mb: 1.5, fontSize: "0.875rem", color: meridian.textSecondary }}>{t("consent.ui.thisWillRevokeTheConsentRecord")}</Typography>
          <TextField
            autoFocus
            fullWidth
            size="small"
            label={t("consent.reasonOptional")}
            value={withdrawReason}
            onChange={(e) => setWithdrawReason(e.target.value)}
          />
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setWithdrawOpen(false)} sx={{ textTransform: "none" }}>
            {t("common.cancel")}
          </Button>
          <Button
            variant="contained"
            color="error"
            disabled={busy}
            onClick={() => void handleWithdraw()}
            sx={{ textTransform: "none", fontWeight: 600 }}
          >
            {t("consent.confirmWithdrawal")}
          </Button>
        </DialogActions>
      </Dialog>

      <ConsentAccessHistory consentId={record.id} />
    </Stack>
  );
}

function Meta({ label, value }: { label: string; value: string }) {
  return (
    <Box>
      <Typography sx={{ fontSize: "0.6875rem", fontWeight: 600, color: meridian.textSecondary, mb: 0.35 }}>
        {label}
      </Typography>
      <Typography sx={{ fontSize: "0.8125rem", color: meridian.textPrimary }}>{value}</Typography>
    </Box>
  );
}
