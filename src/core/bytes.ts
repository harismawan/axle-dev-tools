const UNITS = ["B", "KiB", "MiB", "GiB", "TiB"] as const;

/** Integer fields that hold a byte count, recognized by axle's naming convention. */
export function isByteField(name: string): boolean {
  return /(_bytes|_body_size|_receive_window|_field_section_size)$/.test(name);
}

export function formatBytes(bytes: number): string {
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${Number(value.toFixed(2))} ${UNITS[unit]}`;
}

const MULTIPLIER: Record<string, number> = { k: 1024, m: 1024 ** 2, g: 1024 ** 3, t: 1024 ** 4 };

/** `"4MiB"` → 4194304. Returns `null` for anything that is not number-plus-unit shorthand. */
export function parseByteInput(text: string): number | null {
  const match = /^(\d+)\s*([kmgt])(?:i?b)?$/i.exec(text.trim());
  if (!match) return null;
  const bytes = Number(match[1]) * MULTIPLIER[match[2]!.toLowerCase()]!;
  return Number.isSafeInteger(bytes) ? bytes : null;
}
