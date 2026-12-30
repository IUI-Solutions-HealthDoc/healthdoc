"use client";

/**
 * The hospitals behind the board, one row each: find one by status, name, code
 * or block, and open its details from anywhere on the row. The table keeps its
 * header in a box of fixed height and pages, so a state with hundreds of
 * hospitals does not push everything else off the screen.
 */
import { Search } from "lucide-react";
import { useMemo, useState, type MouseEvent } from "react";
import QRCode from "react-qr-code";

import { TablePager } from "@/components/tables/TablePager";
import { formatFacilityType } from "@/features/platform/FacilityOnboarding";
import { formatDateTime } from "@/lib/api";
import { useLocale, type MessageKey } from "@/lib/i18n";
import { districtName } from "@/lib/places";

import type { MonitorBoard, MonitorFacilityRow, MonitorStatus } from "./api";
import { formatMonitorReasons } from "./formatters";
import { problemCells, selectHospitals, type HospitalSort, type ProblemCell } from "./hospitalList";

const STATUS_STYLE: Record<MonitorStatus, string> = {
  red: "bg-red-100 text-red-800 border-red-300",
  amber: "bg-amber-100 text-amber-900 border-amber-300",
  green: "bg-emerald-100 text-emerald-800 border-emerald-300",
  grey: "bg-slate-100 text-slate-600 border-slate-300",
};

const STATUS_LABEL = {
  red: "monitor.status.red",
  amber: "monitor.status.amber",
  green: "monitor.status.green",
  grey: "monitor.status.grey",
} as const satisfies Record<MonitorStatus, string>;

const SORTS: { value: HospitalSort; label: MessageKey }[] = [
  { value: "problems", label: "monitor.sort.problems" },
  { value: "name", label: "monitor.sort.name" },
  { value: "waiting", label: "monitor.sort.waiting" },
  { value: "beds", label: "monitor.sort.beds" },
  { value: "stock", label: "monitor.sort.stock" },
];

const HEAD = "px-1 py-2 align-bottom font-sans font-medium";
const HEAD_RIGHT = `${HEAD} text-right`;
const GROUP = "border-b border-l border-border px-1.5 py-1.5 text-center font-sans font-semibold";
/** Starts a new group of columns. */
const EDGE = "border-l border-border";
const SELECT = "h-9 rounded-md border border-border bg-card pl-2.5 pr-9 text-sm disabled:opacity-60";

/** The public stock page for a facility, on this deployment's own address. */
export function stockUrl(facilityId: string): string {
  const origin = typeof window === "undefined" ? "" : window.location.origin;
  return `${origin}/pharmacy-stock/${facilityId}`;
}

