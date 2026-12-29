"use client";

import { useEffect, useState } from "react";
import { Plus } from "lucide-react";

import { useLocale } from "@/lib/i18n";
import {
  getPlatformLocations,
  listPlatformFacilities,
  type PlatformFacility,
  type PlatformLocations,
} from "@/features/platform/api";
import { ControlRoomOfficers } from "@/features/platform/ControlRoomOfficers";
import { usePageTitle } from "@/lib/use-page-title";

export default function SuperadminOfficersPage() {
  const { t } = useLocale();
  usePageTitle(t("platform.officersTitle"));
  const [locations, setLocations] = useState<PlatformLocations | null>(null);
  const [facilities, setFacilities] = useState<PlatformFacility[]>([]);
  const [addOfficerOpen, setAddOfficerOpen] = useState(false);

  useEffect(() => {
    let active = true;
    void Promise.all([
      getPlatformLocations().catch(() => null),
      listPlatformFacilities({ page: 1, pageSize: 100 }).catch(() => null),
    ]).then(([locs, facList]) => {
      if (!active) return;
      if (locs) setLocations(locs);
      if (facList) setFacilities(facList.items);
    });
    return () => {
      active = false;
    };
  }, []);

  return (
    <div className="min-w-0 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[11px] font-semibold uppercase tracking-wider text-primary">
            {t("superadmin.eyebrow")}
          </p>
          <h1 className="mt-0.5 text-2xl font-semibold tracking-tight text-foreground">
            {t("platform.officersTitle")}
          </h1>
          <p className="mt-0.5 text-sm text-muted-foreground">
            {t("platform.officersIntro")}
          </p>
        </div>

        <button
          type="button"
          onClick={() => setAddOfficerOpen(true)}
          className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-md bg-primary px-3.5 text-sm font-medium text-primary-foreground shadow-xs hover:opacity-95"
        >
          <Plus className="h-4 w-4" />
          {t("superadmin.addOfficerShort")}
        </button>
      </div>

      <ControlRoomOfficers
        facilities={facilities}
        locations={locations}
        createOpen={addOfficerOpen}
        onOpenCreate={() => setAddOfficerOpen(true)}
        onCloseCreate={() => setAddOfficerOpen(false)}
      />
    </div>
  );
}
