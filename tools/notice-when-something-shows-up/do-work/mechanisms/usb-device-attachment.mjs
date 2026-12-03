#!/usr/bin/env node
/**
 * tools/notice-when-something-shows-up/do-work/mechanisms/usb-device-attachment.mjs
 *
 * Purpose
 *   One waiting mechanism: wait for a device to be plugged into this computer over USB (a phone, a camera that is not
 *   opened as a drive), or unplugged, and report each, as the eight change fields every source tells, so a waiter row
 *   that tells something-changed is routed by workflow:route-each-row-change like a message or an attached drive.
 *
 * Non-negotiable invariants
 *   - It only looks: it asks the host's own device report (system_profiler SPUSBHostDataType -json) and opens no device.
 *     A drive the host opens is the volume leaf's (filesystem-volume-attachment.mjs); this leaf tells devices.
 *   - Which devices are told is DATA (settings.match: a list of {field, matches} rules over the report's own fields, any one
 *     of which keeps a device), never a name in code. With no match every removable device is told.
 *   - A device is known by its vendor and serial number, never by its visible name: two phones can share a name.
 *   - When it starts it reports every matching device it can see, so a restart repeats and never skips. The workflows a
 *     fact starts skip what they already kept.
 *   - A report the host refuses (a sandbox that forbids the program) is thrown, never read as "nothing is plugged in".
 *
 * Settings (a waiter row's mechanism_settings)
 *   look_again_seconds  how often the report is read (default 10; the report takes about 2.6 s on an M-series Mac, Dec 2 2026)
 *   match               [{field, matches}] regular expressions over the report's fields (_name, USBDeviceKeyVendorName, ...)
 *   place               the fact's place (default attached-devices)
 *   kinds               the fact's kinds (default ["device-attached"])
 */

import { execFile } from "node:child_process";

export const MECHANISM_REF = "package::notice-when-something-shows-up::mechanism::usb-device-attachment";
const REPORT = ["/usr/sbin/system_profiler", ["SPUSBHostDataType", "-json"]];

export function describeMechanism() {
  return {
    mechanism_ref: MECHANISM_REF,
    detail_fields: ["place", "change", "at", "key", "by", "after", "kinds"],
    conditions: ["became-reachable", "became-unreachable"],
  };
}

export function readSettings(settings = {}) {
  const seconds = Number(settings.look_again_seconds);
  const match = Array.isArray(settings.match)
    ? settings.match.filter((rule) => rule && typeof rule.field === "string" && typeof rule.matches === "string")
    : [];
  const kinds = Array.isArray(settings.kinds) && settings.kinds.length && settings.kinds.every((kind) => typeof kind === "string" && kind.trim())
    ? settings.kinds
    : ["device-attached"];
  return {
    look_again_seconds: Number.isFinite(seconds) && seconds > 0 ? seconds : 10,
    match: match.map((rule) => ({ field: rule.field, matches: new RegExp(rule.matches) })),
    place: typeof settings.place === "string" && settings.place.trim() ? settings.place.trim() : "attached-devices",
    kinds,
  };
}

/** Every device in the host's report, flattened from its tree of buses and hubs. Pure, so it is tested on a report. */
export function devicesOfReport(report) {
  const found = [];
  const walk = (items) => {
    for (const item of Array.isArray(items) ? items : []) {
      if (item && typeof item === "object") {
        if (item.USBDeviceKeyVendorID || item.USBDeviceKeySerialNumber) found.push(item);
        walk(item._items);
      }
    }
  };
  for (const value of Object.values(report ?? {})) walk(value);
  return found;
}

/** The devices this waiter tells: removable ones that meet any match rule (all removable ones with no rule). */
export function devicesToTell(devices, { match }) {
  return devices.filter((device) => device.USBKeyHardwareType === "Removable"
    && (!match.length || match.some((rule) => rule.matches.test(String(device[rule.field] ?? "")))));
}

/** A device's identity: vendor and serial number, else vendor, product and where it is plugged in. */
export function identityOf(device) {
  const serial = device.USBDeviceKeySerialNumber && device.USBDeviceKeySerialNumber !== "Not Provided" ? device.USBDeviceKeySerialNumber : null;
  return serial
    ? `${device.USBDeviceKeyVendorID ?? "vendor?"}:${serial}`
    : `${device.USBDeviceKeyVendorID ?? "vendor?"}:${device.USBDeviceKeyProductID ?? "product?"}@${device.USBKeyLocationID ?? "?"}`;
}

function observed(device) {
  return {
    device_identity: identityOf(device),
    visible_name: device._name ?? null,
    vendor: device.USBDeviceKeyVendorName ?? null,
    product_id: device.USBDeviceKeyProductID ?? null,
    serial_number: device.USBDeviceKeySerialNumber ?? null,
  };
}

/** The change fields and event key of one transition: pure. */
export function changeOf(condition, seen, { place, kinds }, nowMs) {
  const change = condition === "became-reachable" ? "added" : "removed";
  const key = `${place}:${seen.device_identity}:${change}@${nowMs}`;
  return {
    event_key: key,
    detail: { place, change, at: new Date(nowMs).toISOString(), key, by: null, after: JSON.stringify(seen), kinds: JSON.stringify(kinds) },
  };
}

function defaultReadReport() {
  return new Promise((resolve, reject) => {
    execFile(REPORT[0], REPORT[1], { maxBuffer: 16 * 2 ** 20, timeout: 60_000 }, (error, stdout) => {
      if (error) return reject(new Error(`cannot read the USB report: ${error.code ?? error.message}`));
      try { resolve(JSON.parse(stdout)); } catch (parseError) { reject(new Error(`the USB report is not JSON: ${parseError.message}`)); }
    });
  });
}

/**
 * Wait for devices to be plugged in or unplugged, and report each.
 *
 * @param {object} settings the descriptor row's mechanism_settings
 * @param {object} handlers {onTransition, signal, readReport?, now?, wait?} (the last three injected in tests)
 */
export async function watchForTransitions(settings, handlers) {
  const resolved = readSettings(settings);
  const readReport = handlers.readReport ?? defaultReadReport;
  const now = handlers.now ?? (() => Date.now());
  const signal = handlers.signal;
  const wait = handlers.wait ?? ((ms) => new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
  }));
  // Starts empty on purpose: the first read tells every matching device, so a restart repeats and never skips.
  let present = new Map();
  let first = true;
  while (!signal?.aborted) {
    let report;
    try {
      report = await readReport();
    } catch (error) {
      // The first read failing means this waiter cannot see at all: say so (the emitter records it as a fact). A later
      // failure is one missed look; the next look reads again.
      if (first) throw error;
      console.error("notice-when-something-shows-up: USB report failed (continuing):", error?.message ?? error);
      await wait(resolved.look_again_seconds * 1000);
      continue;
    }
    first = false;
    const seenNow = new Map(devicesToTell(devicesOfReport(report), resolved).map((device) => [identityOf(device), observed(device)]));
    for (const [id, seen] of seenNow) {
      if (present.has(id)) continue;
      await handlers.onTransition({ condition: "became-reachable", observed_identity: seen, ...changeOf("became-reachable", seen, resolved, now()) });
    }
    for (const [id, seen] of present) {
      if (seenNow.has(id)) continue;
      await handlers.onTransition({ condition: "became-unreachable", observed_identity: seen, ...changeOf("became-unreachable", seen, resolved, now()) });
    }
    present = seenNow;
    await wait(resolved.look_again_seconds * 1000);
  }
}
