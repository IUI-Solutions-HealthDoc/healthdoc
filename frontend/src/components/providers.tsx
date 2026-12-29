"use client";

import { useMemo } from "react";
import { z } from "zod";
import { AppRouterCacheProvider } from "@mui/material-nextjs/v15-appRouter";
import { createTheme, ThemeProvider } from "@mui/material/styles";
import CssBaseline from "@mui/material/CssBaseline";
import GlobalStyles from "@mui/material/GlobalStyles";
import { muiTheme } from "@/styles/theme";
import { Toaster } from "@/components/ui/Toaster";
import { AuthProvider } from "@/providers/auth-provider";
import { CriticalAlertListener } from "@/features/lab/CriticalAlertListener";
import { formMessage } from "@/lib/form-messages";
import { translate, useLocale } from "@/lib/i18n";
import { NumberWheelGuard } from "@/components/common/NumberWheelGuard";

// Avoid Zod v4's `new Function()` JIT compilation so strict CSP without
// 'unsafe-eval' never triggers console errors or blocks schema validation.
z.config({
  jitless: true,
  customError: (issue) => {
    const [key, vars] = formMessage(issue as Parameters<typeof formMessage>[0]);
    return translate(key, undefined, vars);
  },
});

const LAYER_ORDER = "@layer theme, base, mui, components, utilities;";

export function Providers({ children }: { children: React.ReactNode }) {
  const { t } = useLocale();
  // A spinner without a name is read out as an unnamed progress bar.
  const loading = t("common.loading");
  const theme = useMemo(
    () => createTheme(muiTheme, {
      components: { MuiCircularProgress: { defaultProps: { "aria-label": loading } } },
    }),
    [loading],
  );
  return (
    <AppRouterCacheProvider options={{ enableCssLayer: true }}>
      {/* Must be first so Tailwind preflight cannot override MUI (padding/gap). */}
      <GlobalStyles styles={LAYER_ORDER} />
      <ThemeProvider theme={theme}>
        <CssBaseline />
        <AuthProvider>
          <CriticalAlertListener />
          <NumberWheelGuard />
          {children}
          <Toaster />
        </AuthProvider>
      </ThemeProvider>
    </AppRouterCacheProvider>
  );
}
