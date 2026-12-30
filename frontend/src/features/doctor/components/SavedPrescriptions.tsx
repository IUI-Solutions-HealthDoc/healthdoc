"use client";

/**
 * Prescriptions already saved on a consultation, each with its own print
 * button. Printing used to work only for medicines not saved yet, so after
 * "Save" or "Complete" the patient could no longer be given a paper copy.
 */
import * as React from "react";
import Box from "@mui/material/Box";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";

import { Button } from "@/components/ui/Button";
import { medicineEnded, StopMedicineButton, StoppedNote } from "@/features/prescriptions/StopMedicine";
import { useCurrentUser } from "@/features/session/useCurrentUser";
import { useLocale } from "@/lib/i18n";
import { meridian } from "@/styles/theme";

import type { SavedPrescription, SavedPrescriptionItem } from "../api/prescriptions";
import { usePrescriberRegistration } from "../hooks/usePrescriberRegistration";
import { formatDateTime, frequencyLabel, routeLabel } from "../lib/formatters";
import { doctorButtonSx } from "../panelSx";
import type { EncounterContext } from "../types";
import { PrescriptionPrintView } from "./PrescriptionPrintView";

import "../prescription-print.css";

function directions(item: SavedPrescriptionItem): string {
  return [
    item.dosage,
    item.frequency ? frequencyLabel(item.frequency) : null,
    item.duration_days ? `${item.duration_days}d` : null,
    item.route ? routeLabel(item.route) : null,
  ].filter(Boolean).join(" · ");
}

export function SavedPrescriptions({
  prescriptions,
  context,
  onPrinting,
  onItemStopped,
}: {
  prescriptions: SavedPrescription[];
  context: EncounterContext;
  /** True while one of these is on its way to the printer; the page then hides its own print view. */
  onPrinting?: (printing: boolean) => void;
  onItemStopped: (item: SavedPrescriptionItem) => void;
}) {
  const { t, localizeField } = useLocale();
  const { user } = useCurrentUser();
  const registration = usePrescriberRegistration(context.provider_name);
  const [printing, setPrinting] = React.useState<SavedPrescription | null>(null);

  // The print view has to be on the page before the browser is asked to print.
  React.useEffect(() => {
    if (!printing) return;
    const done = () => {
      setPrinting(null);
      onPrinting?.(false);
    };
    window.addEventListener("afterprint", done);
    window.print();
    return () => window.removeEventListener("afterprint", done);
  }, [printing, onPrinting]);

  return (
    <>
      <Stack spacing={1.5}>
        {prescriptions.map((rx) => (
          <Box
            key={rx.id}
            sx={{ borderRadius: "12px", border: `1px solid ${meridian.border}`, backgroundColor: meridian.surface, p: 1.5 }}
          >
            <Stack direction="row" spacing={1.5} sx={{ alignItems: "flex-start", justifyContent: "space-between", mb: 0.75 }}>
              <Typography sx={{ fontSize: "0.75rem", color: meridian.textSecondary }}>
                {t("doctor.savedPrescriptions.savedAt", { when: formatDateTime(rx.created_at) })}
              </Typography>
              <Button
                variant="outlined"
                size="small"
                sx={doctorButtonSx}
                disabled={!user?.facility.name || rx.items.every(medicineEnded)}
                onClick={() => {
                  onPrinting?.(true);
                  setPrinting(rx);
                }}
              >
                {t("doctor.printPdf")}
              </Button>
            </Stack>
            <Stack spacing={0.5}>
              {rx.items.map((item) => (
                <Stack key={item.id} direction="row" spacing={1.5} sx={{ alignItems: "center", justifyContent: "space-between" }}>
                  <Typography component="div" sx={{ fontSize: "0.8125rem" }}>
                    <span className={medicineEnded(item) ? "line-through opacity-70" : undefined}>
                      <strong>{item.medicine_name}</strong>
                      {directions(item) ? ` — ${directions(item)}` : ""}
                      {item.instructions ? ` (${item.instructions})` : ""}
                    </span>
                    <StoppedNote medicine={item} />
                  </Typography>
                  {rx.can_stop && !medicineEnded(item) ? (
                    <StopMedicineButton<SavedPrescriptionItem>
                      itemId={item.id}
                      medicineName={item.medicine_name}
                      onStopped={onItemStopped}
                    />
                  ) : null}
                </Stack>
              ))}
            </Stack>
            {rx.notes ? (
              <Typography sx={{ fontSize: "0.75rem", color: meridian.textSecondary, mt: 0.75 }}>
                {t("pharmacy.dispense.notes")} {rx.notes}
              </Typography>
            ) : null}
          </Box>
        ))}
      </Stack>
      {printing && user ? (
        <PrescriptionPrintView
          facilityName={localizeField(user.facility.name, user.facility.name_hi)}
          context={context}
          writtenAt={printing.created_at}
          registration={registration}
          items={printing.items
            .filter((item) => !medicineEnded(item))
            .map((item) => ({
              tempId: item.id,
              medicine_name: item.medicine_name,
              is_controlled_drug: false,
              dosage: item.dosage ?? "",
              frequency: item.frequency ?? "",
              duration_days: item.duration_days ?? undefined,
              route: item.route ?? "",
              instructions: item.instructions ?? undefined,
            }))}
          notes={printing.notes ?? undefined}
        />
      ) : null}
    </>
  );
}
