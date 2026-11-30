"use client";

import { use } from "react";

import { PublicPharmacyStock } from "@/features/pharmacy/PublicPharmacyStock";

export default function Page({ params }: { params: Promise<{ facilityId: string }> }) {
  const { facilityId } = use(params);
  return <PublicPharmacyStock facilityId={facilityId} />;
}
