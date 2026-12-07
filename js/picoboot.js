// Writing a UF2 firmware straight into the flash of an RP2040 in update mode
// (BOOTSEL), over WebUSB and the PICOBOOT interface of its boot ROM, as picotool
// does. No RPI-RP2 drive and no file window are needed.
//
// PICOBOOT: a 32-byte command goes out on the bulk OUT endpoint, then the data
// (out or in, bit 7 of the command id says which), then a zero-length packet the
// other way as the acknowledgement.

export const BOOTSEL_FILTER = { vendorId: 0x2e8a, productId: 0x0003 };

const MAGIC = 0x431fd10b;
const CMD = { exclusive: 0x01, reboot: 0x02, erase: 0x03, read: 0x84, write: 0x05, exitXip: 0x06 };
const EXCLUSIVE_AND_EJECT = 2;
const FLASH_START = 0x10000000;
const FLASH_END = 0x11000000;
const SECTOR = 4096;
const SRAM_END = 0x20042000;
const RP2040_FAMILY = 0xe48bff56;

// UF2 -> Map(sector address -> Uint8Array(4096)), the gaps filled with 0xFF,
// which is what an erased flash reads anyway.
export function uf2Sectors(buf) {
  const bytes = new Uint8Array(buf);
  if (bytes.length === 0 || bytes.length % 512) throw new Error("The firmware file is not a whole number of UF2 blocks.");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const sectors = new Map();
  let blocks = 0;
  for (let off = 0; off < bytes.length; off += 512) {
    if (view.getUint32(off, true) !== 0x0a324655 || view.getUint32(off + 4, true) !== 0x9e5d5157 ||
        view.getUint32(off + 508, true) !== 0x0ab16f30) throw new Error(`UF2 block ${off / 512} is damaged.`);
    const flags = view.getUint32(off + 8, true);
    if (flags & 0x1) continue;                                   // not for the main flash
    if (flags & 0x2000 && view.getUint32(off + 28, true) !== RP2040_FAMILY) throw new Error("The firmware file is not for an RP2040.");
    const addr = view.getUint32(off + 12, true);
    const size = view.getUint32(off + 16, true);
    if (size > 476 || addr < FLASH_START || addr + size > FLASH_END) throw new Error(`UF2 block ${off / 512} points outside the flash.`);
    for (let a = addr; a < addr + size;) {
      const base = a - (a % SECTOR);
      if (!sectors.has(base)) sectors.set(base, new Uint8Array(SECTOR).fill(0xff));
      const n = Math.min(addr + size - a, base + SECTOR - a);
      sectors.get(base).set(bytes.subarray(off + 32 + (a - addr), off + 32 + (a - addr) + n), a - base);
      a += n;
    }
    blocks++;
  }
  if (!blocks) throw new Error("The firmware file has nothing for the flash.");
  return new Map([...sectors].sort((x, y) => x[0] - y[0]));
}

export class Picoboot {
  constructor(device) {
    this.dev = device;
    this.token = 1;
  }

  async open() {
    const d = this.dev;
    await d.open();
    if (!d.configuration) await d.selectConfiguration(1);
    const alt = d.configuration.interfaces.map((i) => i.alternates[0]).find((a) => a.interfaceClass === 0xff);
    if (!alt) throw new Error("This RP2040 offers no PICOBOOT interface.");
    this.iface = d.configuration.interfaces.find((i) => i.alternates[0] === alt).interfaceNumber;
    this.out = alt.endpoints.find((e) => e.direction === "out" && e.type === "bulk").endpointNumber;
    this.in = alt.endpoints.find((e) => e.direction === "in" && e.type === "bulk").endpointNumber;
    await d.claimInterface(this.iface);
    // reset the interface, in case an earlier session stopped half way
    await d.controlTransferOut({ requestType: "vendor", recipient: "interface", request: 0x41, value: 0, index: this.iface });
  }

  async close() {
    try { await this.dev.releaseInterface(this.iface); } catch {}
    try { await this.dev.close(); } catch {}
  }

  async cmd(id, args = [], data = null, inLength = 0) {
    const c = new DataView(new ArrayBuffer(32));
    const length = id & 0x80 ? inLength : data ? data.byteLength : 0;
    c.setUint32(0, MAGIC, true);
    c.setUint32(4, this.token++, true);
    c.setUint8(8, id);
    c.setUint8(9, id === CMD.exclusive ? 1 : args.length * 4);   // exclusive takes one byte
    c.setUint32(12, length, true);
    args.forEach((v, i) => c.setUint32(16 + 4 * i, v >>> 0, true));
    await this.send(c.buffer);
    let result = null;
    if (id & 0x80) {
      const r = await this.dev.transferIn(this.in, length);
      if (r.status !== "ok" || r.data.byteLength !== length) throw new Error(`The RP2040 sent ${r.data?.byteLength ?? 0} of ${length} bytes.`);
      result = new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength);
      await this.send(new ArrayBuffer(0));                     // acknowledge
    } else {
      if (data) await this.send(data);
      const ack = await this.dev.transferIn(this.in, 1);
      if (ack.status !== "ok") throw new Error(`The RP2040 refused command ${id} (${ack.status}).`);
    }
    return result;
  }

  async send(buf) {
    const r = await this.dev.transferOut(this.out, buf);
    if (r.status !== "ok") throw new Error(`USB write failed (${r.status}).`);
  }

  // Erases, writes and reads back every sector, then restarts the chip into the
  // new firmware. progress(done, total) is called after each sector.
  async flash(sectors, progress = () => {}) {
    await this.cmd(CMD.exclusive, [EXCLUSIVE_AND_EJECT]);
    await this.cmd(CMD.exitXip);
    const total = sectors.size;
    let done = 0;
    for (const [addr, data] of sectors) {
      await this.cmd(CMD.erase, [addr, SECTOR]);
      await this.cmd(CMD.write, [addr, SECTOR], data);
      const back = await this.cmd(CMD.read, [addr, SECTOR], null, SECTOR);
      for (let i = 0; i < SECTOR; i++) {
        if (back[i] !== data[i]) throw new Error(`The flash at 0x${(addr + i).toString(16)} did not keep the firmware.`);
      }
      progress(++done, total);
    }
    // a normal start after 100 ms; the chip leaves USB, so no acknowledgement may come
    await this.cmd(CMD.reboot, [0, SRAM_END, 100]).catch(() => {});
  }
}
