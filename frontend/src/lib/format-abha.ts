/** 14 digits as they are printed on the ABHA card: 91-1234-5678-9012. */
export function formatAbhaNumber(value: string): string {
  return value.replace(/^(\d{2})(\d{4})(\d{4})(\d{4})$/, "$1-$2-$3-$4");
}
