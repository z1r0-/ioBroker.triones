export const TRIONES_WRITE_SERVICE_UUID = '0000ffd5-0000-1000-8000-00805f9b34fb';
export const TRIONES_WRITE_CHAR_UUID = '0000ffd9-0000-1000-8000-00805f9b34fb';
export const TRIONES_NOTIFY_SERVICE_UUID = '0000ffd0-0000-1000-8000-00805f9b34fb';
export const TRIONES_NOTIFY_CHAR_UUID = '0000ffd4-0000-1000-8000-00805f9b34fb';

export const TRIONES_MODE_STATIC = 0x41;
export const TRIONES_EFFECT_MIN = 0x25;
export const TRIONES_EFFECT_MAX = 0x38;

export const TRIONES_EFFECTS: Readonly<Record<number, string>> = {
    0x41: 'Static',
    0x25: 'Seven Color Cross Fade',
    0x26: 'Red Gradual Change',
    0x27: 'Green Gradual Change',
    0x28: 'Blue Gradual Change',
    0x29: 'Yellow Gradual Change',
    0x2a: 'Cyan Gradual Change',
    0x2b: 'Purple Gradual Change',
    0x2c: 'White Gradual Change',
    0x2d: 'Red Green Cross Fade',
    0x2e: 'Red Blue Cross Fade',
    0x2f: 'Green Blue Cross Fade',
    0x30: 'Seven Color Strobe Flash',
    0x31: 'Red Strobe Flash',
    0x32: 'Green Strobe Flash',
    0x33: 'Blue Strobe Flash',
    0x34: 'Yellow Strobe Flash',
    0x35: 'Cyan Strobe Flash',
    0x36: 'Purple Strobe Flash',
    0x37: 'White Strobe Flash',
    0x38: 'Seven Color Jumping Change',
};

export type ColorMode = 'white' | 'rgb' | 'effect';

export interface RgbColor {
    r: number;
    g: number;
    b: number;
}

export interface HsvColor {
    h: number;
    s: number;
    v: number;
}

export interface TrionesStatus {
    deviceType: number;
    power: boolean;
    mode: number;
    running: number;
    rawSpeed: number;
    effectSpeed: number;
    r: number;
    g: number;
    b: number;
    white: number;
    version: number;
    colorMode: ColorMode;
    brightness: number;
    hue: number;
    saturation: number;
    hex: string;
}

export function clampByte(value: number): number {
    if (!Number.isFinite(value)) {
        return 0;
    }
    return Math.max(0, Math.min(255, Math.round(value)));
}

export function clampPercent(value: number, min = 0, max = 100): number {
    if (!Number.isFinite(value)) {
        return min;
    }
    return Math.max(min, Math.min(max, Math.round(value)));
}

/**
 * Convert user-facing effect speed (1% slowest .. 100% fastest)
 * to Triones raw speed byte (0x1F slowest .. 0x01 fastest).
 */
export function speedPercentToRaw(speedPercent: number): number {
    const pct = clampPercent(speedPercent, 1, 100);
    return Math.max(1, Math.min(31, Math.round(31 - ((pct - 1) / 99) * 30)));
}

/**
 * Convert Triones raw speed byte (0x01 fastest .. 0x1F slowest)
 * to user-facing effect speed (100% fastest .. 1% slowest).
 */
export function rawSpeedToPercent(rawSpeed: number): number {
    const clamped = Math.max(1, Math.min(31, Math.round(rawSpeed)));
    return Math.max(1, Math.min(100, Math.round(100 - ((clamped - 1) / 30) * 99)));
}

export function isEffectMode(mode: number): boolean {
    return mode >= TRIONES_EFFECT_MIN && mode <= TRIONES_EFFECT_MAX;
}

export function buildPowerCommand(on: boolean): Buffer {
    return Buffer.from([0xcc, on ? 0x23 : 0x24, 0x33]);
}

export function buildStatusQueryCommand(): Buffer {
    return Buffer.from([0xef, 0x01, 0x77]);
}

export function buildRgbCommand(r: number, g: number, b: number): Buffer {
    return Buffer.from([0x56, clampByte(r), clampByte(g), clampByte(b), 0x00, 0xf0, 0xaa]);
}

export function buildWhiteCommand(white: number): Buffer {
    return Buffer.from([0x56, 0x00, 0x00, 0x00, clampByte(white), 0x0f, 0xaa]);
}

export function buildEffectCommand(mode: number, speedPercent: number): Buffer {
    const effectByte = isEffectMode(mode) ? mode : TRIONES_EFFECT_MIN;
    return Buffer.from([0xbb, effectByte, speedPercentToRaw(speedPercent), 0x44]);
}

