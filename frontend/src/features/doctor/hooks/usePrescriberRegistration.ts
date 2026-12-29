"use client";

import { useEffect, useState } from "react";

import { getMyProfile } from "@/features/session/api";

/**
 * The signed-in doctor's registration number, for the printed prescription.
 * Null unless they are the prescriber named on it: a colleague's paper must
 * not carry somebody else's number.
 */
export function usePrescriberRegistration(prescriberName: string): string | null {
  const [registration, setRegistration] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    getMyProfile()
      .then((profile) => {
        if (!cancelled) setRegistration(profile.full_name === prescriberName ? profile.registration_number || null : null);
      })
      .catch(() => {
        if (!cancelled) setRegistration(null);
      });
    return () => {
      cancelled = true;
    };
  }, [prescriberName]);
  return registration;
}
