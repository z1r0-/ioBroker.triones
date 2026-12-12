import * as utils from '@iobroker/adapter-core';
import { BluezClient } from './ble/bluezClient';
import {
    ColorMode,
    RgbColor,
    TRIONES_EFFECTS,
    TRIONES_MODE_STATIC,
    TrionesStatus,
    buildEffectCommand,
    buildPowerCommand,
    buildRgbCommand,
    buildWhiteCommand,
    clampByte,
    clampPercent,
    hsvToRgb,
    isEffectMode,
    macToObjectId,
    normalizeHue,
    normalizeMac,
    parseHexColor,
    scaleRgbToBrightness,
} from './protocol/triones';

const COALESCE_WINDOW_MS = 80;
const WHITE_SATURATION_THRESHOLD = 5;

export interface LampConfig {
    mac: string;
    name: string;
    enabled: boolean;
}

export interface TrionesAdapterConfig extends ioBroker.AdapterConfig {
    hciInterface: string;
    dbusSocketPath: string;
    idleDisconnectSec: number;
    pollIntervalSec: number;
    scanDurationSec: number;
    connectTimeoutSec: number;
    retryCount: number;
    autoPowerOn: boolean;
    useWhiteForLowSaturation: boolean;
    devices: LampConfig[];
}

interface PendingLampPatch {
    power?: boolean;
    hex?: RgbColor;
    r?: number;
    g?: number;
    b?: number;
    white?: number;
    brightness?: number;
    hue?: number;
    saturation?: number;
    colorMode?: ColorMode;
    effect?: number;
    effectSpeed?: number;
}

interface LampRuntime {
    id: string;
    mac: string;
    name: string;
    power: boolean;
    r: number;
    g: number;
    b: number;
    white: number;
    brightness: number;
    hue: number;
    saturation: number;
    colorMode: ColorMode;
    effect: number;
    effectSpeed: number;
    lastNonZeroRgb: RgbColor;
    lastNonZeroWhite: number;
    lastNonZeroBrightness: number;
    lastNonZeroSaturation: number;
    pendingPatch: PendingLampPatch | null;
    flushTimer: ioBroker.Timeout | undefined;
}

class TrionesAdapter extends utils.Adapter {
    private bluez: BluezClient | null = null;
    private readonly lampsById = new Map<string, LampRuntime>();
    private pollTimer: ioBroker.Interval | undefined;
    private pollInFlight = false;

