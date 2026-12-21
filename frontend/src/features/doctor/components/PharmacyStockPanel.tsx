"use client";

import * as React from "react";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import CircularProgress from "@mui/material/CircularProgress";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";

import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import StockLevelBadge from "@/components/ui/StockLevelBadge";
import { getUserFacingError } from "@/lib/api";
import { formatDate } from "@/lib/dates";
import { useLocale } from "@/lib/i18n";
import { meridian } from "@/styles/theme";
import { searchMedicines } from "../api";
import { doctorButtonSx } from "../panelSx";
import type { Medicine } from "../types";

type StockFilter = "all" | "in_stock" | "low_or_out";

export interface PharmacyStockPanelProps {
  /** Medicine IDs already added to the current draft prescription. */
  prescribedIds: string[];
  onPrescribe: (medicine: Medicine) => void;
  onFindAlternatives: (medicine: Medicine) => void;
}

export function PharmacyStockPanel({
  prescribedIds,
  onPrescribe,
  onFindAlternatives,
}: PharmacyStockPanelProps) {
  const { locale, t } = useLocale();
  const [query, setQuery] = React.useState("");
  const [filter, setFilter] = React.useState<StockFilter>("all");
  const [items, setItems] = React.useState<Medicine[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [reloadTick, setReloadTick] = React.useState(0);

  React.useEffect(() => {
    let live = true;
    setLoading(true);
    setError(null);
    const timer = window.setTimeout(() => {
      void searchMedicines(query, {
        inStockOnly: filter === "in_stock",
        limit: 50,
      })
        .then((rows) => {
          if (live) setItems(rows);
        })
        .catch((reason) => {
          if (live) setError(getUserFacingError(reason, t("doctor.stock.errLoad")));
        })
        .finally(() => {
          if (live) setLoading(false);
        });
    }, query ? 200 : 0);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [query, filter, reloadTick, t]);

  const prescribed = React.useMemo(() => new Set(prescribedIds), [prescribedIds]);

  const filteredItems = React.useMemo(() => {
    if (filter !== "low_or_out") return items;
    return items.filter((m) => {
      const qty = m.available_quantity ?? 0;
      const reorder = m.reorder_level ?? 0;
      return qty <= 0 || (reorder > 0 && qty <= reorder);
    });
  }, [items, filter]);

  return (
    <Box
      sx={{
        borderRadius: "12px",
        border: `1px solid ${meridian.border}`,
        backgroundColor: meridian.surface,
        p: 2,
        display: "flex",
        flexDirection: "column",
        gap: 1.5,
      }}
    >
      <Stack
        direction="row"
        spacing={1.5}
        sx={{ flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 1 }}
      >
        <Box>
          <Typography sx={{ fontSize: "0.9375rem", fontWeight: 700 }}>
            {t("doctor.stock.panelTitle")}
          </Typography>
          <Typography sx={{ fontSize: "0.75rem", color: meridian.textSecondary }}>
            {t("doctor.stock.panelSubtitle")}
          </Typography>
        </Box>
        <Button
          variant="outlined"
          size="small"
          sx={doctorButtonSx}
          disabled={loading}
          onClick={() => setReloadTick((n) => n + 1)}
        >
          {t("common.refresh")}
        </Button>
      </Stack>

      <Stack
        direction={{ xs: "column", sm: "row" }}
        spacing={1.25}
        sx={{ alignItems: { sm: "center" }, justifyContent: "space-between" }}
      >
        <TextField
          id="doctor-pharmacy-stock-search"
          name="doctor_pharmacy_stock_search"
          size="small"
          label={t("doctor.medicineSearchLabel")}
          placeholder={t("doctor.medicineSearchPlaceholder")}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          sx={{ flex: 1, maxWidth: { sm: 380 } }}
        />
        <Stack direction="row" spacing={0.75} sx={{ flexWrap: "wrap", gap: 0.75 }}>
          {(
            [
              ["all", "doctor.stock.filterAll"],
              ["in_stock", "doctor.stock.filterInStock"],
              ["low_or_out", "doctor.stock.filterLowOrOut"],
            ] as const
          ).map(([key, labelKey]) => (
            <Button
              key={key}
              size="small"
              variant={filter === key ? "contained" : "outlined"}
              sx={doctorButtonSx}
              onClick={() => setFilter(key)}
            >
              {t(labelKey)}
            </Button>
          ))}
        </Stack>
      </Stack>

      {error ? <Alert severity="error">{error}</Alert> : null}

      {loading ? (
        <Stack direction="row" spacing={1} sx={{ alignItems: "center", py: 1.5 }}>
          <CircularProgress size={18} />
          <Typography sx={{ fontSize: "0.8125rem", color: meridian.textSecondary }}>
            {t("common.loading")}
          </Typography>
        </Stack>
      ) : filteredItems.length === 0 ? (
        <Typography sx={{ fontSize: "0.8125rem", color: meridian.textSecondary, py: 1 }}>
          {t("doctor.stock.noStockRows")}
        </Typography>
      ) : (
        <Box sx={{ maxHeight: 320, overflowY: "auto", pr: 0.5 }}>
          <Stack spacing={1}>
            {filteredItems.map((med) => {
              const qty = med.available_quantity ?? 0;
              const reorder = med.reorder_level ?? 0;
              const isOut = qty <= 0;
              const isLow = qty > 0 && reorder > 0 && qty <= reorder;
              const alreadyAdded = prescribed.has(med.id);

              return (
                <Box
                  key={med.id}
                  sx={{
                    display: "flex",
                    flexWrap: "wrap",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 1.25,
                    p: 1.25,
                    borderRadius: "10px",
                    border: `1px solid ${meridian.border}`,
                    backgroundColor: "#ffffff",
                  }}
                >
                  <Box sx={{ minWidth: 0, flex: 1 }}>
                    <Stack direction="row" spacing={0.75} sx={{ flexWrap: "wrap", alignItems: "center", gap: 0.75 }}>
                      <Typography sx={{ fontSize: "0.875rem", fontWeight: 700 }}>{med.name}</Typography>
                      {med.strength ? (
                        <Typography sx={{ fontSize: "0.75rem", color: meridian.textSecondary }}>
                          {med.strength}
                        </Typography>
                      ) : null}
                      {med.is_controlled_drug ? (
                        <Badge variant="destructive">{t("doctor.ui.controlled")}</Badge>
                      ) : null}
                    </Stack>
                    <Typography sx={{ fontSize: "0.75rem", color: meridian.textSecondary, mt: 0.25 }}>
                      {[
                        med.generic_name,
                        med.form,
                        med.nearest_expiry
                          ? t("doctor.stock.expiresShort", {
                              date: formatDate(med.nearest_expiry, locale),
                            })
                          : undefined,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </Typography>
                  </Box>

                  <Stack direction="row" spacing={1} sx={{ alignItems: "center", flexShrink: 0, flexWrap: "wrap" }}>
                    <StockLevelBadge quantity={qty} minimumQuantity={reorder} showQuantity />
                    {isOut || isLow ? (
                      <Button
                        variant="outlined"
                        size="small"
                        sx={doctorButtonSx}
                        onClick={() => onFindAlternatives(med)}
                      >
                        {t("doctor.stock.alternativesBtn")}
                      </Button>
                    ) : null}
                    <Button
                      variant={isOut ? "outlined" : "contained"}
                      size="small"
                      sx={doctorButtonSx}
                      disabled={alreadyAdded}
                      onClick={() => onPrescribe(med)}
                    >
                      {alreadyAdded ? t("doctor.stock.added") : t("doctor.stock.prescribeBtn")}
                    </Button>
                  </Stack>
                </Box>
              );
            })}
          </Stack>
        </Box>
      )}
    </Box>
  );
}
