import * as fs from 'node:fs';
import type { MessageBus, ProxyInterface } from '@jellybrick/dbus-next';
import { Variant, sessionBus } from '@jellybrick/dbus-next';
import type { TrionesStatus } from '../protocol/triones';
import {
    TRIONES_NOTIFY_CHAR_UUID,
    TRIONES_WRITE_CHAR_UUID,
    TRIONES_WRITE_SERVICE_UUID,
    buildPowerCommand,
    buildStatusQueryCommand,
    isTrionesDeviceName,
    normalizeMac,
    parseStatusNotification,
} from '../protocol/triones';

const BLUEZ_SERVICE = 'org.bluez';
const DBUS_OBJECT_MANAGER_IFACE = 'org.freedesktop.DBus.ObjectManager';
const DBUS_PROPERTIES_IFACE = 'org.freedesktop.DBus.Properties';
const BLUEZ_ADAPTER_IFACE = 'org.bluez.Adapter1';
const BLUEZ_DEVICE_IFACE = 'org.bluez.Device1';
const BLUEZ_GATT_CHAR_IFACE = 'org.bluez.GattCharacteristic1';

export interface LoggerLike {
    debug(msg: string): void;
    info(msg: string): void;
    warn(msg: string): void;
    error(msg: string): void;
}

export type TimerLike = Pick<ioBroker.Adapter, 'setTimeout' | 'clearTimeout' | 'delay'>;

export interface BluezClientOptions {
    dbusSocketPath: string;
    hciInterface: string;
    connectTimeoutMs: number;
    scanDurationMs: number;
    idleDisconnectMs: number;
    retryCount: number;
    logger: LoggerLike;
    adapter: TimerLike;
}

export interface DiscoveredLamp {
    mac: string;
    name: string;
    rssi: number | null;
}

export interface CommandResult {
    status: TrionesStatus | null;
    rssi: number | null;
}

type ManagedObjects = Record<string, Record<string, Record<string, Variant>>>;
type PropertiesChangedListener = (...args: unknown[]) => void;

interface ObjectManagerInterface extends ProxyInterface {
    GetManagedObjects(): Promise<ManagedObjects>;
}

interface PropertiesInterface extends ProxyInterface {
    Get(iface: string, prop: string): Promise<Variant>;
    Set(iface: string, prop: string, value: Variant): Promise<void>;
}

interface BluezAdapterInterface extends ProxyInterface {
    StartDiscovery(): Promise<void>;
    StopDiscovery(): Promise<void>;
    SetDiscoveryFilter(filter: Record<string, Variant>): Promise<void>;
}

interface BluezDeviceInterface extends ProxyInterface {
    Connect(): Promise<void>;
    Disconnect(): Promise<void>;
}

interface BluezGattCharInterface extends ProxyInterface {
    StartNotify(): Promise<void>;
    StopNotify(): Promise<void>;
    WriteValue(value: number[], options: Record<string, Variant>): Promise<void>;
}

interface ActiveDeviceSession {
    mac: string;
    devicePath: string;
    deviceIface: BluezDeviceInterface;
    deviceProps: PropertiesInterface;
    writeCharIface: BluezGattCharInterface;
    notifyCharIface: BluezGattCharInterface;
    notifyProps: PropertiesInterface;
    onNotifyPropsChanged: PropertiesChangedListener;
    onDevicePropsChanged: PropertiesChangedListener;
    statusWaiters: Array<(status: TrionesStatus) => void>;
    idleTimer: ioBroker.Timeout | undefined;
    onExternalDisconnect: () => void;
}

function macToBluezPath(adapterPath: string, mac: string): string {
    return `${adapterPath}/dev_${mac.replace(/:/g, '_')}`;
}

function unwrapVariant<T>(value: unknown): T | undefined {
    if (value instanceof Variant) {
        return value.value as T;
    }
    return value as T | undefined;
}

export class BluezClient {
    private readonly options: BluezClientOptions;
    private readonly adapterPath: string;
    private bus: MessageBus | null = null;
    private objectManager: ObjectManagerInterface | null = null;
    private adapterIface: BluezAdapterInterface | null = null;
    private adapterProps: PropertiesInterface | null = null;

    private readonly sessions = new Map<string, ActiveDeviceSession>();
    private readonly deviceQueues = new Map<string, Promise<unknown>>();
    private readonly lastRssiByMac = new Map<string, number>();
    private adapterOpQueue: Promise<unknown> = Promise.resolve();
    private closed = false;

