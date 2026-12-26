"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Alert, Button, Checkbox, FormControlLabel, Stack, TablePagination, TextField, Typography } from "@mui/material";
import { PageHeader } from "@/components/common/PageHeader";
import { PageShell } from "@/components/common/PageShell";
import { RefreshButton } from "@/components/common/RefreshButton";
import { Modal } from "@/components/ui/Modal";
import { formatMoney, newIdempotencyKey } from "@/lib/api";
import { useLocale, type MessageKey, translate } from "@/lib/i18n";
import { useAuth } from "@/providers/auth-provider";
import { deactivateTariff, listChargeMaster } from "../api/chargeMaster";
import type { ChargeMaster } from "../types";
import { chargeCategoryLabel } from "../lib/labels";
import { TariffForm } from "./TariffForm";

const TABLE_COLUMNS: { key: MessageKey; align?: "right" }[] = [
  { key: "billing.tariff.colCodeDescription" },
  { key: "billing.tariff.colCategory" },
  { key: "billing.tariff.colUnitPrice", align: "right" },
  { key: "billing.tariff.colScheme" },
  { key: "billing.tariff.colEffectiveFrom" },
  { key: "billing.tariff.colThrough" },
  { key: "billing.tariff.colState" },
  { key: "billing.tariff.colActions", align: "right" },
];

const PAGE_SIZE = 15;
const PILL = "inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-semibold";
const ROW_ACTION = "rounded border border-border bg-card px-2.5 py-1 text-xs font-medium shadow-xs transition";

