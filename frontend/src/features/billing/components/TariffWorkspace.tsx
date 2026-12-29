"use client";

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Alert, Button, Checkbox, FormControlLabel, Stack, TextField, Typography } from "@mui/material";
import { PageHeader } from "@/components/common/PageHeader";
import { PageShell } from "@/components/common/PageShell";
import { RefreshButton } from "@/components/common/RefreshButton";
import { TablePager } from "@/components/tables/TablePager";
import { Modal } from "@/components/ui/Modal";
import { formatMoney, newIdempotencyKey } from "@/lib/api";
import { formatDate, localToday } from "@/lib/dates";
import { useLocale, type MessageKey, translate } from "@/lib/i18n";
import { useAuth } from "@/providers/auth-provider";
import { deactivateTariff, listChargeMaster } from "../api/chargeMaster";
import type { ChargeMaster } from "../types";
import { chargeCategoryLabel } from "../lib/labels";
import { groupTariffs, tariffState, type TariffState } from "../lib/tariff-groups";
import { TariffForm } from "./TariffForm";

const TABLE_COLUMNS: { key: MessageKey; align?: "right" }[] = [
  { key: "billing.tariff.colCodeDescription" },
  { key: "billing.tariff.colCategory" },
  { key: "billing.tariff.colUnitPrice", align: "right" },
  { key: "billing.tariff.colScheme" },
  { key: "billing.tariff.colValid" },
  { key: "billing.tariff.colState" },
  { key: "billing.tariff.colActions", align: "right" },
];

const STATE_KEYS: Record<TariffState, MessageKey> = {
  current: "billing.tariff.stateCurrent",
  upcoming: "billing.tariff.stateUpcoming",
  ended: "billing.tariff.stateEnded",
  retired: "billing.tariff.stateRetired",
};
const STATE_CLASS: Record<TariffState, string> = {
  current: "bg-success-muted text-success",
  upcoming: "bg-warning-muted text-warning",
  ended: "bg-muted text-muted-foreground",
  retired: "bg-muted text-muted-foreground",
};

const PILL = "inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-semibold";
const ROW_ACTION = "rounded border border-border bg-card px-2.5 py-1 text-xs font-medium shadow-xs transition";

export function TariffWorkspace() {
  const { user } = useAuth();
  const { localizeField, t, locale } = useLocale();
  const allowed = user?.role === "billing" || user?.role === "admin";
  const [includeRetired, setIncludeRetired] = useState(false);
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(15);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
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
  const today = localToday();
  const groups = useMemo(() => groupTariffs(rows, today), [rows, today]);
  const visiblePage = Math.min(page, Math.max(0, Math.ceil(groups.length / pageSize) - 1));

  function togglePast(key: string) {
    setExpanded((current) => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  }

  async function confirmRetire() {
    if (!retire || saving.current || retireError) return;
    saving.current = true; setBusy(true);
    try {
      await deactivateTariff(retire.row.id, retire.key);
      setMessage(t("billing.tariff.retiredSuccess", {
        code: retire.row.charge_code,
        effectiveFrom: formatDate(retire.row.effective_from, locale),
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

  const versionRow = (row: ChargeMaster, repeated: boolean) => {
    const state = tariffState(row, today);
    return (
      <tr key={row.id} className="table-row-hover transition-colors">
        <td className={`py-3.5 pr-4 text-sm ${repeated ? "pl-8" : "pl-4"}`}>
          <span className="block break-words font-mono font-semibold text-foreground">{row.charge_code}</span>
          <span className="block max-w-56 break-words text-xs text-muted-foreground">{localizeField(row.description, row.description_hi)}</span>
        </td>
        <td className="px-4 py-3.5 text-sm text-muted-foreground">{chargeCategoryLabel(t, row.charge_category)}</td>
        <td className="whitespace-nowrap px-4 py-3.5 text-right text-sm font-semibold tabular-nums text-foreground">{formatMoney(row.unit_price)}</td>
        <td className="whitespace-nowrap px-4 py-3.5">
          <span className={`${PILL} ${row.scheme_code ? "bg-blue-50 text-blue-700 dark:bg-blue-950/40 dark:text-blue-300" : "bg-muted text-muted-foreground"}`}>
            {row.scheme_code ?? t("billing.tariff.schemeGeneral")}
          </span>
        </td>
        <td className="whitespace-nowrap px-4 py-3.5 text-xs text-muted-foreground">
          <span className="block">{t("billing.tariff.validFrom", { date: formatDate(row.effective_from, locale) })}</span>
          {row.effective_to && <span className="block">{t("billing.tariff.validUntil", { date: formatDate(row.effective_to, locale) })}</span>}
        </td>
        <td className="whitespace-nowrap px-4 py-3.5">
          <span className={`${PILL} ${STATE_CLASS[state]}`}>{t(STATE_KEYS[state])}</span>
        </td>
        <td className="whitespace-nowrap px-4 py-3.5 text-right text-xs">
          {row.is_active ? (
            <div className="flex justify-end gap-2">
              {!row.effective_to && (
                <button type="button" className={`${ROW_ACTION} text-foreground hover:bg-muted`} onClick={() => { setMessage(null); setForm({ revision: row }); }}>
                  {t("billing.tariff.revise")}
                </button>
              )}
              <button type="button" className={`${ROW_ACTION} text-danger hover:bg-danger-muted`} onClick={() => { setMessage(null); setRetireError(null); setRetire({ row, key: newIdempotencyKey() }); }}>
                {t("billing.tariff.retire")}
              </button>
            </div>
          ) : <span className="text-muted-foreground">—</span>}
        </td>
      </tr>
    );
  };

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
                  <th key={key} scope="col" className={`whitespace-nowrap px-4 py-3.5 ${align === "right" ? "text-right" : "text-left"}`}>{t(key)}</th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {groups.slice(visiblePage * pageSize, (visiblePage + 1) * pageSize).map((group) => {
                const open = expanded.has(group.key);
                const versions = open ? [...group.shown, ...group.past] : group.shown;
                return (
                  <Fragment key={group.key}>
                    {versions.map((row, index) => versionRow(row, index > 0))}
                    {group.past.length > 0 && (
                      <tr>
                        <td colSpan={TABLE_COLUMNS.length} className="px-4 pb-3 pt-0 text-xs">
                          <button type="button" aria-expanded={open} className="font-medium text-primary underline" onClick={() => togglePast(group.key)}>
                            {open
                              ? t("billing.tariff.hidePast", { code: group.shown[0].charge_code })
                              : group.past.length === 1
                                ? t("billing.tariff.showPastOne", { code: group.shown[0].charge_code })
                                : t("billing.tariff.showPast", { code: group.shown[0].charge_code, count: group.past.length })}
                          </button>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
        {rows.length === 0 && <p className="px-5 py-10 text-center text-sm text-muted-foreground">{t("billing.tariff.noMatch")}</p>}
        <TablePager count={groups.length} page={visiblePage} rowsPerPage={pageSize} rowsPerPageOptions={[15, 30, 50]}
          onPageChange={setPage} onRowsPerPageChange={(size) => { setPageSize(size); setPage(0); }} />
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
          effectiveFrom: formatDate(retire.row.effective_from, locale),
        })}</Typography>
        <Alert severity="warning">{t("billing.tariff.retireWarning")}</Alert>
      </Stack>}
    </Modal>
  </PageShell>;
}