    constructor(options: BluezClientOptions) {
        this.options = options;
        this.adapterPath = `/org/bluez/${options.hciInterface}`;
    }

    private withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
        return new Promise<T>((resolve, reject) => {
            const timer = this.options.adapter.setTimeout(
                () => reject(new Error(`${label} timed out after ${ms}ms`)),
                ms,
            );
            promise.then(
                value => {
                    this.options.adapter.clearTimeout(timer);
                    resolve(value);
                },
                err => {
                    this.options.adapter.clearTimeout(timer);
                    reject(err instanceof Error ? err : new Error(String(err)));
                },
            );
        });
    }

    public async init(): Promise<void> {
        const socketPath = this.resolveSocketPath(this.options.dbusSocketPath);
        this.options.logger.info(`Connecting to BlueZ via D-Bus socket: ${socketPath} (${this.adapterPath})`);

        const bus = sessionBus({ busAddress: `unix:path=${socketPath}` });
        (bus as NodeJS.EventEmitter).on('error', (err: unknown) => {
            if (!this.closed) {
                this.options.logger.error(
                    `D-Bus connection error: ${err instanceof Error ? err.message : String(err)}`,
                );
            }
        });
        this.bus = bus;

        const rootProxy = await this.withTimeout(bus.getProxyObject(BLUEZ_SERVICE, '/'), 8000, 'BlueZ root proxy');
        this.objectManager = rootProxy.getInterface<ObjectManagerInterface>(DBUS_OBJECT_MANAGER_IFACE);

        const adapterProxy = await this.withTimeout(
            bus.getProxyObject(BLUEZ_SERVICE, this.adapterPath),
            8000,
            `BlueZ adapter ${this.adapterPath}`,
        );
        this.adapterIface = adapterProxy.getInterface<BluezAdapterInterface>(BLUEZ_ADAPTER_IFACE);
        this.adapterProps = adapterProxy.getInterface<PropertiesInterface>(DBUS_PROPERTIES_IFACE);

        const poweredVariant = await this.adapterProps.Get(BLUEZ_ADAPTER_IFACE, 'Powered');
        const powered = unwrapVariant<boolean>(poweredVariant);
        if (!powered) {
            this.options.logger.info(`Bluetooth adapter ${this.options.hciInterface} is powered off; powering on...`);
            await this.adapterProps.Set(BLUEZ_ADAPTER_IFACE, 'Powered', new Variant('b', true));
        }

        const addressVariant = await this.adapterProps.Get(BLUEZ_ADAPTER_IFACE, 'Address');
        const adapterMac = unwrapVariant<string>(addressVariant) ?? 'unknown';
        this.options.logger.info(`BlueZ adapter ${this.options.hciInterface} ready (${adapterMac})`);
    }

    private resolveSocketPath(configured: string): string {
        const trimmed = configured.trim();
        if (trimmed && fs.existsSync(trimmed)) {
            return trimmed;
        }
        const candidates = [
            '/run/host-dbus/system_bus_socket',
            '/run/dbus/system_bus_socket',
            '/var/run/dbus/system_bus_socket',
        ];
        for (const candidate of candidates) {
            if (fs.existsSync(candidate)) {
                if (trimmed && trimmed !== candidate) {
                    this.options.logger.warn(
                        `Configured D-Bus socket "${trimmed}" not found; using "${candidate}" instead.`,
                    );
                }
                return candidate;
            }
        }
        throw new Error(
            `D-Bus socket not found at "${trimmed || '/run/host-dbus/system_bus_socket'}". ` +
                `Ensure BlueZ is running on the host and /run/dbus/system_bus_socket is mounted into the container.`,
        );
    }

    private enqueueAdapterOp<T>(fn: () => Promise<T>): Promise<T> {
        const next = this.adapterOpQueue.then(fn, fn);
        this.adapterOpQueue = next.catch(() => undefined);
        return next;
    }

    private enqueueDeviceOp<T>(mac: string, fn: () => Promise<T>): Promise<T> {
        const prev = this.deviceQueues.get(mac) ?? Promise.resolve();
        const next = prev.then(fn, fn);
        this.deviceQueues.set(
            mac,
            next.catch(() => undefined),
        );
        return next;
    }

    private async getManagedObjects(): Promise<ManagedObjects> {
        if (!this.objectManager) {
            throw new Error('BlueZ client not initialized');
        }
        return await this.objectManager.GetManagedObjects();
    }

    private async stopDiscoverySafe(): Promise<void> {
        if (!this.adapterIface || !this.adapterProps) {
            return;
        }
        try {
            const discovering = unwrapVariant<boolean>(await this.adapterProps.Get(BLUEZ_ADAPTER_IFACE, 'Discovering'));
            if (discovering) {
                await this.adapterIface.StopDiscovery();
                await this.options.adapter.delay(200);
            }
        } catch (err) {
            this.options.logger.debug(`StopDiscovery ignored: ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    private async startLeDiscovery(): Promise<void> {
        if (!this.adapterIface) {
            throw new Error('BlueZ adapter not initialized');
        }
        await this.stopDiscoverySafe();
        try {
            await this.adapterIface.SetDiscoveryFilter({
                Transport: new Variant('s', 'le'),
            });
        } catch (err) {
            this.options.logger.debug(
                `SetDiscoveryFilter ignored: ${err instanceof Error ? err.message : String(err)}`,
            );
        }
        await this.adapterIface.StartDiscovery();
    }

    public async scanForTriones(durationMs?: number): Promise<DiscoveredLamp[]> {
        const scanMs = durationMs ?? this.options.scanDurationMs;
        return this.enqueueAdapterOp(async () => {
            this.options.logger.info(`Scanning for Triones BLE lamps for ${Math.round(scanMs / 1000)}s...`);
            await this.startLeDiscovery();
            try {
                await this.options.adapter.delay(scanMs);
                const objects = await this.getManagedObjects();
                const found: DiscoveredLamp[] = [];
                const prefix = `${this.adapterPath}/dev_`;

                for (const [path, ifaces] of Object.entries(objects)) {
                    if (!path.startsWith(prefix)) {
                        continue;
                    }
                    const dev = ifaces[BLUEZ_DEVICE_IFACE];
                    if (!dev) {
                        continue;
                    }
                    const rawAddr = unwrapVariant<string>(dev.Address);
                    const mac = rawAddr ? normalizeMac(rawAddr) : null;
                    if (!mac) {
                        continue;
                    }
                    const name = unwrapVariant<string>(dev.Name) ?? unwrapVariant<string>(dev.Alias) ?? '';
                    const uuids = (unwrapVariant<string[]>(dev.UUIDs) ?? []).map(u => u.toLowerCase());
                    const rssi = this.recordRssiFromProps(mac, dev);

                    if (isTrionesDeviceName(name) || uuids.includes(TRIONES_WRITE_SERVICE_UUID)) {
                        found.push({
                            mac,
                            name: name || `Triones-${mac.replace(/:/g, '')}`,
                            rssi,
                        });
                    }
                }

                found.sort((a, b) => (b.rssi ?? -999) - (a.rssi ?? -999));
                this.options.logger.info(`BLE scan finished: found ${found.length} Triones lamp(s)`);
                return found;
            } finally {
                await this.stopDiscoverySafe();
            }
        });
    }

    private recordRssiFromProps(mac: string, devProps?: Record<string, Variant>): number | null {
        const rssi = unwrapVariant<number>(devProps?.RSSI);
        if (typeof rssi === 'number' && Number.isFinite(rssi)) {
            this.lastRssiByMac.set(mac, rssi);
            return rssi;
        }
        return null;
    }

    /**
     * Run a brief LE discovery pass to populate BlueZ's device cache and capture fresh RSSI
     * readings for disconnected lamps. Stops early as soon as all target MACs have been seen.
     */
    public async refreshAdvertisements(macs: string[], maxDurationMs?: number): Promise<Map<string, number>> {
        const result = new Map<string, number>();
        const targets = macs.filter(mac => !this.sessions.has(mac));
        if (targets.length === 0 || this.closed) {
            return result;
        }

        const scanMs = maxDurationMs ?? Math.min(this.options.scanDurationMs, 5000);
        return this.enqueueAdapterOp(async () => {
            const pending = new Set(targets);
            this.options.logger.debug(
                `Refreshing BLE advertisements for ${targets.length} lamp(s) (max ${Math.round(scanMs / 1000)}s)...`,
            );
            await this.startLeDiscovery();
            const deadline = Date.now() + scanMs;
            try {
                while (pending.size > 0 && Date.now() < deadline && !this.closed) {
                    await this.options.adapter.delay(400);
                    const objects = await this.getManagedObjects();
                    for (const mac of Array.from(pending)) {
                        const path = macToBluezPath(this.adapterPath, mac);
                        const dev = objects[path]?.[BLUEZ_DEVICE_IFACE];
                        if (!dev) {
                            continue;
                        }
                        const rssi = this.recordRssiFromProps(mac, dev);
                        if (rssi !== null) {
                            result.set(mac, rssi);
                            pending.delete(mac);
                        }
                    }
                }
            } finally {
                await this.stopDiscoverySafe();
            }
            return result;
        });
    }

    private async ensureDeviceDiscovered(mac: string): Promise<string> {
        const expectedPath = macToBluezPath(this.adapterPath, mac);
        const objects = await this.getManagedObjects();
        if (objects[expectedPath]?.[BLUEZ_DEVICE_IFACE]) {
            this.recordRssiFromProps(mac, objects[expectedPath][BLUEZ_DEVICE_IFACE]);
            return expectedPath;
        }

        return this.enqueueAdapterOp(async () => {
            const recheck = await this.getManagedObjects();
            if (recheck[expectedPath]?.[BLUEZ_DEVICE_IFACE]) {
                this.recordRssiFromProps(mac, recheck[expectedPath][BLUEZ_DEVICE_IFACE]);
                return expectedPath;
            }

            this.options.logger.debug(`Device ${mac} not in BlueZ cache; running short LE discovery...`);
            await this.startLeDiscovery();
            const deadline = Date.now() + this.options.scanDurationMs;
            try {
                while (Date.now() < deadline && !this.closed) {
                    await this.options.adapter.delay(500);
                    const current = await this.getManagedObjects();
                    if (current[expectedPath]?.[BLUEZ_DEVICE_IFACE]) {
                        this.recordRssiFromProps(mac, current[expectedPath][BLUEZ_DEVICE_IFACE]);
                        this.options.logger.debug(`Discovered ${mac} in BlueZ cache`);
                        return expectedPath;
                    }
                }
                throw new Error(`Lamp ${mac} not found during BLE scan (out of range or powered off)`);
            } finally {
                await this.stopDiscoverySafe();
            }
        });
    }

    private async waitForServicesResolved(deviceProps: PropertiesInterface, timeoutMs: number): Promise<void> {
        const already = unwrapVariant<boolean>(await deviceProps.Get(BLUEZ_DEVICE_IFACE, 'ServicesResolved'));
        if (already) {
            return;
        }

        await new Promise<void>((resolve, reject) => {
            let timer: ioBroker.Timeout | undefined;

            const handler: PropertiesChangedListener = (iface, rawChanged): void => {
                if (iface !== BLUEZ_DEVICE_IFACE || !rawChanged || typeof rawChanged !== 'object') {
                    return;
                }
                const changed = rawChanged as Record<string, Variant>;
                if (changed.ServicesResolved && unwrapVariant<boolean>(changed.ServicesResolved)) {
                    this.options.adapter.clearTimeout(timer);
                    timer = undefined;
                    deviceProps.off('PropertiesChanged', handler);
                    resolve();
                } else if (changed.Connected && unwrapVariant<boolean>(changed.Connected) === false) {
                    this.options.adapter.clearTimeout(timer);
                    timer = undefined;
                    deviceProps.off('PropertiesChanged', handler);
                    reject(new Error('Device disconnected before GATT services were resolved'));
                }
            };

            timer = this.options.adapter.setTimeout(() => {
                deviceProps.off('PropertiesChanged', handler);
                reject(new Error(`GATT services were not resolved within ${timeoutMs}ms`));
            }, timeoutMs);

            deviceProps.on('PropertiesChanged', handler);
        });
    }

    private async findCharacteristics(devicePath: string): Promise<{ writePath: string; notifyPath: string }> {
        const objects = await this.getManagedObjects();
        const prefix = `${devicePath}/`;
        let writePath: string | null = null;
        let notifyPath: string | null = null;

        for (const [path, ifaces] of Object.entries(objects)) {
            if (!path.startsWith(prefix)) {
                continue;
            }
            const ch = ifaces[BLUEZ_GATT_CHAR_IFACE];
            if (!ch) {
                continue;
            }
            const uuid = (unwrapVariant<string>(ch.UUID) ?? '').toLowerCase();
            if (uuid === TRIONES_WRITE_CHAR_UUID) {
                writePath = path;
            } else if (uuid === TRIONES_NOTIFY_CHAR_UUID) {
                notifyPath = path;
            }
        }

        if (!writePath || !notifyPath) {
            throw new Error(`Expected Triones GATT characteristics (0xFFD9 / 0xFFD4) not found on ${devicePath}`);
        }
        return { writePath, notifyPath };
    }

    private async openSession(mac: string): Promise<ActiveDeviceSession> {
        const existing = this.sessions.get(mac);
        if (existing) {
            try {
                const connected = unwrapVariant<boolean>(
                    await existing.deviceProps.Get(BLUEZ_DEVICE_IFACE, 'Connected'),
                );
                if (connected) {
                    this.resetIdleTimer(existing);
                    return existing;
                }
            } catch {
                // Fall through and recreate session.
            }
            await this.teardownSession(mac, false);
        }

        if (!this.bus) {
            throw new Error('BlueZ client not initialized');
        }

        const devicePath = await this.ensureDeviceDiscovered(mac);

        // Serialize Connect through adapterOpQueue so discovery never overlaps with Connect.
        const { deviceIface, deviceProps } = await this.enqueueAdapterOp(async () => {
            await this.stopDiscoverySafe();
            const devProxy = await this.bus!.getProxyObject(BLUEZ_SERVICE, devicePath);
            const iface = devProxy.getInterface<BluezDeviceInterface>(BLUEZ_DEVICE_IFACE);
            const props = devProxy.getInterface<PropertiesInterface>(DBUS_PROPERTIES_IFACE);

            const isConnected = unwrapVariant<boolean>(await props.Get(BLUEZ_DEVICE_IFACE, 'Connected'));
            if (!isConnected) {
                this.options.logger.debug(`Connecting to ${mac}...`);
                await this.withTimeout(iface.Connect(), this.options.connectTimeoutMs, `Connect ${mac}`);
            }
            await this.waitForServicesResolved(props, this.options.connectTimeoutMs);
            return { deviceIface: iface, deviceProps: props };
        });

        const { writePath, notifyPath } = await this.findCharacteristics(devicePath);
        const writeProxy = await this.bus.getProxyObject(BLUEZ_SERVICE, writePath);
        const notifyProxy = await this.bus.getProxyObject(BLUEZ_SERVICE, notifyPath);

        const writeCharIface = writeProxy.getInterface<BluezGattCharInterface>(BLUEZ_GATT_CHAR_IFACE);
        const notifyCharIface = notifyProxy.getInterface<BluezGattCharInterface>(BLUEZ_GATT_CHAR_IFACE);
        const notifyProps = notifyProxy.getInterface<PropertiesInterface>(DBUS_PROPERTIES_IFACE);

        const session: ActiveDeviceSession = {
            mac,
            devicePath,
            deviceIface,
            deviceProps,
            writeCharIface,
            notifyCharIface,
            notifyProps,
            onNotifyPropsChanged: () => undefined,
            onDevicePropsChanged: () => undefined,
            statusWaiters: [],
            idleTimer: undefined,
            onExternalDisconnect: () => {
                void this.teardownSession(mac, false);
            },
        };

        session.onNotifyPropsChanged = (iface, rawChanged): void => {
            if (iface !== BLUEZ_GATT_CHAR_IFACE || !rawChanged || typeof rawChanged !== 'object') {
                return;
            }
            const changed = rawChanged as Record<string, Variant>;
            if (!changed.Value) {
                return;
            }
            const rawValue = unwrapVariant<Buffer | number[]>(changed.Value);
            if (!rawValue) {
                return;
            }
            const bytes = Buffer.isBuffer(rawValue) ? rawValue : Buffer.from(rawValue);
            this.options.logger.debug(`[${mac}] Notify 0xFFD4: ${bytes.toString('hex')}`);
            const parsed = parseStatusNotification(bytes);
            if (parsed) {
                const waiters = session.statusWaiters.splice(0, session.statusWaiters.length);
                for (const resolve of waiters) {
                    resolve(parsed);
                }
            }
        };

        session.onDevicePropsChanged = (iface, rawChanged): void => {
            if (iface !== BLUEZ_DEVICE_IFACE || !rawChanged || typeof rawChanged !== 'object') {
                return;
            }
            const changed = rawChanged as Record<string, Variant>;
            if (changed.RSSI) {
                this.recordRssiFromProps(mac, changed);
            }
            if (changed.Connected && unwrapVariant<boolean>(changed.Connected) === false) {
                this.options.logger.debug(`[${mac}] Device disconnected`);
                session.onExternalDisconnect();
            }
        };

        notifyProps.on('PropertiesChanged', session.onNotifyPropsChanged);
        deviceProps.on('PropertiesChanged', session.onDevicePropsChanged);

        try {
            const notifying = unwrapVariant<boolean>(await notifyProps.Get(BLUEZ_GATT_CHAR_IFACE, 'Notifying'));
            if (!notifying) {
                await this.withTimeout(notifyCharIface.StartNotify(), 5000, `StartNotify ${mac}`);
            }
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (!msg.toLowerCase().includes('already notifying')) {
                notifyProps.off('PropertiesChanged', session.onNotifyPropsChanged);
                deviceProps.off('PropertiesChanged', session.onDevicePropsChanged);
                throw err;
            }
        }

        this.sessions.set(mac, session);
        this.resetIdleTimer(session);
        return session;
    }

    private resetIdleTimer(session: ActiveDeviceSession): void {
        if (session.idleTimer) {
            this.options.adapter.clearTimeout(session.idleTimer);
            session.idleTimer = undefined;
        }
        if (this.options.idleDisconnectMs > 0) {
            session.idleTimer = this.options.adapter.setTimeout(() => {
                this.options.logger.debug(`[${session.mac}] Idle timeout reached; disconnecting`);
                void this.enqueueDeviceOp(session.mac, () => this.teardownSession(session.mac, true));
            }, this.options.idleDisconnectMs);
        }
    }

    private async teardownSession(mac: string, disconnectBle: boolean): Promise<void> {
        const session = this.sessions.get(mac);
        if (!session) {
            return;
        }
        this.sessions.delete(mac);

        if (session.idleTimer) {
            this.options.adapter.clearTimeout(session.idleTimer);
            session.idleTimer = undefined;
        }
        session.notifyProps.off('PropertiesChanged', session.onNotifyPropsChanged);
        session.deviceProps.off('PropertiesChanged', session.onDevicePropsChanged);

        if (disconnectBle) {
            try {
                await this.withTimeout(session.notifyCharIface.StopNotify(), 2000, `StopNotify ${mac}`);
            } catch {
                // Ignore if already disconnected.
            }
            try {
                await this.withTimeout(session.deviceIface.Disconnect(), 5000, `Disconnect ${mac}`);
            } catch (err) {
                this.options.logger.debug(
                    `[${mac}] Disconnect ignored: ${err instanceof Error ? err.message : String(err)}`,
                );
            }
        }
    }

    private async writeCharacteristic(
        session: ActiveDeviceSession,
        payload: Buffer,
        withResponse: boolean,
    ): Promise<void> {
        const data = Array.from(payload);
        const writeType = withResponse ? 'request' : 'command';
        this.options.logger.debug(`[${session.mac}] Write 0xFFD9 (${writeType}): ${payload.toString('hex')}`);
        try {
            await this.withTimeout(
                session.writeCharIface.WriteValue(data, { type: new Variant('s', writeType) }),
                5000,
                `WriteValue ${session.mac}`,
            );
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (withResponse && msg.includes('NotSupported')) {
                this.options.logger.debug(`[${session.mac}] Write-with-response unsupported; falling back to command`);
                await this.withTimeout(
                    session.writeCharIface.WriteValue(data, { type: new Variant('s', 'command') }),
                    5000,
                    `WriteValue fallback ${session.mac}`,
                );
                await this.options.adapter.delay(150);
                return;
            }
            throw err;
        }
    }

    private async readStatusFromSession(session: ActiveDeviceSession): Promise<TrionesStatus | null> {
        const statusPromise = new Promise<TrionesStatus>((resolve, reject) => {
            let timer: ioBroker.Timeout | undefined;

            const onStatus = (status: TrionesStatus): void => {
                this.options.adapter.clearTimeout(timer);
                timer = undefined;
                resolve(status);
            };

            timer = this.options.adapter.setTimeout(() => {
                const idx = session.statusWaiters.indexOf(onStatus);
                if (idx >= 0) {
                    session.statusWaiters.splice(idx, 1);
                }
                reject(new Error('Status notification timed out'));
            }, 2500);

            session.statusWaiters.push(onStatus);
        });

        await this.writeCharacteristic(session, buildStatusQueryCommand(), false);
        try {
            return await statusPromise;
        } catch (err) {
            this.options.logger.debug(
                `[${session.mac}] Status readback timeout: ${err instanceof Error ? err.message : String(err)}`,
            );
            return null;
        }
    }

    private async readRssiFromSession(session: ActiveDeviceSession): Promise<number | null> {
        try {
            const rssi = unwrapVariant<number>(await session.deviceProps.Get(BLUEZ_DEVICE_IFACE, 'RSSI'));
            if (typeof rssi === 'number' && Number.isFinite(rssi)) {
                this.lastRssiByMac.set(session.mac, rssi);
                return rssi;
            }
        } catch {
            // BlueZ removes the RSSI property once discovery stops or the device connects;
            // fall back to the most recently observed advertisement RSSI.
        }
        return this.lastRssiByMac.get(session.mac) ?? null;
    }

    private async executeWithRetry<T>(
        mac: string,
        actionName: string,
        fn: (session: ActiveDeviceSession) => Promise<T>,
    ): Promise<T> {
        const attempts = Math.max(1, this.options.retryCount + 1);
        let lastError: unknown;

        for (let attempt = 1; attempt <= attempts; attempt++) {
            try {
                const session = await this.openSession(mac);
                const result = await fn(session);
                this.resetIdleTimer(session);
                return result;
            } catch (err) {
                lastError = err;
                const msg = err instanceof Error ? err.message : String(err);
                this.options.logger.warn(`[${mac}] ${actionName} failed (attempt ${attempt}/${attempts}): ${msg}`);
                await this.teardownSession(mac, true);
                if (attempt < attempts && !this.closed) {
                    await this.options.adapter.delay(450);
                }
            }
        }
        throw lastError instanceof Error ? lastError : new Error(String(lastError));
    }

    /**
     * Send one or more Triones command frames sequentially (Write With Response)
     * and read back the lamp's live status via 0xFFD4 notification.
     */
    public async sendCommands(mac: string, commands: Buffer[]): Promise<CommandResult> {
        return this.enqueueDeviceOp(mac, () =>
            this.executeWithRetry(mac, 'sendCommands', async session => {
                for (let i = 0; i < commands.length; i++) {
                    await this.writeCharacteristic(session, commands[i], true);
                    if (i < commands.length - 1) {
                        await this.options.adapter.delay(120);
                    }
                }
                await this.options.adapter.delay(120);
                const status = await this.readStatusFromSession(session);
                const rssi = await this.readRssiFromSession(session);
                return { status, rssi };
            }),
        );
    }

    public async queryStatus(mac: string): Promise<CommandResult> {
        return this.enqueueDeviceOp(mac, () =>
            this.executeWithRetry(mac, 'queryStatus', async session => {
                const status = await this.readStatusFromSession(session);
                const rssi = await this.readRssiFromSession(session);
                return { status, rssi };
            }),
        );
    }

    /**
     * Blink a lamp twice to visually identify it and restore its previous on/off state.
     */
    public async identifyLamp(mac: string): Promise<CommandResult> {
        return this.enqueueDeviceOp(mac, () =>
            this.executeWithRetry(mac, 'identifyLamp', async session => {
                const initial = await this.readStatusFromSession(session);
                const startedOn = initial?.power ?? false;
                const sequence = startedOn ? [false, true, false, true] : [true, false, true, false];

                for (let i = 0; i < sequence.length; i++) {
                    await this.writeCharacteristic(session, buildPowerCommand(sequence[i]), true);
                    if (i < sequence.length - 1) {
                        await this.options.adapter.delay(350);
                    }
                }
                await this.options.adapter.delay(120);
                const status = await this.readStatusFromSession(session);
                const rssi = await this.readRssiFromSession(session);
                return { status, rssi };
            }),
        );
    }

    public async close(): Promise<void> {
        this.closed = true;
        const macs = Array.from(this.sessions.keys());
        for (const mac of macs) {
            await this.teardownSession(mac, true);
        }
        await this.stopDiscoverySafe();
        if (this.bus) {
            try {
                this.bus.disconnect();
            } catch {
                // Ignore disconnect errors on shutdown.
            }
            this.bus = null;
        }
    }
}
