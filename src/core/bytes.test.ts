import { expect, test } from "bun:test";
import { formatBytes, isByteField, parseByteInput } from "./bytes";

test("recognizes byte-sized fields by name", () => {
  expect(isByteField("max_body_bytes")).toBe(true);
  expect(isByteField("max_body_size")).toBe(true);
  expect(isByteField("http3_receive_window")).toBe(true);
  expect(isByteField("http3_max_field_section_size")).toBe(true);
  expect(isByteField("pool_size")).toBe(false);
  expect(isByteField("max_connections")).toBe(false);
});

test("formats byte counts with binary units", () => {
  expect(formatBytes(4194304)).toBe("4 MiB");
  expect(formatBytes(1536)).toBe("1.5 KiB");
  expect(formatBytes(268435456)).toBe("256 MiB");
  expect(formatBytes(512)).toBe("512 B");
  expect(formatBytes(0)).toBe("0 B");
});

test("turns unit shorthand into a byte count", () => {
  expect(parseByteInput("4MiB")).toBe(4194304);
  expect(parseByteInput("64 mb")).toBe(67108864);
  expect(parseByteInput("16k")).toBe(16384);
  expect(parseByteInput("2g")).toBe(2147483648);
  expect(parseByteInput("1024")).toBeNull();
  expect(parseByteInput("4 parsecs")).toBeNull();
  expect(parseByteInput("${SIZE}")).toBeNull();
});
