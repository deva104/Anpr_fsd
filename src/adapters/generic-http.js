// Generic HTTP adapter: the universal camera input. Anything that can send an HTTP POST
// with a plate in JSON, form fields or multipart can feed the gate through this adapter.
import config from '../config.js';
import { ParseError } from '../pipeline/errors.js';
import { decodeBase64Image, jsonReply, toEpochSeconds } from './shared.js';

const TYPE = 'generic-http';

// Image fields are kept out of the stored debug payload: they are large and saved separately.
const IMAGE_FIELDS = new Set(['imageBase64', 'plateImageBase64']);

function isHeartbeat(body) {
  return body.heartbeat === true || body.heartbeat === 'true';
}

/** Images from multipart files first, then base64 JSON fields. The pipeline keeps the first of each kind. */
function collectImages(body, files) {
  const images = [];
  const add = (kind, buffer, mime) => {
    if (buffer && buffer.length > 0) images.push({ kind, buffer, mime });
  };
  add('full', files.image?.[0]?.buffer, files.image?.[0]?.mimetype);
  add('plate', files.plateImage?.[0]?.buffer, files.plateImage?.[0]?.mimetype);
  add('full', decodeBase64Image(body.imageBase64, 'imageBase64'), null);
  add('plate', decodeBase64Image(body.plateImageBase64, 'plateImageBase64'), null);
  return images;
}

function debugPayload(body, files) {
  const fields = Object.fromEntries(Object.entries(body).filter(([key]) => !IMAGE_FIELDS.has(key)));
  const uploaded = Object.entries(files).map(([field, [file]]) => ({ field, size: file.size, mimetype: file.mimetype }));
  return uploaded.length ? { ...fields, files: uploaded } : fields;
}

export default {
  type: TYPE,
  label: 'Generic HTTP (JSON)',
  usesToken: true,
  routes: [
    // Token in the URL, because many cameras only let you type a URL.
    { method: 'post', path: '/ingest/http/:token', upload: true },
    // Token in a header, for senders that support custom headers (keeps it out of proxy logs).
    { method: 'post', path: '/ingest/http', upload: true },
  ],

  authenticate(req, ctx) {
    const token = req.params.token ?? req.get('x-device-key');
    return ctx.deviceByToken(token, TYPE);
  },

  parse(req, device) {
    const body = req.body ?? {};
    if (typeof body !== 'object' || Array.isArray(body)) throw new ParseError('body must be a JSON object or form fields');
    const files = req.files ?? {};

    if (body.plate === undefined || body.plate === null || body.plate === '') {
      if (isHeartbeat(body)) return [];
      throw new ParseError('plate is required');
    }
    if (typeof body.plate !== 'string') throw new ParseError('plate must be text');

    return [{
      deviceId: device.id,
      externalId: body.eventId ?? null,
      plateRaw: body.plate,
      // Some cameras report no score. Their read is trusted as sent; a camera that does
      // report one below the threshold sends the car to review.
      confidence: body.confidence === undefined || body.confidence === null || body.confidence === '' ? 100 : body.confidence,
      capturedAt: toEpochSeconds(body.capturedAt),
      direction: body.direction || null,
      images: collectImages(body, files),
      meta: debugPayload(body, files),
      sourceUserId: null,
    }];
  },

  respond: jsonReply,

  setupInstructions(device, baseUrl, token = '<device token>') {
    const megabytes = Math.round(config.ingestMaxBytes / (1024 * 1024));
    return [
      `Generic HTTP camera "${device.name}" (${device.direction})`,
      '',
      'Set the camera\'s HTTP notification URL to:',
      `  POST ${baseUrl}/ingest/http/${token}`,
      'Or, if it can send custom headers:',
      `  POST ${baseUrl}/ingest/http   with header   X-Device-Key: ${token}`,
      '',
      'Body: JSON, form fields or multipart/form-data with',
      '  plate        required, e.g. KA05MG1909',
      '  confidence   0-100, default 100',
      '  eventId      the camera\'s own event id; a resend with the same id is ignored',
      '  capturedAt   ISO 8601 with offset (2026-11-29T12:00:00+05:30) or epoch seconds/milliseconds',
      `  direction    IN or OUT, default ${device.direction}`,
      `Images, optional, JPEG or PNG, ${megabytes} MB per request:`,
      '  multipart files "image" (full scene) and "plateImage" (plate crop),',
      '  or JSON fields "imageBase64" and "plateImageBase64"',
      'Send {"heartbeat": true} to report the camera is alive without a read.',
      '',
      'Replies: 200 {"status":"ok","decision":"allowed","eventId":12}, {"status":"duplicate"},',
      `{"status":"debounced","eventId":12}; 400 bad data; 401 bad token; 429 over ${config.ingestRatePerSecond} requests per second.`,
      '',
      'Test it from this computer:',
      `  node tools/fake-camera.js ${baseUrl}/ingest/http/${token} KA05MG1909 97`,
    ].join('\n');
  },
};
