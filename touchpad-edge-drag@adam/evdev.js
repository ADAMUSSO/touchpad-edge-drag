// Číta surové udalosti touchpadu z /dev/input/eventN a sleduje polohu
// prstov (multitouch protokol B). Zariadenie len číta – žiadny EVIOCGRAB,
// takže libinput v mutteri dostáva všetky udalosti presne ako doteraz.
//
// Čítanie je čisto udalostné: GioUnix.InputStream nad znakovým zariadením
// sa dá pollovať, takže hlavná slučka nás zobudí, len keď touchpad niečo
// pošle (teda len keď je na ňom prst). Žiadne časovače, žiadne vlákna.

import Gio from 'gi://Gio';
import GioUnix from 'gi://GioUnix';
import GLib from 'gi://GLib';

Gio._promisify(Gio.Subprocess.prototype, 'communicate_utf8_async');

// struct input_event na 64-bit: timeval (16 B) + type u16 + code u16 + value s32
const EVENT_SIZE = 24;
const READ_SIZE = EVENT_SIZE * 128;

const EV_SYN = 0x00;
const EV_ABS = 0x03;
const SYN_REPORT = 0;
const SYN_DROPPED = 3;
const ABS_MT_SLOT = 0x2f;
const ABS_MT_POSITION_X = 0x35;
const ABS_MT_POSITION_Y = 0x36;
const ABS_MT_TRACKING_ID = 0x39;

// rozsahy osí podľa uzla zariadenia – python helper stačí spustiť raz za session
const absCache = new Map();

async function readAbsInfo(path, helper, cancellable) {
    if (absCache.has(path))
        return absCache.get(path);

    const proc = Gio.Subprocess.new(['/usr/bin/python3', '-I', helper, path],
        Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
    const [stdout, stderr] = await proc.communicate_utf8_async(null, cancellable);
    if (!proc.get_successful())
        throw new Error(`absinfo: ${stderr.trim() || proc.get_exit_status()}`);

    const info = JSON.parse(stdout);
    absCache.set(path, info);
    return info;
}

// Jeden slot = jeden prst. `down` – prst je na touchpade, `begun`/`ended`
// platia len počas jedného rámca (SYN_REPORT), v ktorom prst položil/zdvihol.
function newSlot() {
    return {down: false, x: null, y: null, begun: false, ended: false};
}

export class TouchpadReader {
    constructor(path, {onFrame, onReset, onError}) {
        this.path = path;
        this.abs = null;
        this.slots = [];
        this._onFrame = onFrame;
        this._onReset = onReset;
        this._onError = onError;
        this._slot = 0;
        this._dropped = false;
        this._file = null;
        this._stream = null;
        this._pending = false;
        this._stopped = false;
        this._cancellable = new Gio.Cancellable();
    }

    // Vyhodí Gio.IOErrorEnum.PERMISSION_DENIED, keď chýba udev pravidlo.
    async start(helper) {
        // znakové zariadenie sa otvorí okamžite, synchrónne open nič nebrzdí
        this._file = Gio.File.new_for_path(this.path).read(null);

        const abs = await readAbsInfo(this.path, helper, this._cancellable);
        if (this._stopped)
            return;

        this.abs = abs;
        this.slots = Array.from({length: abs.slot.max + 1}, newSlot);
        // jadro posiela ABS_MT_SLOT len pri zmene – aktuálny slot treba vedieť vopred
        this._slot = abs.slot.value;
        this._stream = new GioUnix.InputStream({fd: this._file.get_fd(), close_fd: false});
        this._read();
    }

    stop() {
        if (this._stopped)
            return;
        this._stopped = true;
        this._cancellable.cancel();
        // s rozbehnutým čítaním fd zavrieme až v jeho callbacku (inak by poll
        // zdroj chvíľu strážil už zavreté číslo fd)
        if (!this._pending)
            this._close();
    }

    _close() {
        this._stream = null;
        this._file?.close(null);
        this._file = null;
    }

    _read() {
        this._pending = true;
        this._stream.read_bytes_async(READ_SIZE, GLib.PRIORITY_DEFAULT,
            this._cancellable, (stream, res) => {
                this._pending = false;
                if (this._stopped) {
                    this._close();
                    return;
                }

                let bytes;
                try {
                    bytes = stream.read_bytes_finish(res);
                } catch (e) {
                    this._onError(e);
                    return;
                }
                if (bytes.get_size() === 0) {
                    this._onError(new Error('end of stream'));
                    return;
                }

                this._parse(bytes.toArray());
                if (!this._stopped)
                    this._read();
            });
    }

    _parse(buf) {
        const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
        for (let off = 0; off + EVENT_SIZE <= buf.byteLength; off += EVENT_SIZE) {
            const type = view.getUint16(off + 16, true);
            const code = view.getUint16(off + 18, true);
            const value = view.getInt32(off + 20, true);

            if (type === EV_SYN) {
                if (code === SYN_REPORT)
                    this._frame();
                else if (code === SYN_DROPPED)
                    this._dropped = true;
            } else if (type === EV_ABS && !this._dropped) {
                this._absEvent(code, value);
            }
            if (this._stopped)
                return;
        }
    }

    _absEvent(code, value) {
        if (code === ABS_MT_SLOT) {
            this._slot = value;
            return;
        }

        const slot = this.slots[this._slot];
        if (!slot)
            return;

        switch (code) {
        case ABS_MT_TRACKING_ID:
            if (value >= 0) {
                slot.down = true;
                slot.begun = true;
            } else {
                slot.ended = true;
            }
            break;
        case ABS_MT_POSITION_X:
            slot.x = value;
            // polohu posiela jadro len pre prsty na touchpade – aj keď sme
            // ich začiatok nevideli (otvorenie uprostred dotyku, SYN_DROPPED)
            slot.down = true;
            break;
        case ABS_MT_POSITION_Y:
            slot.y = value;
            slot.down = true;
            break;
        }
    }

    _frame() {
        if (this._dropped) {
            // jadro zahodilo udalosti (buffer pretiekol) – stav prstov nepoznáme,
            // začneme odznova od ďalších udalostí
            this._dropped = false;
            this.slots = this.slots.map(newSlot);
            this._onReset();
            return;
        }

        this._onFrame(this.slots);

        for (const slot of this.slots) {
            if (slot.ended)
                slot.down = false;
            slot.begun = false;
            slot.ended = false;
        }
    }
}
