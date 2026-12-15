"use client";

/**
 * The QR code for the pharmacy counter. It encodes this deployment's public
 * stock page for the signed-in user's own facility: the facility comes from
 * /users/me, never from the URL, so staff cannot print another hospital's code.
 */
import QRCode from "react-qr-code";

import { useCurrentUser } from "@/features/session/useCurrentUser";
import { useLocale } from "@/lib/i18n";

export function StockQrCard() {
  const { t } = useLocale();
  const { user, loading, error } = useCurrentUser();

  if (loading) return <p className="p-6 text-sm text-muted-foreground">{t("common.loading")}</p>;
  if (!user) {
    return (
      <p className="p-6 text-sm text-danger" role="alert">
        {error}
      </p>
    );
  }
  const url = `${window.location.origin}/pharmacy-stock/${user.facility.id}`;
  // While publishing is off the page behind the code shows nothing, so a code
  // printed now would hang at the counter and work for nobody (QA Dec 2026).
  // Only an explicit `true` counts: unknown is treated as off.
  const published = user.facility.publish_pharmacy_stock === true;
  if (!published) {
    return (
      <div className="space-y-4 p-6">
        <h1 className="text-xl font-semibold">{t("stock.qrTitle")}</h1>
        <p className="text-sm text-muted-foreground">{t("stock.qrIntro")}</p>
        <p className="rounded border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900" role="status">
          {t("stock.qrOff")} The QR code and Print button appear once it is turned on.
        </p>
      </div>
    );
  }
  return (
    <div className="space-y-4 p-6">
      <div className="print:hidden">
        <h1 className="text-xl font-semibold">{t("stock.qrTitle")}</h1>
        <p className="text-sm text-muted-foreground">{t("stock.qrIntro")}</p>
      </div>
      <figure className="inline-flex flex-col items-center gap-3 rounded-lg border border-border bg-white p-6 text-black">
        <p className="text-lg font-semibold">{user.facility.name}</p>
        <p className="text-sm">{t("stock.title")}</p>
        <QRCode value={url} size={240} aria-label={url} />
        <figcaption className="max-w-64 break-all text-center text-xs">{url}</figcaption>
      </figure>
      <div className="flex gap-2 print:hidden">
        <button type="button" onClick={() => window.print()} className="rounded-md border border-primary bg-primary px-3 py-1.5 text-sm text-primary-foreground">
          {t("stock.qrPrint")}
        </button>
        <a href={url} target="_blank" rel="noreferrer" className="rounded-md border border-border px-3 py-1.5 text-sm">
          {t("stock.qrOpen")}
        </a>
      </div>
    </div>
  );
}
