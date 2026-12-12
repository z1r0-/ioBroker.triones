import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import {
    TRIONES_MODE_STATIC,
    buildEffectCommand,
    buildPowerCommand,
    buildRgbCommand,
    buildStatusQueryCommand,
    buildWhiteCommand,
    hsvToRgb,
    isTrionesDeviceName,
    macToObjectId,
    normalizeHue,
    normalizeMac,
    parseHexColor,
    parseStatusNotification,
    rawSpeedToPercent,
    rgbToHex,
    rgbToHsv,
    scaleRgbToBrightness,
    speedPercentToRaw,
} from './triones';

void describe('Triones BLE protocol', () => {
    void it('builds power on/off and status query commands', () => {
        assert.deepEqual([...buildPowerCommand(true)], [0xcc, 0x23, 0x33]);
        assert.deepEqual([...buildPowerCommand(false)], [0xcc, 0x24, 0x33]);
        assert.deepEqual([...buildStatusQueryCommand()], [0xef, 0x01, 0x77]);
    });

    void it('builds RGB and white commands with byte clamping', () => {
        assert.deepEqual([...buildRgbCommand(255, 128, 0)], [0x56, 0xff, 0x80, 0x00, 0x00, 0xf0, 0xaa]);
        assert.deepEqual([...buildRgbCommand(300, -10, 12.6)], [0x56, 0xff, 0x00, 0x0d, 0x00, 0xf0, 0xaa]);
        assert.deepEqual([...buildWhiteCommand(252)], [0x56, 0x00, 0x00, 0x00, 0xfc, 0x0f, 0xaa]);
    });

    void it('builds effect commands and converts speed percent cleanly', () => {
        assert.equal(speedPercentToRaw(100), 1);
        assert.equal(speedPercentToRaw(1), 31);
        assert.equal(rawSpeedToPercent(1), 100);
        assert.equal(rawSpeedToPercent(31), 1);

        assert.deepEqual([...buildEffectCommand(0x25, 100)], [0xbb, 0x25, 0x01, 0x44]);
        assert.deepEqual([...buildEffectCommand(0x38, 1)], [0xbb, 0x38, 0x1f, 0x44]);
    });

    void it('parses real hardware white-mode status notification', () => {
        const raw = Buffer.from([0x66, 0x04, 0x23, 0x41, 0x20, 0x01, 0x00, 0x00, 0x00, 0xfc, 0x03, 0x99]);
        const status = parseStatusNotification(raw);
        assert.ok(status);
        assert.equal(status.power, true);
        assert.equal(status.deviceType, 0x04);
        assert.equal(status.mode, TRIONES_MODE_STATIC);
        assert.equal(status.colorMode, 'white');
        assert.equal(status.white, 252);
        assert.equal(status.r, 0);
        assert.equal(status.g, 0);
        assert.equal(status.b, 0);
        assert.equal(status.brightness, 99);
        assert.equal(status.hue, 0);
        assert.equal(status.saturation, 0);
        assert.equal(status.version, 3);
    });

    void it('parses RGB-mode and effect-mode status notifications', () => {
        const rgbRaw = Buffer.from([0x66, 0x04, 0x23, 0x41, 0x20, 0x01, 0xff, 0x00, 0x80, 0x00, 0x03, 0x99]);
        const rgbStatus = parseStatusNotification(rgbRaw);
        assert.ok(rgbStatus);
        assert.equal(rgbStatus.colorMode, 'rgb');
        assert.equal(rgbStatus.hex, '#FF0080');
        assert.equal(rgbStatus.brightness, 100);
        assert.equal(rgbStatus.hue, 330);
        assert.equal(rgbStatus.saturation, 100);

        const effRaw = Buffer.from([0x66, 0x04, 0x24, 0x25, 0x20, 0x10, 0x00, 0x00, 0x00, 0x00, 0x03, 0x99]);
        const effStatus = parseStatusNotification(effRaw);
        assert.ok(effStatus);
        assert.equal(effStatus.power, false);
        assert.equal(effStatus.colorMode, 'effect');
        assert.equal(effStatus.mode, 0x25);
        assert.equal(effStatus.rawSpeed, 0x10);
    });

    void it('rejects malformed status frames', () => {
        assert.equal(parseStatusNotification(Buffer.from([0x66, 0x04, 0x23])), null);
        assert.equal(parseStatusNotification(Buffer.from([0x00, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x99])), null);
    });

    void it('parses hex colors, scales RGB brightness, and normalizes MACs', () => {
        assert.deepEqual(parseHexColor('#ff8000'), { r: 255, g: 128, b: 0 });
        assert.deepEqual(parseHexColor('0f8'), { r: 0, g: 255, b: 136 });
        assert.equal(parseHexColor('not-a-color'), null);
        assert.equal(rgbToHex(15, 160, 255), '#0FA0FF');

        assert.deepEqual(scaleRgbToBrightness({ r: 200, g: 100, b: 0 }, 50), { r: 128, g: 64, b: 0 });
        assert.deepEqual(scaleRgbToBrightness({ r: 200, g: 100, b: 0 }, 0), { r: 0, g: 0, b: 0 });

        assert.equal(normalizeMac('12:16:22:00:02:80'), '12:16:22:00:02:80');
        assert.equal(normalizeMac('22-16-22-00-1c-55'), '22:16:22:00:1C:55');
        assert.equal(normalizeMac('bad'), null);
        assert.equal(macToObjectId('12:16:22:00:02:80'), '121622000280');

        assert.equal(isTrionesDeviceName('Triones-121622000280'), true);
        assert.equal(isTrionesDeviceName('HappyLighting-1234'), true);
        assert.equal(isTrionesDeviceName('LEDBLE-786078EE'), true);
        assert.equal(isTrionesDeviceName('LEDBlue-AABBCC'), true);
        assert.equal(isTrionesDeviceName('QHM-1234'), true);
        assert.equal(isTrionesDeviceName('BRGlight-0011'), true);
        assert.equal(isTrionesDeviceName('Stratos MAXO'), false);
    });

    void it('converts between RGB and HSV cleanly', () => {
        assert.deepEqual(rgbToHsv(255, 0, 0), { h: 0, s: 100, v: 100 });
        assert.deepEqual(rgbToHsv(0, 255, 0), { h: 120, s: 100, v: 100 });
        assert.deepEqual(rgbToHsv(0, 0, 255), { h: 240, s: 100, v: 100 });
        assert.deepEqual(rgbToHsv(255, 255, 255), { h: 0, s: 0, v: 100 });
        assert.deepEqual(rgbToHsv(0, 0, 0), { h: 0, s: 0, v: 0 });

        assert.deepEqual(hsvToRgb(0, 100, 100), { r: 255, g: 0, b: 0 });
        assert.deepEqual(hsvToRgb(120, 100, 100), { r: 0, g: 255, b: 0 });
        assert.deepEqual(hsvToRgb(240, 100, 50), { r: 0, g: 0, b: 128 });
        assert.deepEqual(hsvToRgb(360, 100, 100), { r: 255, g: 0, b: 0 });
        assert.deepEqual(hsvToRgb(210, 0, 100), { r: 255, g: 255, b: 255 });
        assert.equal(normalizeHue(-30), 330);
        assert.equal(normalizeHue(360), 0);
    });
});
