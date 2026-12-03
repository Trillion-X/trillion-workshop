// tests/usb-device-attachment.test.mjs
//
// The USB device leaf over made-up host reports (nothing here reads a real device): a phone plugged in is told once as
// added with the eight change fields, a hub and a built-in bus are never told, a match rule keeps only what it names, two
// phones with one visible name are two devices, an unplugged phone is told as removed, a later report the host refuses is
// one missed look, and a first report the host refuses is thrown so the emitter records the waiter as unable to see.
import assert from "node:assert/strict";
import test from "node:test";
import { assertNoShadowedArrivalField, CONDITIONS } from "../do-work/emit-arrival-fact.mjs";
import * as usb from "../do-work/mechanisms/usb-device-attachment.mjs";

const phone = (serial, name = "iPhone") => ({
  _name: name, USBDeviceKeyVendorID: "0x05ac", USBDeviceKeyVendorName: "Apple Inc.", USBDeviceKeyProductID: "0x12a8",
  USBDeviceKeySerialNumber: serial, USBKeyHardwareType: "Removable", USBKeyLocationID: "0x00100000",
});
const hub = { _name: "USB3.1 Hub", USBDeviceKeyVendorID: "0x11b0", USBDeviceKeySerialNumber: "Not Provided", USBKeyHardwareType: "Removable", USBKeyLocationID: "0x01200000",
  _items: [{ _name: "SD PG09", USBDeviceKeyVendorID: "0x11b0", USBDeviceKeySerialNumber: "000000000098", USBKeyHardwareType: "Non-removable" }] };
const report = (...devices) => ({ SPUSBHostDataType: [{ _name: "USB 3.1 Bus", Driver: "AppleT8142USBXHCI", USBKeyHardwareType: "Built-in", _items: devices }] });

async function watch(reports, settings) {
  const told = [];
  const controller = new AbortController();
  let at = 0;
  let clock = 1_796_272_000_000;
  await usb.watchForTransitions(settings, {
    signal: controller.signal,
    now: () => clock,
    readReport: async () => {
      const next = reports[at++];
      if (at >= reports.length) queueMicrotask(() => controller.abort());
      if (next instanceof Error) throw next;
      return next;
    },
    wait: async () => { clock += 10_000; },
    onTransition: async (transition) => told.push(transition),
  });
  return told;
}

test("a phone plugged in is told once as added with the eight change fields; hubs, built-in buses and fixed readers never", async () => {
  const told = await watch([report(hub, phone("00008120001424C22103C01E")), report(hub, phone("00008120001424C22103C01E"))],
    { match: [{ field: "_name", matches: "^(iPhone|iPad)$" }] });
  assert.equal(told.length, 1);
  const [added] = told;
  assert.equal(added.condition, CONDITIONS.reachable);
  assert.deepEqual(Object.keys(added.detail).sort(), ["after", "at", "by", "change", "key", "kinds", "place"]);
  assert.equal(added.detail.change, "added");
  assert.equal(added.detail.place, "attached-devices");
  assert.deepEqual(JSON.parse(added.detail.kinds), ["device-attached"]);
  assert.deepEqual(JSON.parse(added.detail.after), { device_identity: "0x05ac:00008120001424C22103C01E", visible_name: "iPhone", vendor: "Apple Inc.", product_id: "0x12a8", serial_number: "00008120001424C22103C01E" });
  assert.equal(added.event_key, "attached-devices:0x05ac:00008120001424C22103C01E:added@1796272000000");
  assert.doesNotThrow(() => assertNoShadowedArrivalField(usb.describeMechanism(), "waiter:attached-devices"));
});

test("with no match rule every removable device is told, the hub included; a fixed reader inside it never", async () => {
  const told = await watch([report(hub, phone("A"))], {});
  assert.deepEqual(told.map((t) => JSON.parse(t.detail.after).visible_name).sort(), ["USB3.1 Hub", "iPhone"]);
});

test("two phones with one visible name are two devices, and an unplugged one is told as removed under its own key", async () => {
  const told = await watch([report(phone("A"), phone("B")), report(phone("B"))], { match: [{ field: "_name", matches: "iPhone" }] });
  assert.deepEqual(told.map((t) => [t.detail.change, JSON.parse(t.detail.after).device_identity]), [
    ["added", "0x05ac:A"], ["added", "0x05ac:B"], ["removed", "0x05ac:A"],
  ]);
  assert.equal(told[2].detail.key, "attached-devices:0x05ac:A:removed@1796272010000");
});

test("a later report the host refuses is one missed look; the phone is not told as removed and then added again", async () => {
  const told = await watch([report(phone("A")), new Error("cannot read the USB report: EPERM"), report(phone("A"))], { match: [{ field: "_name", matches: "iPhone" }] });
  assert.deepEqual(told.map((t) => t.detail.change), ["added"]);
});

test("a first report the host refuses is thrown, never read as nothing plugged in", async () => {
  await assert.rejects(watch([new Error("cannot read the USB report: EPERM")], {}), /EPERM/);
});

test("settings: place and kinds are the row's, a bad rule is dropped, the look is at least a second", () => {
  const s = usb.readSettings({ place: " phones ", kinds: ["phone-attached"], match: [{ field: "_name" }, { field: "_name", matches: "iPhone" }], look_again_seconds: -1 });
  assert.equal(s.place, "phones");
  assert.deepEqual(s.kinds, ["phone-attached"]);
  assert.equal(s.match.length, 1);
  assert.equal(s.look_again_seconds, 10);
});
