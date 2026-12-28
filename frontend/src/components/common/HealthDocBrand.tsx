import Image from "next/image";
import { useLocale } from "@/lib/i18n";

interface HealthDocBrandProps {
  className?: string;
  imageClassName?: string;
  nameClassName?: string;
  /** Applied to the wordmark and subtitle together, e.g. to hide both on a phone. */
  textClassName?: string;
  preload?: boolean;
  showName?: boolean;
  size?: number;
  subtitle?: string;
}

/** The single in-app rendering of the HealthDoc product mark. */
export function HealthDocBrand({
  className = "",
  imageClassName = "",
  nameClassName = "",
  textClassName = "",
  preload = false,
  showName = true,
  size = 44,
  subtitle,
}: HealthDocBrandProps) {
  const { t } = useLocale();
  return (
    <span className={`inline-flex min-w-0 items-center gap-3 ${className}`}>
      <Image
        src="/healthdoc-logo.png"
        alt={showName ? "" : "HealthDoc"}
        aria-hidden={showName || undefined}
        width={size}
        height={size}
        preload={preload}
        // Served as the static file, not through /_next/image. In production
        // the optimizer's w=128 variant of this mark hung for 25 s to 2 min
        // and returned 504, holding up every page's load event (QA, 15 Dec
        // 2026). The file is small and cached; resizing it buys nothing.
        unoptimized
        className={`shrink-0 rounded-[22%] object-contain ${imageClassName}`}
      />
      {showName ? (
        <span className={`min-w-0 leading-tight ${textClassName}`}>
          <span className={`block font-semibold tracking-tight ${nameClassName}`}>{t("common.ui.healthdoc")}</span>
          {subtitle ? (
            <span className="block text-[0.65em] font-medium uppercase tracking-[0.18em] opacity-65">
              {subtitle}
            </span>
          ) : null}
        </span>
      ) : null}
    </span>
  );
}
