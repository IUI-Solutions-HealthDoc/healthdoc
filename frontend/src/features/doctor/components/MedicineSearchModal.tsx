"use client";

import * as React from "react";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Checkbox from "@mui/material/Checkbox";
import FormControlLabel from "@mui/material/FormControlLabel";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";

import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Modal } from "@/components/ui/Modal";
import { SearchAutocomplete } from "@/components/ui/SearchAutocomplete";
import StockLevelBadge from "@/components/ui/StockLevelBadge";
import { getUserFacingError } from "@/lib/api";
import { formatDate } from "@/lib/dates";
import { useLocale } from "@/lib/i18n";
import { meridian } from "@/styles/theme";
import { searchMedicines } from "../api";
import { doctorButtonSx } from "../panelSx";
import type { Medicine } from "../types";
import { AlternativeMedicinePanel } from "./AlternativeMedicinePanel";

export interface MedicineSearchModalProps {
  open: boolean;
  onClose: () => void;
  onPick: (medicine: Medicine) => void;
  excludeIds?: string[];
  savedIds?: string[];
}

export function MedicineSearchModal({
  open,
  onClose,
  onPick,
  excludeIds = [],
  savedIds = [],
}: MedicineSearchModalProps) {
  const { locale, t } = useLocale();
  const [options, setOptions] = React.useState<Medicine[]>([]);
  const [value, setValue] = React.useState<Medicine | null>(null);
  const [query, setQuery] = React.useState("");
  const [inStockOnly, setInStockOnly] = React.useState(false);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const reqSeq = React.useRef(0);

  const runSearch = React.useCallback(
    (term: string, stockOnly: boolean) => {
      const seq = ++reqSeq.current;
      setLoading(true);
      setError(null);
      void searchMedicines(term, { inStockOnly: stockOnly, limit: 30 })
        .then((rows) => {
          if (seq === reqSeq.current) setOptions(rows);
        })
        .catch((reason) => {
          if (seq === reqSeq.current) {
            setOptions([]);
            setError(getUserFacingError(reason, t("doctor.stock.errLoad")));
          }
        })
        .finally(() => {
          if (seq === reqSeq.current) setLoading(false);
        });
    },
    [t],
  );

  React.useEffect(() => {
    if (!open) return;
    runSearch(query, inStockOnly);
  }, [open, query, inStockOnly, runSearch]);

  const close = () => {
    setValue(null);
    setQuery("");
    setError(null);
    onClose();
  };

  const pickAndClose = (medicine: Medicine) => {
    onPick(medicine);
    close();
  };

  const selectedQty = value?.available_quantity ?? 0;
  const selectedReorder = value?.reorder_level ?? 0;
  const selectedOut = Boolean(value) && selectedQty <= 0;
  const selectedLow = Boolean(value) && selectedQty > 0 && selectedReorder > 0 && selectedQty <= selectedReorder;
  const selectedInDraft = Boolean(value && excludeIds.includes(value.id));
  const selectedInSaved = Boolean(value && !selectedInDraft && savedIds.includes(value.id));
  const selectedAlreadyPrescribed = selectedInDraft || selectedInSaved;
  const allExcludedIds = React.useMemo(
    () => Array.from(new Set([...excludeIds, ...savedIds])),
    [excludeIds, savedIds],
  );

  return (
    <Modal
      open={open}
      onClose={close}
      title={t("doctor.medicineModalTitle")}
      size="md"
      actions={
        <>
          <Button sx={doctorButtonSx} onClick={close}>
            {t("common.cancel")}
          </Button>
          <Button
            variant={selectedOut ? "outlined" : "contained"}
            sx={doctorButtonSx}
            onClick={() => value && pickAndClose(value)}
            disabled={!value || selectedAlreadyPrescribed}
          >
            {selectedOut ? t("doctor.stock.addAnywayOutOfStock") : t("doctor.medicineModalAdd")}
          </Button>
        </>
      }
    >
      <Stack spacing={2}>
        <FormControlLabel
          control={
            <Checkbox
              id="medicine-search-in-stock-only"
              name="in_stock_only"
              size="small"
              checked={inStockOnly}
              onChange={(e) => setInStockOnly(e.target.checked)}
            />
          }
          label={
            <Typography sx={{ fontSize: "0.8125rem", color: meridian.textSecondary }}>
              {t("doctor.stock.showInStockOnly")}
            </Typography>
          }
        />

        <SearchAutocomplete<Medicine>
          label={t("doctor.medicineSearchLabel")}
          placeholder={t("doctor.medicineSearchPlaceholder")}
          options={options}
          value={value}
          loading={loading}
          onChange={setValue}
          onInputChange={(q) => setQuery(q)}
          getOptionKey={(m) => m.id}
          getOptionLabel={(m) => m.name}
          getOptionSubtext={(m) =>
            [m.generic_name, m.strength, m.form, m.is_controlled_drug ? t("doctor.ui.controlled") : undefined]
              .filter(Boolean)
              .join(" · ")
          }
          renderOptionBadge={(m) => (
            <StockLevelBadge
              quantity={m.available_quantity ?? 0}
              minimumQuantity={m.reorder_level ?? 0}
              showQuantity
            />
          )}
          isOptionEqualToValue={(a, b) => a.id === b.id}
        />

        {error ? <Alert severity="error">{error}</Alert> : null}

        {value && selectedAlreadyPrescribed ? (
          <Alert severity="warning">
            {selectedInDraft
              ? t("doctor.stock.alreadyOnPrescription", { name: value.name })
              : t("doctor.stock.alreadyPrescribedInVisit", { name: value.name })}
          </Alert>
        ) : null}

        {value ? (
          <Box
            sx={{
              borderRadius: "12px",
              border: `1px solid ${meridian.border}`,
              backgroundColor: meridian.surface,
              p: 1.5,
              display: "flex",
              flexWrap: "wrap",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 1.25,
            }}
          >
            <Box sx={{ minWidth: 0 }}>
              <Stack direction="row" spacing={0.75} sx={{ flexWrap: "wrap", alignItems: "center" }}>
                <Typography sx={{ fontSize: "0.875rem", fontWeight: 700 }}>{value.name}</Typography>
                {value.strength ? (
                  <Typography sx={{ fontSize: "0.75rem", color: meridian.textSecondary }}>
                    {value.strength}
                  </Typography>
                ) : null}
                {value.is_controlled_drug ? (
                  <Badge variant="destructive">{t("doctor.ui.controlled")}</Badge>
                ) : null}
              </Stack>
              <Typography sx={{ fontSize: "0.75rem", color: meridian.textSecondary, mt: 0.25 }}>
                {[
                  value.generic_name,
                  value.form,
                  value.nearest_expiry
                    ? t("doctor.stock.expiresShort", {
                        date: formatDate(value.nearest_expiry, locale),
                      })
                    : undefined,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </Typography>
            </Box>
            <StockLevelBadge
              quantity={selectedQty}
              minimumQuantity={selectedReorder}
              showQuantity
            />
          </Box>
        ) : null}

        {value && (selectedOut || selectedLow) ? (
          <>
            <Alert severity={selectedOut ? "error" : "warning"}>
              {selectedOut
                ? t("doctor.stock.outOfStockWarning", { name: value.name })
                : t("doctor.stock.lowStockWarning", {
                    name: value.name,
                    qty: selectedQty,
                  })}
            </Alert>
            <AlternativeMedicinePanel
              source={value}
              excludeIds={allExcludedIds}
              onSelect={pickAndClose}
            />
          </>
        ) : null}
      </Stack>
    </Modal>
  );
}
