"use client";

import { ChevronRight, FlaskConical, Pill, Radio } from "lucide-react";
import { useState } from "react";

import { Button } from "@/components/ui/Button";
import { Modal } from "@/components/ui/Modal";
import { humanizeCode } from "@/lib/format-age";
import { useLocale } from "@/lib/i18n";

import type { ClinicalOrderSet, OrderItem } from "../types";

function OrderIcon({ type }: { type: OrderItem["type"] }) {
  if (type === "lab") return <FlaskConical aria-hidden className="mt-0.5 size-4 shrink-0 text-emerald-600" />;
  if (type === "pharmacy") return <Pill aria-hidden className="mt-0.5 size-4 shrink-0 text-sky-600" />;
  return <Radio aria-hidden className="mt-0.5 size-4 shrink-0 text-purple-600" />;
}

export function ClinicalOrderSetsModal({
  onClose,
  orderSets,
}: {
  onClose: () => void;
  orderSets: ClinicalOrderSet[];
}) {
  const { t } = useLocale();
  const [selected, setSelected] = useState<ClinicalOrderSet | null>(orderSets[0] ?? null);

  return (
    <Modal
      open
      onClose={onClose}
      title={t("forms.ui.clinicalOrderSets")}
      size="md"
      actions={<Button onClick={onClose}>{t("common.close")}</Button>}
    >
      {orderSets.length === 0 || !selected ? (
        <p className="py-6 text-center text-sm text-muted-foreground">{t("forms.noOrderSets")}</p>
      ) : (
        <>
          <p className="mb-4 rounded-md bg-info-muted p-3 text-sm">{t("forms.ui.previewOnlyNoOrdersArePlaced")}</p>
          <div className="grid gap-4 md:grid-cols-5">
            <ul className="space-y-2 md:col-span-2 md:border-r md:border-border md:pr-3">
              {orderSets.map((set) => (
                <li key={set.id}>
                  <button
                    type="button"
                    aria-pressed={selected.id === set.id}
                    onClick={() => setSelected(set)}
                    className={`flex w-full items-center justify-between gap-2 rounded-lg border p-3 text-left ${
                      selected.id === set.id ? "border-primary bg-primary/10" : "border-border hover:bg-muted"
                    }`}
                  >
                    <span>
                      <span className="block text-sm font-semibold">{set.title}</span>
                      <span className="block text-xs text-muted-foreground">
                        {t("forms.ui.categoryCountItems", {
                          category: humanizeCode(set.category),
                          count: set.orders.length,
                        })}
                      </span>
                    </span>
                    <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                  </button>
                </li>
              ))}
            </ul>
            <div className="md:col-span-3">
              <h3 className="mb-2 text-sm font-semibold">{selected.title}</h3>
              <ul className="max-h-72 space-y-2 overflow-y-auto pr-1">
                {selected.orders.map((item, index) => {
                  const detail = item.dosage
                    ? [item.dosage, item.frequency, item.duration].filter(Boolean).join(" · ")
                    : item.instructions;
                  return (
                    <li key={index} className="flex items-start gap-2 rounded-lg border border-border p-2.5 text-sm">
                      <OrderIcon type={item.type} />
                      <span>
                        <span className="block font-medium">
                          {item.name || item.test_name || item.scan_name || item.directive}
                        </span>
                        {detail && <span className="block text-xs text-muted-foreground">{detail}</span>}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </div>
          </div>
        </>
      )}
    </Modal>
  );
}