    public constructor(options: Partial<utils.AdapterOptions> = {}) {
        super({
            ...options,
            name: 'triones',
        });
        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('message', this.onMessage.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    private get typedConfig(): TrionesAdapterConfig {
        return this.config as unknown as TrionesAdapterConfig;
    }

    private async onReady(): Promise<void> {
        await this.setState('info.connection', false, true);

        const cfg = this.typedConfig;
        const hciInterface = (cfg.hciInterface || 'hci0').trim();
        const dbusSocketPath = (cfg.dbusSocketPath || '/run/host-dbus/system_bus_socket').trim();
        const idleDisconnectSec = Math.max(0, Number(cfg.idleDisconnectSec ?? 20));
        const pollIntervalSec = Math.max(0, Number(cfg.pollIntervalSec ?? 60));
        const scanDurationSec = Math.max(3, Math.min(30, Number(cfg.scanDurationSec ?? 8)));
        const connectTimeoutSec = Math.max(3, Math.min(30, Number(cfg.connectTimeoutSec ?? 12)));
        const retryCount = Math.max(0, Math.min(5, Number(cfg.retryCount ?? 2)));

        this.bluez = new BluezClient({
            dbusSocketPath,
            hciInterface,
            idleDisconnectMs: idleDisconnectSec * 1000,
            scanDurationMs: scanDurationSec * 1000,
            connectTimeoutMs: connectTimeoutSec * 1000,
            retryCount,
            logger: this.log,
            adapter: this,
        });

        try {
            await this.bluez.init();
            await this.setState('info.connection', true, true);
        } catch (err) {
            this.log.error(
                `Failed to initialize BlueZ D-Bus client: ${err instanceof Error ? err.message : String(err)}`,
            );
            return;
        }

        const rawDevices = Array.isArray(cfg.devices) ? cfg.devices : [];
        for (const entry of rawDevices) {
            if (!entry || entry.enabled === false) {
                continue;
            }
            const mac = normalizeMac(entry.mac || '');
            if (!mac) {
                this.log.warn(`Skipping invalid MAC address in configuration: "${entry.mac}"`);
                continue;
            }
            const id = macToObjectId(mac);
            if (this.lampsById.has(id)) {
                this.log.warn(`Duplicate lamp MAC ${mac} in configuration; skipping duplicate.`);
                continue;
            }
            const name = (entry.name || '').trim() || `Triones-${id}`;
            const runtime: LampRuntime = {
                id,
                mac,
                name,
                power: false,
                r: 0,
                g: 0,
                b: 0,
                white: 255,
                brightness: 100,
                hue: 0,
                saturation: 0,
                colorMode: 'white',
                effect: TRIONES_MODE_STATIC,
                effectSpeed: 50,
                lastNonZeroRgb: { r: 255, g: 255, b: 255 },
                lastNonZeroWhite: 255,
                lastNonZeroBrightness: 100,
                lastNonZeroSaturation: 100,
                pendingPatch: null,
                flushTimer: undefined,
            };
            this.lampsById.set(id, runtime);
            await this.ensureLampObjects(runtime);
        }

        if (this.lampsById.size === 0) {
            this.log.info(
                'No enabled Triones lamps configured yet. Open the adapter settings and use "Scan for Triones Lamps" or add MAC addresses manually.',
            );
        }

        this.subscribeStates('*');

        if (this.lampsById.size > 0) {
            void this.pollAllLamps();
            if (pollIntervalSec > 0) {
                this.pollTimer = this.setInterval(() => {
                    void this.pollAllLamps();
                }, pollIntervalSec * 1000);
            }
        }
    }

    private async ensureLampObjects(lamp: LampRuntime): Promise<void> {
        await this.extendObject(lamp.id, {
            type: 'device',
            common: {
                name: lamp.name,
            },
            native: {
                mac: lamp.mac,
            },
        });

        await this.setObjectNotExistsAsync(`${lamp.id}.power`, {
            type: 'state',
            common: {
                name: 'Power',
                type: 'boolean',
                role: 'switch.power',
                read: true,
                write: true,
                def: false,
            },
            native: {},
        });

        await this.setObjectNotExistsAsync(`${lamp.id}.hex`, {
            type: 'state',
            common: {
                name: 'RGB Color (Hex)',
                type: 'string',
                role: 'level.color.rgb',
                read: true,
                write: true,
                def: '#000000',
            },
            native: {},
        });

        await this.setObjectNotExistsAsync(`${lamp.id}.r`, {
            type: 'state',
            common: {
                name: 'Red',
                type: 'number',
                role: 'level.color.red',
                min: 0,
                max: 255,
                read: true,
                write: true,
                def: 0,
            },
            native: {},
        });

        await this.setObjectNotExistsAsync(`${lamp.id}.g`, {
            type: 'state',
            common: {
                name: 'Green',
                type: 'number',
                role: 'level.color.green',
                min: 0,
                max: 255,
                read: true,
                write: true,
                def: 0,
            },
            native: {},
        });

        await this.setObjectNotExistsAsync(`${lamp.id}.b`, {
            type: 'state',
            common: {
                name: 'Blue',
                type: 'number',
                role: 'level.color.blue',
                min: 0,
                max: 255,
                read: true,
                write: true,
                def: 0,
            },
            native: {},
        });

        await this.setObjectNotExistsAsync(`${lamp.id}.white`, {
            type: 'state',
            common: {
                name: 'White Channel',
                type: 'number',
                role: 'level.color.white',
                min: 0,
                max: 255,
                read: true,
                write: true,
                def: 255,
            },
            native: {},
        });

        await this.setObjectNotExistsAsync(`${lamp.id}.brightness`, {
            type: 'state',
            common: {
                name: 'Brightness',
                type: 'number',
                role: 'level.dimmer',
                min: 0,
                max: 100,
                unit: '%',
                read: true,
                write: true,
                def: 100,
            },
            native: {},
        });

        await this.setObjectNotExistsAsync(`${lamp.id}.hue`, {
            type: 'state',
            common: {
                name: 'Hue',
                type: 'number',
                role: 'level.color.hue',
                min: 0,
                max: 360,
                unit: '°',
                read: true,
                write: true,
                def: 0,
            },
            native: {},
        });

        await this.setObjectNotExistsAsync(`${lamp.id}.saturation`, {
            type: 'state',
            common: {
                name: 'Saturation',
                type: 'number',
                role: 'level.color.saturation',
                min: 0,
                max: 100,
                unit: '%',
                read: true,
                write: true,
                def: 0,
            },
            native: {},
        });

        await this.setObjectNotExistsAsync(`${lamp.id}.colorMode`, {
            type: 'state',
            common: {
                name: 'Color Mode',
                type: 'string',
                role: 'state',
                read: true,
                write: true,
                def: 'white',
                states: {
                    white: 'White',
                    rgb: 'RGB',
                    effect: 'Effect',
                },
            },
            native: {},
        });

        await this.setObjectNotExistsAsync(`${lamp.id}.effect`, {
            type: 'state',
            common: {
                name: 'Effect Mode',
                type: 'number',
                role: 'state',
                read: true,
                write: true,
                def: TRIONES_MODE_STATIC,
                states: TRIONES_EFFECTS as Record<number, string>,
            },
            native: {},
        });

        await this.setObjectNotExistsAsync(`${lamp.id}.effectSpeed`, {
            type: 'state',
            common: {
                name: 'Effect Speed',
                type: 'number',
                role: 'level',
                min: 1,
                max: 100,
                unit: '%',
                read: true,
                write: true,
                def: 50,
            },
            native: {},
        });

        await this.setObjectNotExistsAsync(`${lamp.id}.reachable`, {
            type: 'state',
            common: {
                name: 'Reachable',
                type: 'boolean',
                role: 'indicator.reachable',
                read: true,
                write: false,
                def: false,
            },
            native: {},
        });

        await this.setObjectNotExistsAsync(`${lamp.id}.rssi`, {
            type: 'state',
            common: {
                name: 'Signal Strength (RSSI)',
                type: 'number',
                role: 'value.rssi',
                unit: 'dBm',
                read: true,
                write: false,
            },
            native: {},
        });

        await this.setObjectNotExistsAsync(`${lamp.id}.mac`, {
            type: 'state',
            common: {
                name: 'Bluetooth MAC Address',
                type: 'string',
                role: 'info.mac',
                read: true,
                write: false,
                def: lamp.mac,
            },
            native: {},
        });

        await this.setObjectNotExistsAsync(`${lamp.id}.refresh`, {
            type: 'state',
            common: {
                name: 'Refresh Status',
                type: 'boolean',
                role: 'button',
                read: false,
                write: true,
                def: false,
            },
            native: {},
        });

        await this.setState(`${lamp.id}.mac`, lamp.mac, true);
    }

    private async applyStatusToStates(
        lamp: LampRuntime,
        status: TrionesStatus | null,
        rssi: number | null,
    ): Promise<void> {
        await this.setState(`${lamp.id}.reachable`, true, true);
        if (rssi !== null) {
            await this.setState(`${lamp.id}.rssi`, rssi, true);
        }
        if (!status) {
            return;
        }

        lamp.power = status.power;
        lamp.r = status.r;
        lamp.g = status.g;
        lamp.b = status.b;
        lamp.white = status.white;
        lamp.brightness = status.brightness;
        lamp.hue = status.hue;
        lamp.saturation = status.saturation;
        lamp.colorMode = status.colorMode;
        lamp.effect = status.mode;
        lamp.effectSpeed = status.effectSpeed;

        if (status.r > 0 || status.g > 0 || status.b > 0) {
            lamp.lastNonZeroRgb = { r: status.r, g: status.g, b: status.b };
        }
        if (status.white > 0) {
            lamp.lastNonZeroWhite = status.white;
        }
        if (status.brightness > 0) {
            lamp.lastNonZeroBrightness = status.brightness;
        }
        if (status.saturation > 0) {
            lamp.lastNonZeroSaturation = status.saturation;
        }

        await Promise.all([
            this.setState(`${lamp.id}.power`, status.power, true),
            this.setState(`${lamp.id}.hex`, status.hex, true),
            this.setState(`${lamp.id}.r`, status.r, true),
            this.setState(`${lamp.id}.g`, status.g, true),
            this.setState(`${lamp.id}.b`, status.b, true),
            this.setState(`${lamp.id}.white`, status.white, true),
            this.setState(`${lamp.id}.brightness`, status.brightness, true),
            this.setState(`${lamp.id}.hue`, status.hue, true),
            this.setState(`${lamp.id}.saturation`, status.saturation, true),
            this.setState(`${lamp.id}.colorMode`, status.colorMode, true),
            this.setState(`${lamp.id}.effect`, status.mode, true),
            this.setState(`${lamp.id}.effectSpeed`, status.effectSpeed, true),
        ]);
    }

    private async pollLamp(lamp: LampRuntime): Promise<void> {
        if (!this.bluez) {
            return;
        }
        try {
            const { status, rssi } = await this.bluez.queryStatus(lamp.mac);
            await this.applyStatusToStates(lamp, status, rssi);
        } catch (err) {
            this.log.warn(
                `[${lamp.name} / ${lamp.mac}] Poll failed: ${err instanceof Error ? err.message : String(err)}`,
            );
            await this.setState(`${lamp.id}.reachable`, false, true);
        }
    }

    private async pollAllLamps(): Promise<void> {
        if (this.pollInFlight || !this.bluez) {
            return;
        }
        this.pollInFlight = true;
        try {
            const macs = Array.from(this.lampsById.values()).map(l => l.mac);
            try {
                await this.bluez.refreshAdvertisements(macs);
            } catch (err) {
                this.log.debug(
                    `BLE advertisement refresh failed: ${err instanceof Error ? err.message : String(err)}`,
                );
            }
            for (const lamp of this.lampsById.values()) {
                await this.pollLamp(lamp);
            }
        } finally {
            this.pollInFlight = false;
        }
    }

    private maybePrependPowerOn(lamp: LampRuntime, explicitPowerOn: boolean, commands: Buffer[]): Buffer[] {
        const autoPowerOn = this.typedConfig.autoPowerOn !== false;
        if (explicitPowerOn || (autoPowerOn && !lamp.power)) {
            return [buildPowerCommand(true), ...commands];
        }
        return commands;
    }

    private scheduleFlush(lamp: LampRuntime): void {
        if (lamp.flushTimer) {
            this.clearTimeout(lamp.flushTimer);
        }
        lamp.flushTimer = this.setTimeout(() => {
            lamp.flushTimer = undefined;
            void this.flushLampPatch(lamp);
        }, COALESCE_WINDOW_MS);
    }

    private async flushLampPatch(lamp: LampRuntime): Promise<void> {
        const patch = lamp.pendingPatch;
        lamp.pendingPatch = null;
        if (!patch || !this.bluez) {
            return;
        }

        const explicitPowerOn = patch.power === true;
        const useWhiteForLowSat = this.typedConfig.useWhiteForLowSaturation !== false;
        let commands: Buffer[] = [];

        if (patch.effectSpeed !== undefined) {
            lamp.effectSpeed = patch.effectSpeed;
        }

        try {
            // 1. Explicit power off always wins.
            if (patch.power === false) {
                commands = [buildPowerCommand(false)];
            }
            // 2. Effect mode requested
            else if (
                (patch.effect !== undefined && isEffectMode(patch.effect)) ||
                patch.colorMode === 'effect'
            ) {
                const eff =
                    patch.effect !== undefined && isEffectMode(patch.effect)
                        ? patch.effect
                        : isEffectMode(lamp.effect)
                          ? lamp.effect
                          : 0x25;
                commands = this.maybePrependPowerOn(lamp, explicitPowerOn, [
                    buildEffectCommand(eff, lamp.effectSpeed),
                ]);
            }
            // 3. Explicit hex or RGB channel update
            else if (patch.hex !== undefined || patch.r !== undefined || patch.g !== undefined || patch.b !== undefined) {
                let targetRgb: RgbColor;
                if (patch.hex !== undefined) {
                    targetRgb = { ...patch.hex };
                } else {
                    const base =
                        lamp.colorMode === 'rgb'
                            ? { r: lamp.r, g: lamp.g, b: lamp.b }
                            : { ...lamp.lastNonZeroRgb };
                    targetRgb = {
                        r: patch.r ?? base.r,
                        g: patch.g ?? base.g,
                        b: patch.b ?? base.b,
                    };
                }
                if (patch.brightness !== undefined) {
                    targetRgb = scaleRgbToBrightness(targetRgb, patch.brightness);
                }
                if (targetRgb.r === 0 && targetRgb.g === 0 && targetRgb.b === 0) {
                    commands = [buildPowerCommand(false)];
                } else {
                    lamp.lastNonZeroRgb = targetRgb;
                    commands = this.maybePrependPowerOn(lamp, explicitPowerOn, [
                        buildRgbCommand(targetRgb.r, targetRgb.g, targetRgb.b),
                    ]);
                }
            }
            // 4. HSV update (HomeKit / yahka hue + saturation + optional brightness)
            else if (patch.hue !== undefined || patch.saturation !== undefined) {
                const h = patch.hue ?? lamp.hue;
                const s =
                    patch.saturation !== undefined
                        ? patch.saturation
                        : lamp.saturation > 0
                          ? lamp.saturation
                          : lamp.lastNonZeroSaturation;
                const v =
                    patch.brightness !== undefined
                        ? patch.brightness
                        : lamp.brightness > 0
                          ? lamp.brightness
                          : lamp.lastNonZeroBrightness;

                if (v === 0) {
                    commands = [buildPowerCommand(false)];
                } else if (useWhiteForLowSat && s <= WHITE_SATURATION_THRESHOLD) {
                    const w = Math.max(1, Math.round((v / 100) * 255));
                    lamp.lastNonZeroWhite = w;
                    commands = this.maybePrependPowerOn(lamp, explicitPowerOn, [buildWhiteCommand(w)]);
                } else {
                    const rgb = hsvToRgb(h, s, v);
                    lamp.lastNonZeroRgb = rgb;
                    if (s > 0) {
                        lamp.lastNonZeroSaturation = s;
                    }
                    commands = this.maybePrependPowerOn(lamp, explicitPowerOn, [
                        buildRgbCommand(rgb.r, rgb.g, rgb.b),
                    ]);
                }
            }
            // 5. Dedicated white channel update
            else if (patch.white !== undefined) {
                if (patch.white === 0) {
                    commands = [buildPowerCommand(false)];
                } else {
                    lamp.lastNonZeroWhite = patch.white;
                    commands = this.maybePrependPowerOn(lamp, explicitPowerOn, [buildWhiteCommand(patch.white)]);
                }
            }
            // 6. Explicit colorMode switch or returning from effect to static
            else if (patch.colorMode === 'white' || patch.colorMode === 'rgb' || patch.effect === TRIONES_MODE_STATIC) {
                const wantRgb =
                    patch.colorMode === 'rgb' ||
                    (patch.colorMode === undefined && lamp.colorMode === 'rgb');
                if (wantRgb) {
                    const base =
                        lamp.lastNonZeroRgb.r || lamp.lastNonZeroRgb.g || lamp.lastNonZeroRgb.b
                            ? lamp.lastNonZeroRgb
                            : { r: 255, g: 255, b: 255 };
                    const rgb =
                        patch.brightness !== undefined ? scaleRgbToBrightness(base, patch.brightness) : base;
                    commands = this.maybePrependPowerOn(lamp, explicitPowerOn, [
                        buildRgbCommand(rgb.r, rgb.g, rgb.b),
                    ]);
                } else {
                    const w =
                        patch.brightness !== undefined
                            ? Math.max(1, Math.round((patch.brightness / 100) * 255))
                            : lamp.lastNonZeroWhite > 0
                              ? lamp.lastNonZeroWhite
                              : 255;
                    lamp.lastNonZeroWhite = w;
                    commands = this.maybePrependPowerOn(lamp, explicitPowerOn, [buildWhiteCommand(w)]);
                }
            }
            // 7. Brightness update alone (scales currently active white or RGB channel)
            else if (patch.brightness !== undefined) {
                if (patch.brightness === 0) {
                    commands = [buildPowerCommand(false)];
                } else if (lamp.colorMode === 'rgb') {
                    const scaled = scaleRgbToBrightness(lamp.lastNonZeroRgb, patch.brightness);
                    lamp.lastNonZeroRgb = scaled;
                    commands = this.maybePrependPowerOn(lamp, explicitPowerOn, [
                        buildRgbCommand(scaled.r, scaled.g, scaled.b),
                    ]);
                } else {
                    const w = Math.max(1, Math.round((patch.brightness / 100) * 255));
                    lamp.lastNonZeroWhite = w;
                    commands = this.maybePrependPowerOn(lamp, explicitPowerOn, [buildWhiteCommand(w)]);
                }
            }
            // 8. Effect speed changed on its own
            else if (patch.effectSpeed !== undefined) {
                if (isEffectMode(lamp.effect)) {
                    commands = this.maybePrependPowerOn(lamp, explicitPowerOn, [
                        buildEffectCommand(lamp.effect, patch.effectSpeed),
                    ]);
                } else {
                    await this.setState(`${lamp.id}.effectSpeed`, patch.effectSpeed, true);
                    if (explicitPowerOn) {
                        commands = [buildPowerCommand(true)];
                    } else {
                        return;
                    }
                }
            }
            // 9. Pure power on
            else if (explicitPowerOn) {
                commands = [buildPowerCommand(true)];
            }

            if (commands.length === 0) {
                return;
            }

            const { status, rssi } = await this.bluez.sendCommands(lamp.mac, commands);
            if (status) {
                await this.applyStatusToStates(lamp, status, rssi);
            } else {
                await this.setState(`${lamp.id}.reachable`, true, true);
            }
        } catch (err) {
            this.log.error(
                `[${lamp.name} / ${lamp.mac}] Failed to apply state update: ${
                    err instanceof Error ? err.message : String(err)
                }`,
            );
            await this.setState(`${lamp.id}.reachable`, false, true);
        }
    }

    private async onStateChange(id: string, state: ioBroker.State | null | undefined): Promise<void> {
        if (!state || state.ack || !this.bluez) {
            return;
        }

        const prefix = `${this.namespace}.`;
        if (!id.startsWith(prefix)) {
            return;
        }
        const rel = id.slice(prefix.length);
        const dotIdx = rel.indexOf('.');
        if (dotIdx <= 0) {
            return;
        }
        const lampId = rel.slice(0, dotIdx);
        const prop = rel.slice(dotIdx + 1);
        const lamp = this.lampsById.get(lampId);
        if (!lamp) {
            return;
        }

        if (prop === 'refresh') {
            await this.pollLamp(lamp);
            await this.setState(`${lamp.id}.refresh`, false, true);
            return;
        }

        const patch: PendingLampPatch = lamp.pendingPatch ?? {};

        switch (prop) {
            case 'power':
                patch.power = Boolean(state.val);
                break;

            case 'hex': {
                const parsed = parseHexColor(String(state.val ?? ''));
                if (!parsed) {
                    this.log.warn(`[${lamp.name}] Ignoring invalid hex color: "${String(state.val)}"`);
                    return;
                }
                patch.hex = parsed;
                break;
            }

            case 'r':
            case 'g':
            case 'b':
                patch[prop] = clampByte(Number(state.val));
                break;

            case 'white':
                patch.white = clampByte(Number(state.val));
                break;

            case 'brightness':
                patch.brightness = clampPercent(Number(state.val), 0, 100);
                break;

            case 'hue':
                patch.hue = normalizeHue(Number(state.val));
                break;

            case 'saturation':
                patch.saturation = clampPercent(Number(state.val), 0, 100);
                break;

            case 'colorMode': {
                const targetMode = String(state.val ?? '').toLowerCase();
                if (targetMode === 'white' || targetMode === 'rgb' || targetMode === 'effect') {
                    patch.colorMode = targetMode;
                } else {
                    this.log.warn(`[${lamp.name}] Unknown colorMode "${targetMode}"`);
                    return;
                }
                break;
            }

            case 'effect': {
                const modeNum = Number(state.val);
                if (modeNum === TRIONES_MODE_STATIC || isEffectMode(modeNum)) {
                    patch.effect = modeNum;
                } else {
                    this.log.warn(`[${lamp.name}] Invalid Triones effect mode: ${String(state.val)}`);
                    return;
                }
                break;
            }

            case 'effectSpeed':
                patch.effectSpeed = clampPercent(Number(state.val), 1, 100);
                break;

            default:
                return;
        }

        lamp.pendingPatch = patch;
        this.scheduleFlush(lamp);
    }

    private async onMessage(obj: ioBroker.Message): Promise<void> {
        if (!obj || !obj.command) {
            return;
        }
        if (obj.command === 'identify') {
            if (!this.bluez) {
                if (obj.callback) {
                    this.sendTo(
                        obj.from,
                        obj.command,
                        { error: 'BlueZ client is not connected. Check D-Bus socket and permissions.' },
                        obj.callback,
                    );
                }
                return;
            }

            try {
                const payload = (obj.message && typeof obj.message === 'object' ? obj.message : {}) as {
                    mac?: string;
                    name?: string;
                };
                const mac = normalizeMac(String(payload.mac ?? ''));
                if (!mac) {
                    if (obj.callback) {
                        this.sendTo(
                            obj.from,
                            obj.command,
                            { error: 'Invalid or missing Bluetooth MAC address in this row.' },
                            obj.callback,
                        );
                    }
                    return;
                }

                const label = (payload.name || '').trim() || mac;
                this.log.info(`Identifying lamp ${label} (${mac})...`);
                const { status, rssi } = await this.bluez.identifyLamp(mac);
                const existingLamp = this.lampsById.get(macToObjectId(mac));
                if (existingLamp) {
                    await this.applyStatusToStates(existingLamp, status, rssi);
                }

                if (obj.callback) {
                    this.sendTo(obj.from, obj.command, { result: `Blinked ${label} (${mac}).` }, obj.callback);
                }
            } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                this.log.error(`Identify lamp failed: ${msg}`);
                if (obj.callback) {
                    this.sendTo(obj.from, obj.command, { error: msg }, obj.callback);
                }
            }
            return;
        }

        if (obj.command === 'scan') {
            if (!this.bluez) {
                if (obj.callback) {
                    this.sendTo(
                        obj.from,
                        obj.command,
                        { error: 'BlueZ client is not connected. Check D-Bus socket and permissions.' },
                        obj.callback,
                    );
                }
                return;
            }

            try {
                const payload = (obj.message && typeof obj.message === 'object' ? obj.message : {}) as {
                    devices?: LampConfig[];
                    scanDurationSec?: number;
                };
                const existingDevices = Array.isArray(payload.devices)
                    ? payload.devices
                    : Array.isArray(this.typedConfig.devices)
                      ? this.typedConfig.devices
                      : [];
                const durationSec = Math.max(
                    3,
                    Math.min(30, Number(payload.scanDurationSec ?? this.typedConfig.scanDurationSec ?? 8)),
                );

                const discovered = await this.bluez.scanForTriones(durationSec * 1000);
                const merged: LampConfig[] = existingDevices.map(d => ({
                    mac: normalizeMac(d.mac || '') || (d.mac || '').trim(),
                    name: d.name || '',
                    enabled: d.enabled !== false,
                }));

                const seenMacs = new Set(merged.map(d => normalizeMac(d.mac)).filter(Boolean));
                let addedCount = 0;
                for (const lamp of discovered) {
                    if (!seenMacs.has(lamp.mac)) {
                        merged.push({
                            mac: lamp.mac,
                            name: lamp.name,
                            enabled: true,
                        });
                        seenMacs.add(lamp.mac);
                        addedCount++;
                    }
                }

                const summary =
                    discovered.length === 0
                        ? 'No Triones lamps found. Make sure they are powered on and not connected to another app.'
                        : `Found ${discovered.length} lamp(s) (${addedCount} new added). Click Save to apply.`;

                if (obj.callback) {
                    this.sendTo(
                        obj.from,
                        obj.command,
                        {
                            native: {
                                devices: merged,
                            },
                            result: summary,
                        },
                        obj.callback,
                    );
                }
            } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                this.log.error(`BLE scan failed: ${msg}`);
                if (obj.callback) {
                    this.sendTo(obj.from, obj.command, { error: msg }, obj.callback);
                }
            }
        }
    }

    private async onUnload(callback: () => void): Promise<void> {
        try {
            if (this.pollTimer) {
                this.clearInterval(this.pollTimer);
                this.pollTimer = undefined;
            }
            for (const lamp of this.lampsById.values()) {
                if (lamp.flushTimer) {
                    this.clearTimeout(lamp.flushTimer);
                    lamp.flushTimer = undefined;
                }
                lamp.pendingPatch = null;
            }
            if (this.bluez) {
                await this.bluez.close();
                this.bluez = null;
            }
            await this.setState('info.connection', false, true);
        } catch (err) {
            this.log.error(`Error during unload: ${err instanceof Error ? err.message : String(err)}`);
        } finally {
            callback();
        }
    }
}

if (require.main !== module) {
    module.exports = (options: Partial<utils.AdapterOptions>) => new TrionesAdapter(options);
} else {
    (() => new TrionesAdapter())();
}
