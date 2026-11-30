#!/usr/bin/python3
# Jednorazovo prečíta rozsahy osí touchpadu (ioctl EVIOCGABS) – GJS ioctl
# volať nevie. Spúšťa ho evdev.js raz pri otvorení zariadenia a výsledok
# si zapamätá. Vypíše JSON: {"x": {...}, "y": {...}, "slot": {...}}.

import fcntl
import json
import struct
import sys

ABS_MT_SLOT = 0x2F
ABS_MT_POSITION_X = 0x35
ABS_MT_POSITION_Y = 0x36

# _IOR('E', 0x40 + kód, struct input_absinfo) – absinfo má 6 × int32
EVIOCGABS = 0x80184540


def absinfo(fd, code):
    buf = bytearray(24)
    fcntl.ioctl(fd, EVIOCGABS + code, buf)
    value, minimum, maximum, _fuzz, _flat, res = struct.unpack('6i', buf)
    return {'value': value, 'min': minimum, 'max': maximum, 'res': res}


with open(sys.argv[1], 'rb', buffering=0) as dev:
    fd = dev.fileno()
    print(json.dumps({
        'x': absinfo(fd, ABS_MT_POSITION_X),
        'y': absinfo(fd, ABS_MT_POSITION_Y),
        'slot': absinfo(fd, ABS_MT_SLOT),
    }))