export function HospitalTable({
  board,
  selected,
  onOpen,
}: {
  board: MonitorBoard;
  selected: string | null;
  onOpen: (facilityId: string) => void;
}) {
  const { localizeField, t } = useLocale();
  const [status, setStatus] = useState<MonitorStatus | "all">("all");
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<HospitalSort>("problems");
  const [block, setBlock] = useState("");
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(10);

  const { totals, facilities, thresholds } = board;
  const blocks = useMemo(
    () => [...new Set(facilities.map((row) => row.block?.trim()).filter((v): v is string => Boolean(v)))].sort(),
    [facilities],
  );
  // Another district may not have the block chosen in the last one.
  const chosenBlock = blocks.includes(block) ? block : "";
  const rows = useMemo(
    () =>
      selectHospitals(facilities, { status, query, block: chosenBlock, sort }, (row) =>
        localizeField(row.name, row.name_hi),
      ),
    [facilities, status, query, chosenBlock, sort, localizeField],
  );
  // The board reloads every minute; a shorter list must not leave an empty page.
  const lastPage = Math.max(0, Math.ceil(rows.length / pageSize) - 1);
  const shownPage = Math.min(page, lastPage);
  const shown = rows.slice(shownPage * pageSize, (shownPage + 1) * pageSize);

  const filters: { value: MonitorStatus | "all"; label: string; count: number }[] = [
    { value: "all", label: t("monitor.filterAll"), count: totals.facilities },
    { value: "red", label: t("monitor.red"), count: totals.red },
    { value: "amber", label: t("monitor.amber"), count: totals.amber },
    { value: "green", label: t("monitor.status.green"), count: totals.green },
    { value: "grey", label: t("monitor.notReporting"), count: totals.grey },
  ];
  const narrow = (change: () => void) => {
    change();
    setPage(0);
  };

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap gap-1.5" role="group" aria-label={t("monitor.filterStatus")}>
          {filters.map((filter) => (
            <button
              key={filter.value}
              type="button"
              aria-pressed={status === filter.value}
              onClick={() => narrow(() => setStatus(filter.value))}
              className={`h-9 rounded-md border px-3 text-sm font-medium transition-colors ${status === filter.value ? "border-primary bg-primary text-primary-foreground" : "border-border bg-card hover:bg-muted/50"}`}
            >
              {filter.label} <span className="tabular-nums">{filter.count}</span>
            </button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search
              className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
              aria-hidden="true"
            />
            <input
              id="monitor-hospital-search"
              name="hospital_search"
              type="search"
              value={query}
              onChange={(event) => narrow(() => setQuery(event.target.value))}
              placeholder={t("monitor.searchHospital")}
              aria-label={t("monitor.searchHospital")}
              className="h-9 w-56 rounded-md border border-border bg-card pl-8 pr-2 text-sm"
            />
          </div>
          <select
            id="monitor-hospital-sort"
            name="hospital_sort"
            value={sort}
            onChange={(event) => narrow(() => setSort(event.target.value as HospitalSort))}
            aria-label={t("monitor.sortLabel")}
            className={SELECT}
          >
            {SORTS.map((option) => (
              <option key={option.value} value={option.value}>
                {t(option.label)}
              </option>
            ))}
          </select>
          <select
            id="monitor-hospital-block"
            name="hospital_block"
            value={chosenBlock}
            onChange={(event) => narrow(() => setBlock(event.target.value))}
            aria-label={t("monitor.blockLabel")}
            disabled={blocks.length === 0}
            title={blocks.length === 0 ? t("monitor.noBlocks") : undefined}
            className={SELECT}
          >
            <option value="">{t("monitor.allBlocks")}</option>
            {blocks.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="overflow-hidden rounded border border-border">
        <div className="max-h-[34rem] overflow-auto">
          <table className="w-full min-w-[50rem] table-fixed text-xs">
            <colgroup>
              {["7%", "15%", "8.5%", "6.5%", "5%", "6.5%", "8.5%", "7%", "6.5%", "7%", "7%", "5.5%", "7%", "9%"].map(
                (width, index) => (
                  <col key={index} style={{ width }} />
                ),
              )}
            </colgroup>
            <thead className="sticky top-0 z-10 bg-muted text-left text-[11px] leading-tight text-muted-foreground">
              <tr>
                <th colSpan={4} className="border-b border-border" />
                <th colSpan={3} scope="colgroup" className={GROUP}>{t("monitor.group.patients")}</th>
                <th scope="colgroup" className={GROUP}>{t("monitor.group.beds")}</th>
                <th scope="colgroup" className={GROUP}>{t("monitor.group.lab")}</th>
                <th colSpan={2} scope="colgroup" className={GROUP}>{t("monitor.group.pharmacy")}</th>
                <th colSpan={2} scope="colgroup" className={GROUP}>{t("monitor.group.staff")}</th>
                <th className="border-b border-l border-border" />
              </tr>
              <tr>
                <th className={HEAD}>{t("monitor.colStatus")}</th>
                <th className={HEAD}>{t("monitor.colHospital")}</th>
                <th className={HEAD}>{t("monitor.colStockQr")}</th>
                <th className={HEAD}>{t("monitor.district")}</th>
                <th className={`${HEAD_RIGHT} ${EDGE}`}>{t("monitor.opdToday")}</th>
                <th className={HEAD_RIGHT}>{t("monitor.colWaiting")}</th>
                <th className={HEAD_RIGHT}>{t("monitor.emergencyNow")}</th>
                <th className={`${HEAD_RIGHT} ${EDGE}`}>{t("monitor.colBeds")}</th>
                <th className={`${HEAD_RIGHT} ${EDGE}`}>{t("monitor.colLab")}</th>
                <th className={`${HEAD_RIGHT} ${EDGE}`}>{t("monitor.stockShort")}</th>
                <th className={HEAD_RIGHT}>{t("monitor.colExpiring")}</th>
                <th className={`${HEAD_RIGHT} ${EDGE}`}>{t("monitor.colStaff")}</th>
                <th className={HEAD_RIGHT}>{t("monitor.machinesDown")}</th>
                <th className={`${HEAD} ${EDGE}`}>{t("monitor.colLastReport")}</th>
              </tr>
            </thead>
            <tbody>
              {shown.length === 0 ? (
                <tr>
                  <td colSpan={14} className="px-3 py-6 text-center text-sm text-muted-foreground">
                    {facilities.length === 0 ? t("monitor.noFacilities") : t("monitor.noMatch")}
                  </td>
                </tr>
              ) : (
                shown.map((row) => (
                  <HospitalRow
                    key={row.facility_id}
                    row={row}
                    problems={problemCells(row, thresholds)}
                    open={row.facility_id === selected}
                    onOpen={() => onOpen(row.facility_id)}
                  />
                ))
              )}
            </tbody>
          </table>
        </div>
        <TablePager
          count={rows.length}
          page={shownPage}
          rowsPerPage={pageSize}
          onPageChange={setPage}
          onRowsPerPageChange={(size) => narrow(() => setPageSize(size))}
        />
      </div>
      <p className="text-xs text-muted-foreground">{t("monitor.rowHint")}</p>
    </div>
  );
}

function StockQr({ row, name }: { row: MonitorFacilityRow; name: string }) {
  const { t } = useLocale();
  if (!row.publish_pharmacy_stock) {
    return <span className="text-xs text-muted-foreground">{t("monitor.qrOff")}</span>;
  }
  const url = stockUrl(row.facility_id);
  return (
    <a
      href={url}
      target="_blank"
      rel="noreferrer"
      className="inline-flex flex-col items-center gap-1 rounded border border-border bg-white p-1 text-[10px] text-black hover:border-primary"
      title={t("monitor.qrOpen", { name })}
      aria-label={t("monitor.qrOpen", { name })}
    >
      <QRCode value={url} size={36} />
      <span className="text-center leading-tight">{t("monitor.qrScan")}</span>
    </a>
  );
}

function Count({ value, problem, edge }: { value: number | null; problem?: boolean; edge?: boolean }) {
  const tone = problem ? "font-semibold text-red-700" : value === 0 ? "text-slate-400" : "";
  return (
    <td className={`px-1.5 py-2 text-right tabular-nums ${edge ? EDGE : ""} ${tone}`}>{value === null ? "—" : value}</td>
  );
}

function HospitalRow({
  row,
  problems,
  open,
  onOpen,
}: {
  row: MonitorFacilityRow;
  problems: Set<ProblemCell>;
  open: boolean;
  onOpen: () => void;
}) {
  const { locale, localizeField, t } = useLocale();
  const name = localizeField(row.name, row.name_hi);
  const reason = formatMonitorReasons(row.reason_items, row.reasons, t);
  // The whole row opens the details, except where it holds a link of its own.
  const openFromRow = (event: MouseEvent<HTMLTableRowElement>) => {
    if ((event.target as HTMLElement).closest("a, button")) return;
    onOpen();
  };
  return (
    <tr
      onClick={openFromRow}
      className={`cursor-pointer border-t border-border align-top hover:bg-muted/40 ${open ? "bg-muted/50" : ""}`}
    >
      <td className="px-1.5 py-2">
        <span className={`inline-block rounded border px-1.5 py-0.5 text-[11px] font-medium ${STATUS_STYLE[row.status]}`}>
          {t(STATUS_LABEL[row.status])}
        </span>
      </td>
      <td className="px-1.5 py-2">
        <button
          type="button"
          onClick={onOpen}
          className="text-left text-xs font-semibold text-primary underline underline-offset-2 hover:no-underline"
        >
          {name}
        </button>
        <p className="break-words text-[11px] text-muted-foreground">
          {[row.code, formatFacilityType(row.facility_type, t)].filter(Boolean).join(" · ")}
        </p>
        {reason ? <p className="mt-0.5 text-[11px] leading-snug text-foreground/80">{reason}</p> : null}
      </td>
      <td className="px-1.5 py-2">
        <StockQr row={row} name={name} />
      </td>
      <td className="break-words px-1.5 py-2">
        {row.district ? districtName(row.district, locale) : "—"}
        {row.block ? <span className="block text-[11px] text-muted-foreground">{row.block}</span> : null}
      </td>
      <Count value={row.opd_today} edge />
      <Count value={row.queue_waiting} problem={problems.has("waiting")} />
      <Count value={row.emergency_open} />
      <td className={`px-1.5 py-2 text-right tabular-nums ${EDGE} ${problems.has("beds") ? "font-semibold text-red-700" : ""}`}>
        {row.beds_total === null ? "—" : `${row.admitted_now}/${row.beds_total}`}
        {row.bed_occupancy_percent === null ? null : <span className="block text-[11px]">{row.bed_occupancy_percent}%</span>}
      </td>
      <Count value={row.lab_pending} edge />
      <Count value={row.stock_below_reorder} problem={problems.has("stock")} edge />
      <Count value={row.batches_expiring_30d} problem={problems.has("expiring")} />
      <Count value={row.staff_rostered_today} problem={problems.has("staff")} edge />
      <Count value={row.equipment_down} problem={problems.has("machines")} />
      <td className={`px-1.5 py-2 text-[11px] leading-snug text-muted-foreground ${EDGE}`}>
        {row.captured_at ? formatDateTime(row.captured_at, "Asia/Kolkata", locale) : t("monitor.never")}
      </td>
    </tr>
  );
}
