WebSerial / JavaScript implementation for FNIRSI - DPS-150
=========================================================

<img src="./docs/demo.png">

[![Demo on YouTube](https://img.youtube.com/vi/_RqsPEhD9YM/0.jpg)](https://www.youtube.com/watch?v=_RqsPEhD9YM )

A browser-based control panel for the FNIRSI DPS-150 power supply, built on
the Web Serial API (Chrome / Edge). Zero runtime dependencies — no frameworks,
no CDNs, works fully offline.

https://www.fnirsi.com/products/dps-150

## FNIRSI - DPS-150

The FNIRSI - DPS-150 is a CNC power supply working with USB-PD.

This power supply can be controlled via USB. Officially, however, only software for Windows is provided.

## Features

- Live voltage / current / power meters with CC/CV and protection status
- Set values via numpad dialog, ±steppers, or mouse wheel over the meters
- Oscilloscope-style chart (canvas, min/max decimation) with per-trace
  toggles, adjustable time window, min/avg/max stats, hover readout,
  pause, and PNG export
- Full-resolution sample log (preallocated ring buffer, ~7 h at 20 Hz)
  with CSV export
- 6 device memory groups (view / edit / apply)
- Protection settings: OVP, OCP, OPP, OTP, LVP
- Programmable sequences (JavaScript DSL: `V() I() ON() OFF() SLEEP() times()`)
  evaluated in a sandboxed worker, abortable mid-run
- Device settings: display brightness, volume
- Keyboard shortcuts (Space output toggle, V/C set values, P pause chart)
- Auto-reconnect to a previously authorized device, including replug
- Simulator mode (`?demo` or the overlay link) — full UI without hardware

## Project File Structure

- **dps-150.js** — protocol implementation: packet framing/parsing, checksums,
  and a serialized TX command queue (concurrent UI actions can never collide
  on the serial writer).
- **app.js** — application controller: connection lifecycle, DOM rendering
  (dirty-checked, rAF-batched), dialogs, tabs, shortcuts, persistence.
- **chart.js** — canvas strip chart with min/max decimation and three
  independent axes.
- **ring-buffer.js** — fixed-capacity typed-array sample store (zero
  allocation per sample).
- **program.js** — DSL compilation (sandboxed worker) and abortable runner.
- **demo.js** — simulated DPS-150 behind the SerialPort interface.
- **utils.js** — helpers (sleep, sandboxed evaluation, formatting, CSV).
- **index.html / styles.css** — markup and theme.

Everything runs on the main thread: serial I/O is asynchronous stream reading,
and all rendering is decimated + rAF-throttled, so no worker plumbing is
needed. The only workers are throwaway sandboxes for program evaluation.

## Getting Started

To run this project locally, simply start a static file server in the project root. For example, using [serve](https://www.npmjs.com/package/serve):

```sh
npx serve .
```

Then open the displayed local URL in Google Chrome. Without a device attached,
append `?demo` to try the simulator.

## Tests

```sh
npm test              # all projects
npm run test:node     # protocol / parser / ring buffer (no browser needed)
npm run test:browser  # sandbox evaluation tests (needs `npx playwright install chromium`)
```

## Protocol

*All of this is speculative and not accurate.*

The protocol is via serial communication. The command has the following format for both input and output.


| byte | description |
|------|-------------|
|    0 | start byte 0xf1 (out) or 0xf0 (in) |
|    1 | command |
|    2 | type |
|    3 | length of data |
|  4-n | data |
|    n | checksum |

all `float` value is in little-endian format.

### Command

| byte | decimal | description |
|------|---------|-------------|
| 0xa1 |     161 | get value   |
| 0xb0 |     176 | ?           |
| 0xb1 |     177 | set value |
| 0xc0 |     192 | ? |
| 0xc1 |     193 | connection? |


### Calculation of the checksum

```
checksum = (bytes[2] + bytes[3] ... bytes[n-1]) % 256
```
