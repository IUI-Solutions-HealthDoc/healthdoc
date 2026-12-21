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
import { getMedicineAlternatives, searchMedicines } from "../api";
import { doctorButtonSx } from "../panelSx";
import type { Medicine, MedicineAlternative } from "../types";

export interface AlternativeMedicinePanelProps {
  /** The out-of-stock or low-stock medicine to find alternatives for. */
  source: Pick<
    Medicine,
    "id" | "name" | "generic_name" | "strength" | "form" | "available_quantity" | "reorder_level"
  >;
  /** Medicine IDs already on other lines of the prescription (excluded or marked). */
  excludeIds?: string[];
  onSelect: (medicine: Medicine) => void;
  actionLabel?: string;
}

export function AlternativeMedicinePanel({
  source,
  excludeIds = [],
  onSelect,
  actionLabel,
}: AlternativeMedicinePanelProps) {
  const { locale, t } = useLocale();
  const [alternatives, setAlternatives] = React.useState<MedicineAlternative[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);

  const [manualQuery, setManualQuery] = React.useState("");
  const [manualResults, setManualResults] = React.useState<Medicine[]>([]);
  const [manualLoading, setManualLoading] = React.useState(false);

  React.useEffect(() => {
    let live = true;
    setLoading(true);
    setError(null);
    void getMedicineAlternatives(source.id)
      .then((rows) => {
        if (live) setAlternatives(rows);
      })
      .catch((reason) => {
        if (live) setError(getUserFacingError(reason, t("doctor.stock.errAlternatives")));
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [source.id, t]);

  React.useEffect(() => {
    const q = manualQuery.trim();
    if (!q) {
      setManualResults([]);
      setManualLoading(false);
      return;
    }
    let live = true;
    setManualLoading(true);
    const timer = window.setTimeout(() => {
      void searchMedicines(q, { inStockOnly: true, limit: 15 })
        .then((rows) => {
          if (live) setManualResults(rows.filter((m) => m.id !== source.id));
        })
        .catch(() => {
          if (live) setManualResults([]);
        })
        .finally(() => {
          if (live) setManualLoading(false);
        });
    }, 200);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [manualQuery, source.id]);

  const excluded = React.useMemo(() => new Set(excludeIds), [excludeIds]);
  const visibleAlternatives = alternatives.filter((a) => !excluded.has(a.id));
  const visibleManual = manualResults.filter((m) => !excluded.has(m.id));
  const ctaLabel = actionLabel ?? t("doctor.stock.useAlternative");

  return (
    <Box
      sx={{
        borderRadius: "12px",
        border: `1px solid ${meridian.border}`,
        backgroundColor: meridian.surface,
        p: 1.5,
        display: "flex",
        flexDirection: "column",
        gap: 1.5,
      }}
    >
      <Box>
        <Typography sx={{ fontSize: "0.8125rem", fontWeight: 700, color: meridian.textPrimary }}>
          {t("doctor.stock.alternativesTitle")}
        </Typography>
        <Typography sx={{ fontSize: "0.75rem", color: meridian.textSecondary }}>
          {t("doctor.stock.alternativesSubtitle", { name: source.name })}
        </Typography>
      </Box>

      {error ? <Alert severity="error">{error}</Alert> : null}

      {loading ? (
        <Stack direction="row" spacing={1} sx={{ alignItems: "center", py: 1 }}>
          <CircularProgress size={16} />
          <Typography sx={{ fontSize: "0.8125rem", color: meridian.textSecondary }}>
            {t("doctor.stock.loadingAlternatives")}
          </Typography>
        </Stack>
      ) : visibleAlternatives.length === 0 ? (
        <Typography sx={{ fontSize: "0.8125rem", color: meridian.textSecondary }}>
          {t("doctor.stock.noAutoAlternatives")}
        </Typography>
      ) : (
        <Stack spacing={1}>
          {visibleAlternatives.map((alt) => (
            <Box
              key={alt.id}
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
                  <Typography sx={{ fontSize: "0.875rem", fontWeight: 700 }}>{alt.name}</Typography>
                  {alt.strength ? (
                    <Typography sx={{ fontSize: "0.75rem", color: meridian.textSecondary }}>
                      {alt.strength}
                    </Typography>
                  ) : null}
                  <Badge variant={alt.match_reason === "same_ingredient" ? "success" : "secondary"}>
                    {alt.match_reason === "same_ingredient"
                      ? t("doctor.stock.matchSameIngredient")
                      : t("doctor.stock.matchSameClass")}
                  </Badge>
                  {alt.is_controlled_drug ? (
                    <Badge variant="destructive">{t("doctor.ui.controlled")}</Badge>
                  ) : null}
                </Stack>
                <Typography sx={{ fontSize: "0.75rem", color: meridian.textSecondary, mt: 0.25 }}>
                  {[
                    alt.generic_name,
                    alt.form,
                    alt.nearest_expiry
                      ? t("doctor.stock.expiresShort", {
                          date: formatDate(alt.nearest_expiry, locale),
                        })
                      : undefined,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </Typography>
              </Box>

              <Stack direction="row" spacing={1} sx={{ alignItems: "center", flexShrink: 0 }}>
                <StockLevelBadge
                  quantity={alt.available_quantity ?? 0}
                  minimumQuantity={alt.reorder_level ?? 0}
                  showQuantity
                />
                <Button
                  variant="contained"
                  size="small"
                  sx={doctorButtonSx}
                  onClick={() => onSelect(alt)}
                >
                  {ctaLabel}
                </Button>
              </Stack>
            </Box>
          ))}
        </Stack>
      )}

      <Box sx={{ borderTop: `1px solid ${meridian.border}`, pt: 1.25 }}>
        <TextField
          id={`alt-search-${source.id}`}
          name="alternative_medicine_search"
          size="small"
          fullWidth
          label={t("doctor.stock.searchOtherInStock")}
          placeholder={t("doctor.medicineSearchPlaceholder")}
          value={manualQuery}
          onChange={(e) => setManualQuery(e.target.value)}
        />
        {manualLoading ? (
          <Typography sx={{ fontSize: "0.75rem", color: meridian.textSecondary, mt: 0.75 }}>
            {t("common.loading")}
          </Typography>
        ) : manualQuery.trim() && visibleManual.length === 0 ? (
          <Typography sx={{ fontSize: "0.75rem", color: meridian.textSecondary, mt: 0.75 }}>
            {t("doctor.stock.noInStockMatch")}
          </Typography>
        ) : visibleManual.length > 0 ? (
          <Stack spacing={0.75} sx={{ mt: 1 }}>
            {visibleManual.slice(0, 6).map((med) => (
              <Box
                key={med.id}
                sx={{
                  display: "flex",
                  flexWrap: "wrap",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 1,
                  px: 1.25,
                  py: 0.875,
                  borderRadius: "8px",
                  border: `1px solid ${meridian.border}`,
                  backgroundColor: "#ffffff",
                }}
              >
                <Box sx={{ minWidth: 0, flex: 1 }}>
                  <Typography sx={{ fontSize: "0.8125rem", fontWeight: 600 }}>
                    {med.name}
                    {med.strength ? ` · ${med.strength}` : ""}
                  </Typography>
                  <Typography sx={{ fontSize: "0.75rem", color: meridian.textSecondary }}>
                    {[med.generic_name, med.form].filter(Boolean).join(" · ")}
                  </Typography>
                </Box>
                <Stack direction="row" spacing={1} sx={{ alignItems: "center", flexShrink: 0 }}>
                  <StockLevelBadge
                    quantity={med.available_quantity ?? 0}
                    minimumQuantity={med.reorder_level ?? 0}
                    showQuantity
                  />
                  <Button
                    variant="outlined"
                    size="small"
                    sx={doctorButtonSx}
                    onClick={() => onSelect(med)}
                  >
                    {ctaLabel}
                  </Button>
                </Stack>
              </Box>
            ))}
          </Stack>
        ) : null}
      </Box>
    </Box>
  );
}
