"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Box from "@mui/material/Box";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import { RefreshButton } from "@/components/common/RefreshButton";
import { EmptyState, ErrorState } from "@/components/ui/AsyncState";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Modal } from "@/components/ui/Modal";
import { StatusChip } from "@/components/ui/StatusChip";
import { formatDateTime, getUserFacingError } from "@/lib/api";
import { useLocale, translate } from "@/lib/i18n";
import { listExternalReferrals, type ExternalReferral, type ReferralPage, type ReferralState } from "../api/externalReferrals";
import { ExternalResultPanel } from "./ExternalResultPanel";

const PAGE_SIZE = 25;

const cell = "p-3 align-top";

export function ExternalReferralInbox() {
  const { t, locale } = useLocale();
  const [state, setState] = useState<ReferralState>("pending");
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<ReferralPage | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<ExternalReferral | null>(null);
  const live = useRef(false), generation = useRef(0);

  const refresh = useCallback(async () => {
    const request = ++generation.current;
    setLoading(true); setError(null);
    try {
      const result = await listExternalReferrals(state, offset, PAGE_SIZE);
      if (live.current && request === generation.current) setPage(result);
    } catch (cause) {
      if (live.current && request === generation.current) {
        setPage(null); setError(getUserFacingError(cause, translate("doctor.msg.theReferralInboxCouldNotBe")));
      }
    } finally {
      if (live.current && request === generation.current) setLoading(false);
    }
  }, [state, offset]);
  useEffect(() => {
    const requests = generation;
    live.current = true; void refresh();
    return () => { live.current = false; requests.current++; };
  }, [refresh]);

  /** Another filter or page: the old patients leave the screen before the new
   * ones are read, so a slow read can't be taken for the new list. */
  const show = (nextState: ReferralState, nextOffset: number) => {
    setState(nextState); setOffset(nextOffset);
    setPage(null); setSelected(null); setError(null); setLoading(true);
  };

  // Keep a confirmed receipt visible when its order leaves the pending filter.
  const current = selected && (page?.items.find((row) => row.id === selected.id) ?? selected);

  return <Stack spacing={2}>
    <Box>
      <Typography component="h2" sx={{ fontSize: "1.125rem", fontWeight: 700 }}>{t("doctor.resultsTabExternal")}</Typography>
      <p className="mt-1 text-sm text-muted-foreground">{t("doctor.ui.yourReferredOrdersAcrossVisitsIncluding")}</p>
    </Box>
    {/* The filter has its own width: its text was cut off at the edge (QA 12
        Oct 2026). Refresh sits with it, not alone on a line (QA 25 Dec 2026). */}
    <div className="flex flex-wrap items-center gap-3">
      <label className="flex flex-wrap items-center gap-2 text-sm font-medium">{t("doctor.ui.referralStatus")}
        <select value={state} onChange={(event) => show(event.target.value as ReferralState, 0)}
          className="min-w-52 rounded-md border border-border bg-card p-2 font-normal">
          <option value="pending">{t("doctor.ui.pendingReceipt")}</option><option value="completed">{t("appointment.status.completed")}</option>
          <option value="cancelled">{t("appointment.status.cancelled")}</option><option value="all">{t("doctor.ui.allReferrals")}</option>
        </select>
      </label>
      <RefreshButton loading={loading} label={t("doctor.ui.refreshReferrals")} onClick={() => void refresh()} />
      {page && page.items.length > 0 ? <p role="status" className="text-sm text-muted-foreground">
        {t("doctor.ui.referralsShown", { from: offset + 1, to: offset + page.items.length, total: page.total })}
      </p> : null}
    </div>

    {error ? <ErrorState message={error} onRetry={() => void refresh()} />
      : !page ? <p role="status">{t("doctor.ui.loadingReferrals")}</p>
      : page.items.length === 0 ? (offset > 0
        ? <EmptyState title={t("doctor.ui.noReferralsOnThisPage")} description={t("doctor.ui.goBackToThePreviousPage")} />
        : state === "all"
          ? <EmptyState title={t("doctor.ui.noReferralsYet")} description={t("doctor.ui.noReferralsYetHelp")} />
          : <EmptyState title={t("doctor.ui.noReferralsWithThisStatus")} description={t("doctor.ui.chooseAnotherStatus")} />)
      : <Box className="surface-card" sx={{ overflowX: "auto" }}><table className="w-full text-left text-sm">
          <caption className="sr-only">{t("doctor.ui.externalReferralOrders")}</caption>
          <thead className="bg-muted text-xs text-muted-foreground"><tr>
            <th scope="col" className="p-3">{t("common.patient")}</th>
            <th scope="col" className="p-3">{t("doctor.ui.orderAndVisit")}</th>
            <th scope="col" className="p-3">{t("common.status")}</th>
            <th scope="col" className="p-3">{t("doctor.ui.resultsReceived")}</th>
            <th scope="col" className="p-3"><span className="sr-only">{t("common.actions")}</span></th>
          </tr></thead>
          <tbody>{page.items.map((row) => <tr key={row.id} className="border-t border-border">
            <td className={cell}><p className="font-semibold">{row.patient_name}</p>
              <p className="text-xs text-muted-foreground">{row.patient_identifier || t("doctor.ui.identifierNotRecorded")}</p></td>
            <td className={cell}>{row.requested_item ? <p className="font-semibold">{row.requested_item}</p> : null}
              <p>{row.order_number} · {t(`doctor.orderType.${row.order_type}`)}</p>
              <p className="text-xs text-muted-foreground">{t("doctor.ui.visit")} {row.visit_number} · {formatDateTime(row.ordered_at, undefined, locale)}</p></td>
            <td className={cell}><span className="flex flex-wrap items-center gap-1.5">
              <StatusChip status={row.status} />
              {row.priority === "routine" ? null
                : <Badge variant={row.priority === "stat" ? "destructive" : "secondary"}>{t(`doctor.orderPriority.${row.priority}`)}</Badge>}
            </span></td>
            <td className={cell}>{row.result_count === 0 ? t("doctor.ui.noneYet") : <><p>{row.result_count}</p>
              {row.last_received_at ? <p className="text-xs text-muted-foreground">{t("doctor.ui.lastReceived", { date: formatDateTime(row.last_received_at, undefined, locale) })}</p> : null}</>}</td>
            <td className={`${cell} text-right`}><Button variant="outlined" size="small"
              aria-label={translate("doctor.msg.outsideResultsForOrderNumber", undefined, { order_number: row.order_number })}
              onClick={() => setSelected(row)}>{t("doctor.outsideResults")}</Button></td>
          </tr>)}</tbody>
        </table></Box>}

    {offset > 0 || (page && page.total > PAGE_SIZE) ? <Stack direction="row" spacing={1.5}>
      <Button variant="outlined" size="small" disabled={loading || offset === 0}
        onClick={() => show(state, Math.max(0, offset - PAGE_SIZE))}>{t("doctor.ui.previousReferrals")}</Button>
      <Button variant="outlined" size="small" disabled={loading || !page || offset + PAGE_SIZE >= page.total}
        onClick={() => show(state, offset + PAGE_SIZE)}>{t("doctor.ui.nextReferrals")}</Button>
    </Stack> : null}

    {/* Over the list, not under up to 25 rows. A click beside it doesn't close
        it: that would lose a half-typed result. */}
    {current ? <Modal open size="form" keepOnOutsideClick onClose={() => setSelected(null)} title={t("doctor.outsideResults")}>
      <ExternalResultPanel order={{ ...current, detail_status: "header_only", item_label: current.requested_item ?? t(`doctor.orderType.${current.order_type}`) }}
        patientId={current.patient_id}
        patientLabel={`${current.patient_name} · ${current.patient_identifier || t("doctor.ui.identifierNotRecorded")} · ${t("doctor.ui.visit")} ${current.visit_number}`}
        onSaved={refresh} />
    </Modal> : null}
  </Stack>;
}
