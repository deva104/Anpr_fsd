// Pretends to be a number-plate camera posting to the generic-http adapter, so the camera
// input path can be tested without hardware.
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { parseArgs } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';

const USAGE = `Usage:
  node tools/fake-camera.js <url> <PLATE> [confidence] [options]
  node tools/fake-camera.js <url> --burst N [options]

  <url>   http://localhost:3000/ingest/http/<token>
          or http://localhost:3000/ingest/http together with --key <token>

Options:
  --image <file>        attach a full-scene JPEG/PNG (sent as multipart)
  --plate-image <file>  attach a plate-crop JPEG/PNG
  --base64              send images as base64 JSON fields instead of multipart
  --burst <N>           send N random plates, 300 ms apart
  --key <token>         send the token in the X-Device-Key header
  --event-id <id>       camera event id (default: a new random id per read;
                        repeat the same id to see a "duplicate" reply)
  --direction <IN|OUT>  override the device's direction
  --no-time             do not send capturedAt
  --heartbeat           send a heartbeat instead of a read
  -h, --help            show this text`;

const BURST_GAP_MS = 300;

// Plates from the seed data, so a burst mixes known and unknown vehicles.
const KNOWN_PLATES = ['KA05MG1909', 'MH12AB1234', 'MH14XY7777', 'MH12CD5678', 'MH12PQ4321', 'KA03NB2468', '22BH6543C'];
const STATES = ['MH', 'KA', 'GJ', 'DL', 'TN', 'KL', 'TS', 'GA'];
const LETTERS = 'ABCDEFGHJKLMNPRSTUVWXYZ';

const pick = (list) => list[Math.floor(Math.random() * list.length)];
const digits = (count) => Array.from({ length: count }, () => Math.floor(Math.random() * 10)).join('');

function randomPlate() {
  if (Math.random() < 0.5) return pick(KNOWN_PLATES);
  return `${pick(STATES)}${digits(2)}${pick(LETTERS)}${pick(LETTERS)}${digits(4)}`;
}

function fail(message) {
  console.error(`${message}\n\n${USAGE}`);
  process.exit(2);
}

function readOptions() {
  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: {
        image: { type: 'string' },
        'plate-image': { type: 'string' },
        base64: { type: 'boolean', default: false },
        burst: { type: 'string' },
        key: { type: 'string' },
        'event-id': { type: 'string' },
        direction: { type: 'string' },
        'no-time': { type: 'boolean', default: false },
        heartbeat: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (err) {
    fail(err.message);
  }
  const { values, positionals } = parsed;
  if (values.help) {
    console.log(USAGE);
    process.exit(0);
  }

  const [url, plate, confidence] = positionals;
  if (!url) fail('Missing <url>.');
  try {
    new URL(url);
  } catch {
    fail(`Not a URL: ${url}`);
  }
  const burst = values.burst === undefined ? 0 : Number(values.burst);
  if (!Number.isInteger(burst) || burst < 0) fail('--burst needs a whole number.');
  if (!plate && !burst && !values.heartbeat) fail('Give a PLATE, --burst N or --heartbeat.');
  if (confidence !== undefined && !Number.isFinite(Number(confidence))) fail(`Confidence must be a number, got "${confidence}".`);

  return { url, plate, confidence: confidence === undefined ? undefined : Number(confidence), burst, ...values };
}

const mimeFor = (path) => (extname(path).toLowerCase() === '.png' ? 'image/png' : 'image/jpeg');

async function loadImages(options) {
  const images = [];
  for (const [field, jsonField, path] of [
    ['image', 'imageBase64', options.image],
    ['plateImage', 'plateImageBase64', options['plate-image']],
  ]) {
    if (!path) continue;
    try {
      images.push({ field, jsonField, path, bytes: await readFile(path) });
    } catch (err) {
      fail(`Cannot read ${path}: ${err.message}`);
    }
  }
  return images;
}

/** One camera request. Uses multipart when there are images (unless --base64), else JSON. */
async function send(options, images, fields) {
  const headers = {};
  if (options.key) headers['X-Device-Key'] = options.key;

  let body;
  if (images.length > 0 && !options.base64) {
    body = new FormData(); // fetch sets the multipart Content-Type and boundary itself
    for (const [name, value] of Object.entries(fields)) body.append(name, String(value));
    for (const { field, path, bytes } of images) body.append(field, new Blob([bytes], { type: mimeFor(path) }), basename(path));
  } else {
    const json = { ...fields };
    for (const { jsonField, bytes } of images) json[jsonField] = bytes.toString('base64');
    body = JSON.stringify(json);
    headers['Content-Type'] = 'application/json';
  }

  const response = await fetch(options.url, { method: 'POST', headers, body });
  return { status: response.status, text: await response.text() };
}

function readFields(options, plate, confidence) {
  if (options.heartbeat) return { heartbeat: true };
  const fields = { plate, confidence: confidence ?? 95, eventId: options['event-id'] ?? `fake-${randomUUID()}` };
  if (!options['no-time']) fields.capturedAt = new Date().toISOString();
  if (options.direction) fields.direction = options.direction;
  return fields;
}

async function main() {
  const options = readOptions();
  const images = await loadImages(options);
  const origin = new URL(options.url).origin; // printed instead of the URL, which holds the token

  const reads = options.burst > 0
    ? Array.from({ length: options.burst }, () => [randomPlate(), 60 + Math.floor(Math.random() * 40)])
    : [[options.plate, options.confidence]];

  let failures = 0;
  for (const [index, [plate, confidence]] of reads.entries()) {
    if (index > 0) await sleep(BURST_GAP_MS);
    const fields = readFields(options, plate, confidence);
    const label = options.heartbeat ? 'heartbeat' : `${fields.plate} (${fields.confidence})`;
    try {
      const { status, text } = await send(options, images, fields);
      if (status < 200 || status >= 300) failures += 1;
      console.log(`${label} -> ${status} ${text}`);
    } catch (err) {
      failures += 1;
      console.error(`${label} -> could not reach ${origin}: ${err.cause?.code ?? err.message}. Is the server running?`);
    }
  }
  process.exitCode = failures > 0 ? 1 : 0;
}

main();