export function rgbToHex(r: number, g: number, b: number): string {
    const toHex = (n: number): string => clampByte(n).toString(16).padStart(2, '0').toUpperCase();
    return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

export function parseHexColor(input: string): RgbColor | null {
    const cleaned = input.trim().replace(/^#/, '');
    if (/^[0-9a-fA-F]{6}$/.test(cleaned)) {
        return {
            r: parseInt(cleaned.slice(0, 2), 16),
            g: parseInt(cleaned.slice(2, 4), 16),
            b: parseInt(cleaned.slice(4, 6), 16),
        };
    }
    if (/^[0-9a-fA-F]{3}$/.test(cleaned)) {
        return {
            r: parseInt(cleaned[0] + cleaned[0], 16),
            g: parseInt(cleaned[1] + cleaned[1], 16),
            b: parseInt(cleaned[2] + cleaned[2], 16),
        };
    }
    return null;
}

export function normalizeHue(hue: number): number {
    if (!Number.isFinite(hue)) {
        return 0;
    }
    const mod = ((hue % 360) + 360) % 360;
    return Math.round(mod) % 360;
}

export function rgbToHsv(r: number, g: number, b: number): HsvColor {
    const rn = clampByte(r) / 255;
    const gn = clampByte(g) / 255;
    const bn = clampByte(b) / 255;

    const max = Math.max(rn, gn, bn);
    const min = Math.min(rn, gn, bn);
    const delta = max - min;

    let h = 0;
    if (delta !== 0) {
        if (max === rn) {
            h = 60 * (((gn - bn) / delta) % 6);
        } else if (max === gn) {
            h = 60 * ((bn - rn) / delta + 2);
        } else {
            h = 60 * ((rn - gn) / delta + 4);
        }
    }

    const s = max === 0 ? 0 : (delta / max) * 100;
    const v = max * 100;

    return {
        h: normalizeHue(h),
        s: clampPercent(s, 0, 100),
        v: clampPercent(v, 0, 100),
    };
}

export function hsvToRgb(h: number, s: number, v: number): RgbColor {
    const hue = normalizeHue(h);
    const sat = clampPercent(s, 0, 100) / 100;
    const val = clampPercent(v, 0, 100) / 100;

    const c = val * sat;
    const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
    const m = val - c;

    let rn = 0;
    let gn = 0;
    let bn = 0;

    if (hue < 60) {
        rn = c;
        gn = x;
    } else if (hue < 120) {
        rn = x;
        gn = c;
    } else if (hue < 180) {
        gn = c;
        bn = x;
    } else if (hue < 240) {
        gn = x;
        bn = c;
    } else if (hue < 300) {
        rn = x;
        bn = c;
    } else {
        rn = c;
        bn = x;
    }

    return {
        r: clampByte((rn + m) * 255),
        g: clampByte((gn + m) * 255),
        b: clampByte((bn + m) * 255),
    };
}

export function scaleRgbToBrightness(rgb: RgbColor, brightnessPercent: number): RgbColor {
    const targetMax = Math.round((clampPercent(brightnessPercent, 0, 100) / 100) * 255);
    if (targetMax === 0) {
        return { r: 0, g: 0, b: 0 };
    }
    const currentMax = Math.max(clampByte(rgb.r), clampByte(rgb.g), clampByte(rgb.b));
    if (currentMax === 0) {
        return { r: targetMax, g: targetMax, b: targetMax };
    }
    const ratio = targetMax / currentMax;
    return {
        r: clampByte(rgb.r * ratio),
        g: clampByte(rgb.g * ratio),
        b: clampByte(rgb.b * ratio),
    };
}

export function parseStatusNotification(raw: Uint8Array | number[]): TrionesStatus | null {
    if (raw.length < 12 || raw[0] !== 0x66 || raw[11] !== 0x99) {
        return null;
    }

    const deviceType = raw[1];
    const powerByte = raw[2];
    const power = powerByte === 0x23;
    const mode = raw[3];
    const running = raw[4];
    const rawSpeed = raw[5];
    const r = raw[6];
    const g = raw[7];
    const b = raw[8];
    const white = raw[9];
    const version = raw[10];

    let colorMode: ColorMode;
    let brightness: number;
    let hue = 0;
    let saturation = 0;
    if (isEffectMode(mode)) {
        colorMode = 'effect';
        brightness = 100;
    } else if (white > 0 && r === 0 && g === 0 && b === 0) {
        colorMode = 'white';
        brightness = Math.round((white / 255) * 100);
    } else if (r > 0 || g > 0 || b > 0) {
        colorMode = 'rgb';
        const hsv = rgbToHsv(r, g, b);
        hue = hsv.h;
        saturation = hsv.s;
        brightness = hsv.v;
    } else {
        colorMode = 'white';
        brightness = 0;
    }

    return {
        deviceType,
        power,
        mode,
        running,
        rawSpeed,
        effectSpeed: rawSpeedToPercent(rawSpeed),
        r,
        g,
        b,
        white,
        version,
        colorMode,
        brightness,
        hue,
        saturation,
        hex: rgbToHex(r, g, b),
    };
}

export function normalizeMac(mac: string): string | null {
    const hex = mac.trim().replace(/[:-]/g, '').toUpperCase();
    if (!/^[0-9A-F]{12}$/.test(hex)) {
        return null;
    }
    return hex.match(/.{2}/g)!.join(':');
}

export function macToObjectId(mac: string): string {
    return mac.replace(/[:-]/g, '').toUpperCase();
}

export function isTrionesDeviceName(name: string): boolean {
    return /^(triones|happylighting|ledble|ledblue|qhm|brglight)/i.test(name.trim());
}
