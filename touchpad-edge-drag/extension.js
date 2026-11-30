// Ťahanie pokračuje, keď prst dôjde na okraj touchpadu – ako „edge drag“
// na Windows Precision Touchpadoch (Synaptics tomu hovorí EdgeMotion, Elan
// Smart Motion). Keď je stlačené tlačidlo (ťuk-a-ťahaj alebo klik-a-ťahaj)
// a prst počas ťahania vojde do pásu pri okraji touchpadu, kurzor sa sám
// posúva tým smerom. Čím bližšie k okraju, tým rýchlejšie. Prst sa popri
// okraji môže hýbať ďalej – druhá os ide normálne cez libinput.
//
// Prečo takto: libinput (a teda GNOME) edge motion nemá a mutter nedáva
// rozšíreniam absolútnu polohu prsta na touchpade, len relatívny pohyb.
// Polohu preto čítame priamo z /dev/input/eventN (evdev.js, len čítanie,
// treba udev pravidlo z install.sh) a kurzor posúvame vlastným virtuálnym
// ukazovateľom – presne ako keby sa hýbal prst, takže to funguje pre
// presun okien, drag & drop aj označovanie textu v hocijakej aplikácii.
//
// Nezáleží na tom, kto tlačidlo drží: kontrolujeme len stav tlačidiel
// seatu (global.get_pointer), a to iba keď prst vojde do pásu a potom
// počas samotnej jazdy. Inak sa nič nepočíta – časovač beží len počas jazdy.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {TouchpadReader} from './evdev.js';

// Šírka pásu pri okraji (mm) a rýchlosť kurzora (logické px/s) na jeho
// vnútornej hranici a pri samom okraji sú v nastaveniach (prefs.js) a
// menia sa za behu, bez odhlásenia. Na Elan 04F3:31B9 (128 × 72 mm) prst
// pri okraji hlási 0–2 mm od kraja, preto predvolene 3 mm a 100–450 px/s.

// pás treba opustiť o kúsok viac, než je široký – na hranici to neblikne
const HYSTERESIS_MM = 1;
// za aký čas sa jazda rozbehne na plnú rýchlosť (ms) – kurzor neskočí
const RAMP_MS = 120;
// krok posúvania počas jazdy (ms), ~ obnovovacia frekvencia 120 Hz panelu
const TICK_MS = 8;

const BUTTONS = Clutter.ModifierType.BUTTON1_MASK |
    Clutter.ModifierType.BUTTON2_MASK |
    Clutter.ModifierType.BUTTON3_MASK;

const LEFT = 1;
const RIGHT = 2;
const TOP = 4;
const BOTTOM = 8;

// upozornenie na chýbajúci prístup stačí raz za session (enable sa volá
// aj po každom odomknutí obrazovky)
let permissionNotified = false;

// Rozmery touchpadu v jednotkách zariadenia; rozlíšenie je v jednotkách/mm.
function geometry(abs, edgeMm) {
    const axis = a => {
        // bez rozlíšenia odhadneme touchpad na ~100 mm
        const perMm = a.res > 0 ? a.res : (a.max - a.min) / 100;
        return {
            min: a.min,
            max: a.max,
            zone: edgeMm * perMm,
            exit: (edgeMm + HYSTERESIS_MM) * perMm,
        };
    };
    return {x: axis(abs.x), y: axis(abs.y)};
}

// V ktorých okrajových pásoch je bod. Pás, v ktorom prst už bol (`prev`),
// platí až po širšiu hranicu `exit`.
function zoneOf(geo, x, y, prev) {
    const near = (dist, axis, bit) =>
        dist < (prev & bit ? axis.exit : axis.zone) ? bit : 0;

    return near(x - geo.x.min, geo.x, LEFT) |
        near(geo.x.max - x, geo.x, RIGHT) |
        near(y - geo.y.min, geo.y, TOP) |
        near(geo.y.max - y, geo.y, BOTTOM);
}

// 0 na vnútornej hranici pásu … 1 na samom okraji
function speedAt(dist, axis, cfg) {
    const depth = 1 - Math.min(Math.max(dist / axis.zone, 0), 1);
    return cfg.minSpeed + (cfg.maxSpeed - cfg.minSpeed) * depth;
}

function buttonHeld() {
    const [, , mods] = global.get_pointer();
    return (mods & BUTTONS) !== 0;
}

export default class TouchpadEdgeDragExtension extends Extension {
    enable() {
        this._helper = GLib.build_filenamev([this.path, 'absinfo.py']);
        // uzol zariadenia (/dev/input/eventN) -> {reader, geo, zones, known}
        this._pads = new Map();
        this._active = null;
        this._tickId = 0;
        this._pointer = null;

        this._settings = this.getSettings();
        this._settings.connectObject('changed', () => this._loadSettings(), this);
        this._loadSettings();

        this._seat = global.stage.context.get_backend().get_default_seat();
        this._seat.connectObject(
            'device-added', () => this._scan(),
            'device-removed', () => this._scan(), this);
        this._scan();
    }

    disable() {
        this._stop();
        this._seat.disconnectObject(this);
        this._seat = null;
        for (const pad of this._pads.values())
            pad.reader.stop();
        this._pads = null;
        this._pointer?.run_dispose();
        this._pointer = null;
        this._settings.disconnectObject(this);
        this._settings = null;
    }

    // zmena v nastaveniach platí hneď – aj uprostred jazdy
    _loadSettings() {
        this._cfg = {
            edgeMm: this._settings.get_double('edge-width'),
            minSpeed: this._settings.get_int('min-speed'),
            maxSpeed: this._settings.get_int('max-speed'),
        };
        for (const pad of this._pads.values()) {
            if (pad.geo)
                pad.geo = geometry(pad.reader.abs, this._cfg.edgeMm);
        }
    }

