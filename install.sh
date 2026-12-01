#!/bin/bash
# Nainštaluje Touchpad Edge Drag:
#   1. symlink rozšírenia do ~/.local/share/gnome-shell/extensions + zapnutie
#   2. udev pravidlo (sudo), ktoré tebe – a len tebe – dá touchpad na čítanie
#
#   ./install.sh              nainštaluje
#   ./install.sh --uninstall  všetko vráti späť
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"

UUID=touchpad-edge-drag@adamusso
LINK="$HOME/.local/share/gnome-shell/extensions/$UUID"
RULE=/etc/udev/rules.d/70-touchpad-edge-drag.rules

touchpads() {
    for dev in /sys/class/input/event*; do
        udevadm info -q property "$dev" | grep -qx 'ID_INPUT_TOUCHPAD=1' &&
            echo "/dev/input/${dev##*/}"
    done
}

if [[ ${1:-} == --uninstall ]]; then
    gnome-extensions disable "$UUID" 2>/dev/null || true
    rm -f "$LINK"
    sudo rm -f "$RULE"
    sudo udevadm control --reload
    for node in $(touchpads); do
        sudo setfacl -x "u:$USER" "$node" 2>/dev/null || true
    done
    echo "Odinštalované."
    exit 0
fi

glib-compile-schemas "$UUID/schemas"
mkdir -p "$(dirname "$LINK")"
ln -sfn "$PWD/$UUID" "$LINK"

sed "s/@USER@/$USER/" udev/70-touchpad-edge-drag.rules | sudo tee "$RULE" >/dev/null
sudo udevadm control --reload
# pravidlo platí od ďalšieho štartu – teraz právo nastavíme rovno
for node in $(touchpads); do
    sudo setfacl -m "u:$USER:r" "$node"
    echo "Prístup na čítanie: $node"
done

# na Waylande sa nové rozšírenie načíta až po odhlásení – zapneme ho vopred
enabled=$(gsettings get org.gnome.shell enabled-extensions)
if [[ $enabled != *"'$UUID'"* ]]; then
    if [[ $enabled == "@as []" || $enabled == "[]" ]]; then
        enabled="['$UUID']"
    else
        enabled="${enabled%]}, '$UUID']"
    fi
    gsettings set org.gnome.shell enabled-extensions "$enabled"
fi

echo "Hotovo. Odhlás sa a prihlás, aby GNOME Shell rozšírenie načítal."
