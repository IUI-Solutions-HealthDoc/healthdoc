"use client";

import { useState } from "react";
import Box from "@mui/material/Box";
import MenuItem from "@mui/material/MenuItem";
import TextField from "@mui/material/TextField";
import type { SxProps, Theme } from "@mui/material/styles";

const COUNTRY_CODES = [
  { code: "+91", label: "IN +91", maxDigits: 10 },
  { code: "+1", label: "US +1", maxDigits: 10 },
  { code: "+44", label: "UK +44", maxDigits: 11 },
  { code: "+971", label: "AE +971", maxDigits: 9 },
  { code: "+61", label: "AU +61", maxDigits: 10 },
  { code: "+65", label: "SG +65", maxDigits: 8 },
  { code: "+977", label: "NP +977", maxDigits: 10 },
  { code: "+880", label: "BD +880", maxDigits: 10 },
  { code: "+94", label: "LK +94", maxDigits: 9 },
] as const;

function parseE164(value: string): { dialCode: string; national: string } | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  // Match longest dial code first so +971 / +977 match before shorter prefixes.
  const ordered = [...COUNTRY_CODES].sort((a, b) => b.code.length - a.code.length);
  for (const entry of ordered) {
    if (trimmed.startsWith(entry.code)) {
      return {
        dialCode: entry.code,
        national: trimmed.slice(entry.code.length).replace(/\D/g, ""),
      };
    }
  }
  if (trimmed.startsWith("+")) {
    return { dialCode: "+91", national: trimmed.replace(/\D/g, "") };
  }
  return { dialCode: "+91", national: trimmed.replace(/\D/g, "") };
}

export interface PhoneInputProps {
  label: string;
  value: string;
  onChange: (nextE164: string) => void;
  onBlur?: () => void;
  disabled?: boolean;
  error?: boolean;
  helperText?: string;
  sx?: SxProps<Theme>;
}

export function PhoneInput({
  label,
  value,
  onChange,
  onBlur,
  disabled = false,
  error = false,
  helperText,
  sx,
}: PhoneInputProps) {
  const parsed = parseE164(value);
  const [selectedCode, setSelectedCode] = useState<string>(parsed?.dialCode ?? "+91");
  const activeCode = parsed ? parsed.dialCode : selectedCode;
  const nationalDigits = parsed ? parsed.national : "";
  const codeMeta = COUNTRY_CODES.find((c) => c.code === activeCode) ?? COUNTRY_CODES[0];

  function handleCodeChange(nextCode: string) {
    setSelectedCode(nextCode);
    if (nationalDigits) {
      onChange(`${nextCode}${nationalDigits}`);
    }
  }

  function handleNumberChange(raw: string) {
    const digits = raw.replace(/\D/g, "").slice(0, 14);
    if (!digits) {
      onChange("");
      return;
    }
    onChange(`${activeCode}${digits}`);
  }

  return (
    <Box sx={{ display: "flex", gap: 1, alignItems: "flex-start", ...(sx as object) }}>
      <TextField
        select
        size="small"
        aria-label={`${label} country code`}
        value={activeCode}
        onChange={(e) => handleCodeChange(e.target.value)}
        disabled={disabled}
        sx={{ width: 108, flexShrink: 0 }}
      >
        {COUNTRY_CODES.map((c) => (
          <MenuItem key={c.code} value={c.code}>
            {c.label}
          </MenuItem>
        ))}
      </TextField>
      <TextField
        label={label}
        size="small"
        type="tel"
        fullWidth
        value={nationalDigits}
        onChange={(e) => handleNumberChange(e.target.value)}
        onBlur={onBlur}
        disabled={disabled}
        error={error}
        helperText={helperText}
        placeholder={activeCode === "+91" ? "9876543210" : "Phone number"}
        slotProps={{
          htmlInput: {
            inputMode: "numeric",
            maxLength: Math.max(codeMeta.maxDigits, 14),
          },
        }}
      />
    </Box>
  );
}
