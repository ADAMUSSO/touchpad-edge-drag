// Nastavenia: šírka okrajového pásu a rýchlosť jazdy. Rozšírenie ich
// sleduje cez GSettings, takže zmena platí hneď – netreba sa odhlasovať.

import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

const KEYS = ['edge-width', 'min-speed', 'max-speed'];

// SpinRow naviazaný na kľúč v nastaveniach
function spinRow(settings, key, title, subtitle, lower, upper, step, digits = 0) {
    const row = new Adw.SpinRow({
        title,
        subtitle,
        digits,
        adjustment: new Gtk.Adjustment({lower, upper, step_increment: step, page_increment: step * 10}),
    });
    settings.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT);
    return row;
}

export default class TouchpadEdgeDragPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window._settings = settings;

        const page = new Adw.PreferencesPage({
            title: 'Edge Drag',
            icon_name: 'input-touchpad-symbolic',
        });
        window.add(page);

        const edge = new Adw.PreferencesGroup({
            title: 'Edge',
            description: 'While you drag, moving the finger this close to the touchpad edge keeps the pointer moving. Changes apply right away.',
        });
        page.add(edge);
        edge.add(spinRow(settings, 'edge-width', 'Edge width',
            'Distance from the edge in millimetres', 1, 10, 0.5, 1));

        const speed = new Adw.PreferencesGroup({
            title: 'Speed',
            description: 'The pointer speeds up as the finger gets closer to the edge.',
        });
        page.add(speed);
        speed.add(spinRow(settings, 'min-speed', 'Slowest',
            'Where the edge band begins (px per second)', 20, 3000, 10));
        speed.add(spinRow(settings, 'max-speed', 'Fastest',
            'Right at the edge (px per second)', 20, 3000, 10));

        const reset = new Adw.PreferencesGroup();
        page.add(reset);
        const button = new Gtk.Button({
            label: 'Reset to Defaults',
            halign: Gtk.Align.CENTER,
            css_classes: ['pill'],
        });
        button.connect('clicked', () => KEYS.forEach(k => settings.reset(k)));
        reset.add(button);
    }
}
