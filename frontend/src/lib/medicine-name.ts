/** "Pantoprazole 40mg" already says its strength; "Pantoprazole" with 40mg does not. */
export function medicineWithStrength(name: string, strength: string | null | undefined): string {
  const plain = (text: string) => text.toLowerCase().replaceAll(" ", "");
  return strength && !plain(name).includes(plain(strength)) ? `${name} ${strength}` : name;
}
