// Mirrors `parse_duration` in axle's src/config/duration.rs.

const NS = 1n;
const US = 1_000n;
const MS = 1_000_000n;
const SEC = 1_000_000_000n;

const UNITS = new Map<string, bigint>();
function unit(factor: bigint, ...names: string[]) {
  for (const name of names) UNITS.set(name, factor);
}
unit(NS, "ns", "nsec", "nanos", "nanosecond", "nanoseconds");
unit(US, "us", "usec", "µs", "μs", "microsecond", "microseconds");
unit(MS, "ms", "msec", "millis", "millisecond", "milliseconds");
unit(SEC, "s", "sec", "secs", "second", "seconds");
unit(60n * SEC, "m", "min", "mins", "minute", "minutes");
unit(3_600n * SEC, "h", "hr", "hrs", "hour", "hours");
unit(86_400n * SEC, "d", "day", "days");
unit(604_800n * SEC, "w", "wk", "wks", "week", "weeks");
unit(2_630_016n * SEC, "M", "month", "months");
unit(31_557_600n * SEC, "y", "yr", "yrs", "year", "years");

/** Length in nanoseconds, or `null` when axle would reject the text. */
export function parseDuration(input: string): bigint | null {
  let rest = input.trim();
  if (!rest) return null;
  let total = 0n;
  while (rest) {
    const digits = /^[0-9]+/.exec(rest)?.[0];
    if (!digits) return null;
    rest = rest.slice(digits.length).trimStart();
    const name = /^[^0-9\s]+/.exec(rest)?.[0];
    if (!name) return null;
    const factor = UNITS.get(name);
    if (factor === undefined) return null;
    rest = rest.slice(name.length).trimStart();
    total += BigInt(digits) * factor;
  }
  return total;
}

export function sameDuration(a: string, b: string): boolean {
  const left = parseDuration(a);
  return left !== null && left === parseDuration(b);
}

/** Axle rejects any duration longer than this (365 days). */
export const MAX_DURATION = 365n * 86_400n * SEC;