    // otvorí nové touchpady, zavrie odpojené
    _scan() {
        const nodes = new Set();
        for (const dev of this._seat.list_devices()) {
            if (dev.get_device_type() !== Clutter.InputDeviceType.TOUCHPAD_DEVICE)
                continue;
            const node = dev.get_device_node();
            if (node)
                nodes.add(node);
        }

        for (const [node, pad] of this._pads) {
            if (nodes.has(node))
                continue;
            if (this._active?.pad === pad)
                this._stop();
            pad.reader.stop();
            this._pads.delete(node);
        }

        for (const node of nodes) {
            if (!this._pads.has(node))
                this._open(node);
        }
    }

    async _open(node) {
        const pad = {reader: null, geo: null, zones: [], known: []};
        pad.reader = new TouchpadReader(node, {
            onFrame: slots => this._onFrame(pad, slots),
            onReset: () => this._onReset(pad),
            onError: e => this._onError(pad, e),
        });
        // aj neúspešný pokus ostane v mape – ďalšie device-added (napr. náš
        // virtuálny ukazovateľ) by ho inak skúšalo znova a znova
        this._pads.set(node, pad);

        try {
            await pad.reader.start(this._helper);
        } catch (e) {
            pad.reader.stop();
            if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                return;
            if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.PERMISSION_DENIED))
                this._notifyPermission(node);
            else
                console.warn(`touchpad-edge-drag: ${node}: ${e.message}`);
            return;
        }
    }

    // rozmery až z prvého rámca – vtedy už reader určite pozná rozsahy osí
    _initPad(pad) {
        const n = pad.reader.slots.length;
        pad.geo = geometry(pad.reader.abs, this._cfg.edgeMm);
        pad.zones = new Array(n).fill(0);
        pad.known = new Array(n).fill(false);
    }

    _notifyPermission(node) {
        console.warn(`touchpad-edge-drag: no read access to ${node}, run install.sh`);
        if (permissionNotified)
            return;
        permissionNotified = true;
        Main.notify('Touchpad Edge Drag',
            `No read access to the touchpad (${node}). Run install.sh from the project folder, then log out and back in.`);
    }

    _onError(pad, e) {
        console.warn(`touchpad-edge-drag: ${pad.reader.path}: ${e.message}`);
        if (this._active?.pad === pad)
            this._stop();
        pad.reader.stop();
    }

    _onReset(pad) {
        if (!pad.geo)
            return;
        pad.zones.fill(0);
        pad.known.fill(false);
        if (this._active?.pad === pad)
            this._stop();
    }

    _onFrame(pad, slots) {
        if (!pad.geo)
            this._initPad(pad);

        for (let i = 0; i < slots.length; i++) {
            const s = slots[i];
            const isActive = this._active?.pad === pad && this._active.slot === i;

            if (!s.down || s.ended || s.x === null || s.y === null) {
                pad.zones[i] = 0;
                pad.known[i] = false;
                if (isActive)
                    this._stop();
                continue;
            }

            const prev = pad.zones[i];
            const zone = zoneOf(pad.geo, s.x, s.y, prev);
            pad.zones[i] = zone;

            // do pásu treba vojsť – prst, ktorý rovno v ňom položíš (napr.
            // palec dole na klikacej ploche), jazdu nespustí
            const fresh = s.begun || !pad.known[i];
            pad.known[i] = true;
            const entered = fresh ? 0 : zone & ~prev;

            if (isActive) {
                this._active.edges = (this._active.edges & zone) | entered;
                if (this._active.edges)
                    this._setVelocity(pad, s);
                else
                    this._stop();
            } else if (entered && buttonHeld()) {
                this._start(pad, i, entered, s);
            }
        }
    }

    _start(pad, slot, edges, s) {
        this._stop();

        this._pointer ??= this._seat.create_virtual_device(
            Clutter.InputDeviceType.POINTER_DEVICE);

        const now = GLib.get_monotonic_time();
        this._active = {pad, slot, edges, vx: 0, vy: 0, since: now, last: now};
        this._setVelocity(pad, s);
        this._tickId = GLib.timeout_add(GLib.PRIORITY_HIGH, TICK_MS,
            () => this._tick());
    }

    _stop() {
        if (this._tickId) {
            GLib.source_remove(this._tickId);
            this._tickId = 0;
        }
        this._active = null;
    }

    _setVelocity(pad, s) {
        const {x, y} = pad.geo;
        const {edges} = this._active;
        const cfg = this._cfg;
        let vx = 0, vy = 0;
        if (edges & LEFT)
            vx -= speedAt(s.x - x.min, x, cfg);
        if (edges & RIGHT)
            vx += speedAt(x.max - s.x, x, cfg);
        if (edges & TOP)
            vy -= speedAt(s.y - y.min, y, cfg);
        if (edges & BOTTOM)
            vy += speedAt(y.max - s.y, y, cfg);
        this._active.vx = vx;
        this._active.vy = vy;
    }

    _tick() {
        // tlačidlo pustené (koniec ťahania) -> koniec jazdy
        if (!buttonHeld()) {
            this._tickId = 0;
            this._stop();
            return GLib.SOURCE_REMOVE;
        }

        const a = this._active;
        const now = GLib.get_monotonic_time();
        // dt obmedzíme, aby po zaseknutí hlavnej slučky kurzor neodskočil
        const dt = Math.min(now - a.last, 50000) / 1e6;
        const ramp = Math.min((now - a.since) / (RAMP_MS * 1000), 1);
        a.last = now;

        this._pointer.notify_relative_motion(now, a.vx * dt * ramp, a.vy * dt * ramp);
        return GLib.SOURCE_CONTINUE;
    }
}
