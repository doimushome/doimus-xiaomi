# doimus-xiaomi

Xiaomi Mi Home and Aqara devices via Mi Cloud API.

## Setup

1. Install via hub: `POST /api/v1/plugins/install` with `"package": "doimushome/doimus-xiaomi", "source": "github", "native": true`
2. Requires a Xiaomi Mi Home account.
3. The plugin signs in with your Xiaomi Mi account; credentials are stored encrypted by your Doimus hub.

## Config

| Field | Type | Description |
|---|---|---|
| `username` | string | Xiaomi account email |
| `password` | string | Xiaomi account password |
| `country` | string | Server region (CN, SG, US, DE) |
| `pollInterval` | int | Poll interval in seconds (default: 120) |

## Devices

Auto-discovers all devices from your Mi Home account. Device type is mapped from model name:

| Model pattern | Doimus type |
|---|---|
| `light`, `lamp`, `bulb` | light |
| `plug`, `switch`, `socket` | switch |
| `vacuum`, `robot` | vacuum |
| `sensor`, `temp`, `humidity` | sensor |
| `lock` | lock |
| `curtain`, `blind` | blind |
| `ac`, `aircon` | air_conditioner |
| `heater` | thermostat |
| `purifier`, `air` | fan |

## License

Released under the [Apache License 2.0](LICENSE.md).
Based on [hass-xiaomi-miot](https://github.com/al-one/hass-xiaomi-miot) (Apache-2.0).
The Doimus name and logo are trademarks and are not licensed under this license.