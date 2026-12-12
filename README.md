# ioBroker.triones

Native ioBroker adapter for **Triones / HappyLighting** Bluetooth Low Energy (BLE) RGB/RGBW LED lamps, communicating directly with Linux **BlueZ over D-Bus** (pure JavaScript via `@jellybrick/dbus-next`, zero native C++ addons).

## Features
* Full bidirectional control: Power, RGB (`hex`, `r`, `g`, `b`), HSV (`hue`, `saturation`, `brightness` — native HomeKit / `yahka` support), dedicated White channel (`white`), `colorMode` (`white` / `rgb` / `effect`), and all 20 built-in Triones effects + speed.
* Automatic 80 ms command coalescing so simultaneous HomeKit (`yahka`) / scene updates (`power` + `hue` + `saturation` + `brightness`) are merged into a single flicker-free BLE write.
* Smart RGBW white-channel switching: picking white (`saturation <= 5%`) via HSV/HomeKit uses the lamp's dedicated White LED channel.
* Reliable BLE writes using **Write With Response** (`0xFFD9`) and live status readback (`0xFFD4`) before acknowledging states.
* App-friendly configurable idle disconnect (so the HappyLighting app still works when ioBroker isn't actively sending commands).
* Built-in BLE lamp scanner right inside the ioBroker Admin UI.
* Works cleanly inside Docker (`buanet/iobroker`) alongside `AVAHI=true` without `privileged: true`.

## Installation

### From npm
Inside your ioBroker directory (or Docker container):
```bash
cd /opt/iobroker
npm install iobroker.triones
iobroker add triones
```

Or install `iobroker.triones` via the ioBroker Admin UI (**Adapters** -> **Install from custom URL** -> **npm** -> `iobroker.triones`).

## HomeKit (`yahka`) Mapping
Add a `Lightbulb` service in `yahka` and map the 4 characteristics directly (no JS conversion scripts needed):

| HomeKit Characteristic | ioBroker State | Range |
|---|---|---|
| `On` | `triones.0.<id>.power` | `boolean` |
| `Brightness` | `triones.0.<id>.brightness` | `0–100` |
| `Hue` | `triones.0.<id>.hue` | `0–360` |
| `Saturation` | `triones.0.<id>.saturation` | `0–100` |

## Linux Host & Docker Setup

### 1. Install BlueZ on the Linux host
```bash
sudo apt update && sudo apt install -y bluez
sudo systemctl enable --now bluetooth
```

### 2. Allow ioBroker's UID (default `1000`) to access BlueZ over D-Bus
Create `/etc/dbus-1/system.d/bluez-iobroker.conf` on the host (replace `iobroker` with the host username for UID `1000` if different):

```xml
<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-BUS Bus Configuration 1.0//EN"
 "http://www.freedesktop.org/standards/dbus/busconfig.dtd">
<busconfig>
  <policy user="iobroker">
    <allow send_destination="org.bluez"/>
    <allow send_interface="org.bluez.Adapter1"/>
    <allow send_interface="org.bluez.Device1"/>
    <allow send_interface="org.bluez.GattCharacteristic1"/>
    <allow send_interface="org.bluez.GattDescriptor1"/>
    <allow send_interface="org.freedesktop.DBus.ObjectManager"/>
    <allow send_interface="org.freedesktop.DBus.Properties"/>
  </policy>
</busconfig>
```

Reload D-Bus on the host:
```bash
sudo systemctl reload dbus
```

### 3. Mount the host D-Bus socket in `docker-compose.yml`
If `AVAHI=true` is enabled in `buanet/iobroker`, mount the host socket to `/run/host-dbus/system_bus_socket` so it does not collide with the container's internal `dbus-daemon`:

```yaml
services:
  iobroker:
    image: buanet/iobroker:latest
    volumes:
      - ./data:/opt/iobroker
      - /run/dbus/system_bus_socket:/run/host-dbus/system_bus_socket
    security_opt:
      - apparmor:unconfined
```

*(On Debian/Ubuntu hosts with AppArmor enabled, `security_opt: [apparmor:unconfined]` is required so the container can talk to the host's `dbus-daemon` without needing `privileged: true` or extra capabilities.)*

## Build & Package
```bash
npm install
npm test
npm run pack:tgz
```

## Changelog

### 0.1.0
* Initial release with BlueZ D-Bus BLE control, RGBW + effect support, status readback, and Admin UI discovery.

## License
MIT License

Copyright (c) 2026 Alexander Sajzew <iobroker@5px.eu>
