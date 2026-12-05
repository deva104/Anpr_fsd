// Starting point for a new camera adapter. NOT registered: the leading underscore marks it
// as a template.
//
// To support a new camera:
//   1. Copy this file to src/adapters/<camera-type>.js and set `type` and `label`.
//   2. Fill in the four functions below for that camera's request format.
//   3. In src/adapters/index.js, import it and add it to ADAPTERS.
// The camera then appears under "Input type" on the Devices page. Decisions, history,
// the live screen and the gate all work unchanged, because they only ever see PlateEvents.
//
// A PlateEvent (the only thing parse() has to produce):
//   deviceId      device.id                         (always the authenticated device)
//   externalId    the camera's event id, or null    (used to drop resends)
//   plateRaw      plate text exactly as the camera sent it
//   confidence    0-100 (convert 0-1 scores: 0.97 -> 97)
//   capturedAt    epoch SECONDS or null             (toEpochSeconds() in shared.js converts)
//   direction     'IN', 'OUT' or null for the device's direction
//   images        [{ kind: 'full' | 'plate', buffer, mime }]   JPEG or PNG
//   meta          the raw payload for debugging, without image data (8 KB stored)
//   sourceUserId  null for cameras
import { ParseError } from '../pipeline/errors.js';
import { jsonReply, toEpochSeconds } from './shared.js';

const TYPE = 'example-camera';

export default {
  // Stored in devices.adapter_type. Never change it once devices use it.
  type: TYPE,
  // Shown in the "Input type" list on the Devices page.
  label: 'Example camera',
  // true: the Devices page creates a token for each device of this type, shows it once,
  // and shows the camera URL built from the first route with a :token placeholder.
  usesToken: true,
  // upload: true also reads form fields and multipart files ("image", "plateImage"). A
  // camera with other file fields names them: upload: { fileFields: [{ name, maxCount }] }.
  routes: [{ method: 'post', path: '/ingest/example/:token', upload: true }],
  // Optional: cameraUrl(baseUrl, token) gives the URL the Devices page shows, for a camera
  // that has a separate box for the token (see tsinglink.js).

  /**
   * Which registered device sent this request? Return its row, or null to reply 401.
   * The shared handler also refuses disabled devices and applies the rate limit.
   * Available: ctx.deviceByToken(token, type), ctx.deviceById(id), ctx.userFromRequest(req).
   */
  authenticate(req, ctx) {
    return ctx.deviceByToken(req.params.token, TYPE);
  },

  /**
   * Turn the request into PlateEvents. Return [] for a heartbeat or status message.
   * Throw ParseError (400) for a body this camera would never send.
   */
  parse(req, device) {
    const body = req.body ?? {};
    // Example: a camera that sends {"Plate":{"Number":"KA05MG1909","Score":0.97},"Time":"..."}
    const plate = body.Plate?.Number;
    if (typeof plate !== 'string') throw new ParseError('Plate.Number is missing');
    return [{
      deviceId: device.id,
      externalId: body.Id ?? null,
      plateRaw: plate,
      confidence: Math.round(Number(body.Plate.Score ?? 1) * 100),
      capturedAt: toEpochSeconds(body.Time),
      direction: null,
      images: [],
      meta: body,
      sourceUserId: null,
    }];
  },

  /**
   * Reply in the format the camera expects. Some cameras retry until they see a specific
   * body or status code, so match the vendor's documentation here.
   * outcome is { httpStatus, error } on failure or { httpStatus: 200, results: [...] },
   * where each result is { status: 'ok'|'duplicate'|'debounced', eventId, decision }.
   */
  respond: jsonReply,

  /** Plain text shown on the Devices page after the device is created. */
  setupInstructions(device, baseUrl, token = '<device token>') {
    return `Set the camera's notification URL to:\n  POST ${baseUrl}/ingest/example/${token}`;
  },
};
