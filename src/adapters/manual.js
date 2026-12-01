// Manual adapter: plates typed or clicked in the Gate simulator by a logged-in user.
// It feeds the same ingest pipeline as a camera; the only differences are that the user,
// not a device token, is authenticated, and the event records who entered it.
import { DeviceAuthError, ParseError } from '../pipeline/errors.js';
import { jsonReply } from './shared.js';

export default {
  type: 'manual',
  label: 'Manual entry (simulator)',
  // The logged-in user is checked instead, so these devices get no token.
  usesToken: false,
  // JSON only: the simulator never uploads images.
  routes: [{ method: 'post', path: '/api/ingest/manual', upload: false }],

  authenticate(req, ctx) {
    const user = ctx.userFromRequest(req);
    if (!user) throw new DeviceAuthError('login required');
    // A temporary password must be changed before the account can do anything else.
    if (user.mustChangePassword) throw new DeviceAuthError('change your temporary password first');
    req.user = user;
    // Any registered lane can be simulated, including a camera's, so a demo can show
    // what that camera would decide without sending a real camera request.
    const device = ctx.deviceById(req.body?.deviceId);
    if (!device) throw new DeviceAuthError('unknown device');
    return device;
  },

  parse(req, device) {
    const { plate, confidence, direction } = req.body ?? {};
    if (typeof plate !== 'string' || plate.trim() === '') throw new ParseError('plate is required');
    return [{
      deviceId: device.id,
      externalId: null,
      plateRaw: plate,
      // A person reading the plate is treated as certain unless they set the slider lower.
      confidence: confidence ?? 100,
      capturedAt: null,
      direction: direction ?? null,
      images: [],
      meta: null,
      sourceUserId: req.user.id,
    }];
  },

  respond: jsonReply,

  setupInstructions() {
    return [
      'Manual entry needs no setup.',
      'Logged-in users send plates for this device from the Gate simulator on the Live Gate page.',
      'Entries go through the same checks and rules as camera reads and are marked with the user who sent them.',
    ].join('\n');
  },
};
