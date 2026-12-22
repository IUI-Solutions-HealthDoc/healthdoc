"use client";

/**
 * The QR code for the pharmacy counter. It encodes this deployment's public
 * stock page for the signed-in user's own facility: the facility comes from
 * /users/me, never from the URL, so staff cannot print another hospital's code.
 */
import QRCode from "react-qr-code";

import { PageHeader } from "@/components/common/PageHeader";
import { PageShell } from "@/components/common/PageShell";
import { useCurrentUser } from "@/features/session/useCurrentUser";
import { useLocale } from "@/lib/i18n";

export function StockQrCard() {
  const { t } = useLocale();
  const { user, loading, error } = useCurrentUser();

  if (loading) return <PageShell><p className="text-sm text-muted-foreground">{t("common.loading")}</p></PageShell>;
  if (!user) {
    return (
      <PageShell>
        <p className="text-sm text-danger" role="alert">
          {error}
        </p>
      </PageShell>
    );
  }
  const url = `${window.location.origin}/pharmacy-stock/${user.facility.id}`;
  // While publishing is off the page behind the code shows nothing, so a code
  // printed now would hang at the counter and work for nobody (QA Dec 2026).
  // Only an explicit `true` counts: unknown is treated as off.
  const published = user.facility.publish_pharmacy_stock === true;
  if (!published) {
    return (
      <PageShell>
        <PageHeader title={t("stock.qrTitle")} subtitle={t("stock.qrIntro")} />
        <p className="rounded border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900" role="status">
          {t("stock.qrOff")} The QR code and Print button appear once it is turned on.
        </p>
      </PageShell>
    );
  }
  return (
    <PageShell>
      <div className="print:hidden">
        <PageHeader title={t("stock.qrTitle")} subtitle={t("stock.qrIntro")} />
      </div>
      <figure className="inline-flex flex-col items-center gap-3 rounded-lg border border-border bg-white p-6 text-black">
        <p className="text-lg font-semibold">{user.facility.name}</p>
        <p className="text-sm">{t("stock.title")}</p>
        <QRCode value={url} size={240} aria-label={url} />
        <figcaption className="max-w-64 break-all text-center text-xs">{url}</figcaption>
      </figure>
      <div className="flex gap-2 print:hidden">
        <button type="button" onClick={() => window.print()} className="inline-flex h-9 items-center rounded-md border border-primary bg-primary px-3.5 text-sm font-medium text-primary-foreground hover:opacity-95">
          {t("stock.qrPrint")}
        </button>
        <a href={url} target="_blank" rel="noreferrer" className="inline-flex h-9 items-center rounded-md border border-border bg-card px-3.5 text-sm font-medium hover:bg-muted">
          {t("stock.qrOpen")}
        </a>
      </div>
    </PageShell>
  );
}