export function TariffWorkspace() {
  const { user } = useAuth();
  const { localizeField, t } = useLocale();
  const allowed = user?.role === "billing" || user?.role === "admin";
  const [includeRetired, setIncludeRetired] = useState(false);
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(0);
  const [snapshot, setSnapshot] = useState<{ history: boolean; rows: ChargeMaster[] } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [form, setForm] = useState<{ revision: ChargeMaster | null } | null>(null);
  const [retire, setRetire] = useState<{ row: ChargeMaster; key: string } | null>(null);
  const [retireError, setRetireError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const generation = useRef(0);

  const reload = useCallback(async () => {
    if (!allowed) return;
    const request = ++generation.current;
    setLoading(true); setError(null); setSnapshot(null);
    try {
      const rows = await listChargeMaster({ active_only: !includeRetired });
      if (request === generation.current) setSnapshot({ history: includeRetired, rows });
    } catch (error) {
      if (request === generation.current) {
        setError(error instanceof Error ? error.message : t("billing.tariff.loadFailed"));
      }
    } finally { if (request === generation.current) setLoading(false); }
  }, [allowed, includeRetired, t]);

  useEffect(() => {
    const requests = generation;
    void reload();
    return () => { requests.current++; };
  }, [reload]);
  const rows = useMemo(() => {
    if (snapshot?.history !== includeRetired) return [];
    const term = query.trim().toLowerCase();
    return snapshot.rows.filter((row) => [row.charge_code, row.description, row.scheme_code ?? translate("billing.tariff.schemeGeneral"), row.charge_category]
      .some((value) => value.toLowerCase().includes(term)));
  }, [snapshot, includeRetired, query]);
  const visiblePage = Math.min(page, Math.max(0, Math.ceil(rows.length / PAGE_SIZE) - 1));

  async function confirmRetire() {
    if (!retire || saving.current || retireError) return;
    saving.current = true; setBusy(true);
    try {
      await deactivateTariff(retire.row.id, retire.key);
      setMessage(t("billing.tariff.retiredSuccess", {
        code: retire.row.charge_code,
        effectiveFrom: retire.row.effective_from,
      }));
      setRetire(null); await reload();
    } catch (error) {
      setRetireError(error instanceof Error ? error.message : t("billing.tariff.retireFailed"));
    }
    finally { saving.current = false; setBusy(false); }
  }

  if (!allowed) {
    return <Alert severity="error">{t("billing.tariff.accessDenied")}</Alert>;
  }

  return <PageShell>
    <PageHeader
      title={t("billing.tariffsTitle")}
      subtitle={t("billing.tariff.maintainIntro")}
      actions={
        <Button
          variant="contained"
          onClick={() => { setMessage(null); setForm({ revision: null }); }}
          sx={{ height: 36, textTransform: "none", fontWeight: 600, borderRadius: "6px" }}
        >
          {t("billing.tariff.newTariff")}
        </Button>
      }
    />
    {message && <Alert severity="success" onClose={() => setMessage(null)}>{message}</Alert>}
    <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2">
      <TextField size="small" label={t("billing.tariff.searchLabel")} value={query} onChange={(e) => { setQuery(e.target.value); setPage(0); }} sx={{ width: { xs: "100%", sm: 340 } }} />
      <div className="flex flex-wrap items-center gap-1">
        <FormControlLabel label={t("billing.tariff.includeRetired")} control={<Checkbox size="small" checked={includeRetired} onChange={(e) => { setIncludeRetired(e.target.checked); setPage(0); }} />} />
        <RefreshButton onClick={() => void reload()} loading={loading} label={t("billing.tariff.reloadCatalogue")} />
      </div>
    </div>
    <p className="text-xs text-muted-foreground">{t("billing.tariff.enabledHint")}</p>
    {error ? <Alert severity="error">{error} {t("billing.tariff.reloadRetry")}</Alert> : loading || snapshot?.history !== includeRetired ?
      <Typography role="status">{t("billing.tariff.loading")}</Typography> : <div className="surface-card overflow-hidden shadow-sm">
        <div className="overflow-x-auto">
          <table className="min-w-full border-collapse" aria-label={t("billing.ui.tariffVersions")}>
            <thead className="table-sticky-header">
              <tr>
                {TABLE_COLUMNS.map(({ key, align }) => (
                  <th key={key} scope="col" className={`whitespace-nowrap px-5 py-3.5 ${align === "right" ? "text-right" : "text-left"}`}>{t(key)}</th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {rows.slice(visiblePage * PAGE_SIZE, (visiblePage + 1) * PAGE_SIZE).map((row) => (
                <tr key={row.id} className="table-row-hover transition-colors">
                  <td className="px-5 py-3.5 text-sm">
                    <span className="block whitespace-nowrap font-mono font-semibold text-foreground">{row.charge_code}</span>
                    <span className="text-xs text-muted-foreground">{localizeField(row.description, row.description_hi)}</span>
                  </td>
                  <td className="px-5 py-3.5 text-sm text-muted-foreground">{chargeCategoryLabel(t, row.charge_category)}</td>
                  <td className="whitespace-nowrap px-5 py-3.5 text-right text-sm font-semibold tabular-nums text-foreground">{formatMoney(row.unit_price)}</td>
                  <td className="whitespace-nowrap px-5 py-3.5">
                    <span className={`${PILL} ${row.scheme_code ? "bg-blue-50 text-blue-700 dark:bg-blue-950/40 dark:text-blue-300" : "bg-muted text-muted-foreground"}`}>
                      {row.scheme_code ?? t("billing.tariff.schemeGeneral")}
                    </span>
                  </td>
                  <td className="whitespace-nowrap px-5 py-3.5 text-xs text-muted-foreground">{row.effective_from}</td>
                  <td className="whitespace-nowrap px-5 py-3.5 text-xs text-muted-foreground">{row.effective_to ?? t("billing.tariff.openEnded")}</td>
                  <td className="whitespace-nowrap px-5 py-3.5">
                    <span className={`${PILL} ${row.is_active ? "bg-success-muted text-success" : "bg-muted text-muted-foreground"}`}>
                      {row.is_active ? t("billing.tariff.stateEnabled") : t("billing.tariff.stateRetired")}
                    </span>
                  </td>
                  <td className="whitespace-nowrap px-5 py-3.5 text-right text-xs">
                    {row.is_active ? (
                      <div className="flex justify-end gap-2">
                        {!row.effective_to && (
                          <button type="button" className={`${ROW_ACTION} text-foreground hover:bg-muted`} onClick={() => setForm({ revision: row })}>
                            {t("billing.tariff.revise")}
                          </button>
                        )}
                        <button type="button" className={`${ROW_ACTION} text-danger hover:bg-danger-muted`} onClick={() => { setRetireError(null); setRetire({ row, key: newIdempotencyKey() }); }}>
                          {t("billing.tariff.retire")}
                        </button>
                      </div>
                    ) : <span className="text-muted-foreground">—</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {rows.length === 0 && <p className="px-5 py-10 text-center text-sm text-muted-foreground">{t("billing.tariff.noMatch")}</p>}
        <div className="border-t border-border">
          <TablePagination component="div" count={rows.length} page={visiblePage} onPageChange={(_, next) => setPage(next)} rowsPerPage={PAGE_SIZE} rowsPerPageOptions={[PAGE_SIZE]} />
        </div>
      </div>}
    {form && <TariffForm revision={form.revision} onClose={() => { setForm(null); void reload(); }} onSaved={() => {
      setForm(null); setMessage(t("billing.tariff.savedSuccess")); void reload();
    }} />}
    <Modal open={!!retire} onClose={() => { if (!saving.current) { setRetire(null); void reload(); } }} title={t("billing.tariff.retireTitle")} loading={busy}
      actions={<><Button onClick={() => { setRetire(null); void reload(); }}>{retireError ? t("billing.tariff.closeCheckCatalogue") : t("billing.common.cancel")}</Button>
        {!retireError && <Button color="error" variant="contained" onClick={() => void confirmRetire()}>{t("billing.tariff.confirmRetirement")}</Button>}</>}>
      {retire && <Stack spacing={2}>
        {retireError && <Alert severity="error">{retireError} {t("billing.tariff.retireReloadHint")}</Alert>}
        <Typography>{t("billing.tariff.retireSummary", {
          code: retire.row.charge_code,
          scheme: retire.row.scheme_code ?? t("billing.tariff.schemeGeneral"),
          price: formatMoney(retire.row.unit_price),
          effectiveFrom: retire.row.effective_from,
        })}</Typography>
        <Alert severity="warning">{t("billing.tariff.retireWarning")}</Alert>
      </Stack>}
    </Modal>
  </PageShell>;
}
