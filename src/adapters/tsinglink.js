// Tsinglink TSC620 ANPR camera, through its iCVS "UploadByHttp" push. The format below was
// captured from a real camera:
//
//   POST multipart/form-data, header "accesstoken: <token>" (Node lower-cases header names)
//   field "ievent":  a URL-encoded XML event
//   files "image":   one JPEG per snapshot, each named like a <Snapshot> in the XML
//
//   <M Type="IVSEvent"><E ID="E_IVS_PLR" Time="1733810071" Level="Notify">
//     <Src Type="201" ID="201115202620201359"><Res Type="IV" Idx="0" Name="Camera1"/></Src>
//     <Desc LicStr="PB65BD7016" Color="White"/>
//     <Desc2 Region="India" Confidence2="99" Direction="Unknown"/>
//     <Slices>
//       <Slice ViewType="Local"><Snapshot ...>..._20241210135431_0004.jpg</Snapshot></Slice>
//       <Slice ViewType="Global"><Snapshot ...>..._20241210135431_0005.jpg</Snapshot></Slice>
//     </Slices></E></M>
//
// Only plate reads (E ID="E_IVS_PLR") become PlateEvents; the camera's other events are
// answered 200 and ignored. The XML is short and fixed in shape, so a few targeted regular
// expressions read it: no XML library (CLAUDE.md allows no new dependency).
import { ParseError } from '../pipeline/errors.js';
import { toEpochSeconds } from './shared.js';

const TYPE = 'tsinglink';
const PLATE_EVENT = 'E_IVS_PLR';
const MAX_IMAGES = 4; // a plate read carries two (plate crop, full scene); room for a firmware that sends more
// The camera's two views: "Local" is the plate crop, "Global" the whole scene.
const KIND_BY_VIEW = { local: 'plate', global: 'full' };
// "201115202620201359_00_20241210135431_0004.jpg": the part before _0004 names the event.
const SNAPSHOT_NAME = /^(.+)_\d+\.(?:jpe?g|png)$/i;

/* ---------- Reading the XML ---------- */

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function unescapeXml(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (whole, name) => {
    if (name[0] !== '#') return ENTITIES[name.toLowerCase()];
    const code = name[1].toLowerCase() === 'x' ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
    return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

/** The attributes of an opening tag's text, e.g. ' ID="E_IVS_PLR" Time="1733810071"'. */
function attributesOf(text = '') {
  const attributes = {};
  for (const [, name, double, single] of text.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    attributes[name] = unescapeXml(double ?? single);
  }
  return attributes;
}

/**
 * The attributes of the first <tag> element in xml, or null when there is none. The name
 * must end where it ends: "Desc" does not match <Desc2>.
 */
export function xmlAttributes(xml, tag) {
  const match = new RegExp(`<${tag}(?=[\\s/>])([^>]*?)/?>`).exec(xml);
  return match ? attributesOf(match[1]) : null;
}

/** Every <Slice> as { view, snapshot }, snapshot being the file name without any folder. */
function slicesOf(xml) {
  return [...xml.matchAll(/<Slice(?=[\s/>])([^>]*)>([\s\S]*?)<\/Slice>/g)].map(([, attributes, inner]) => {
    const snapshot = /<Snapshot(?=[\s/>])[^>]*>([\s\S]*?)<\/Snapshot>/.exec(inner)?.[1];
    return {
      view: (attributesOf(attributes).ViewType ?? '').toLowerCase(),
      snapshot: snapshot ? fileName(unescapeXml(snapshot.trim())) : null,
    };
  });
}

const fileName = (path) => path.split(/[\\/]/).pop();

/**
 * The "ievent" field: URL-encoded XML. Form encoding may turn spaces into "+", and a literal
 * plus is always sent as %2B, so "+" is read as a space first. XML that arrives already
 * decoded is used as it is.
 */
export function decodeIevent(value) {
  if (typeof value !== 'string' || value.trim() === '') throw new ParseError('the "ievent" field is missing');
  if (value.trimStart().startsWith('<')) return value;
  try {
    return decodeURIComponent(value.replace(/\+/g, ' '));
  } catch {
    throw new ParseError('the "ievent" field is not valid URL-encoded text');
  }
}

/**
 * What the event says, or null for an event that is not a plate read.
 * @returns {null | { plate: string, confidence: number|null, time: string|null, slices: Array,
 *                    source: object, resource: object, desc: object, desc2: object }}
 */
export function readPlateEvent(xml) {
  const event = xmlAttributes(xml, 'E');
  if (!event) throw new ParseError('the "ievent" XML has no <E> event');
  if (event.ID !== PLATE_EVENT) return null;
  const desc = xmlAttributes(xml, 'Desc') ?? {};
  const desc2 = xmlAttributes(xml, 'Desc2') ?? {};
  const confidenceText = desc2.Confidence2;
  let confidence = null;
  if (confidenceText !== undefined && confidenceText.trim() !== '') {
    if (!/^\s*\d+\s*$/.test(confidenceText)) throw new ParseError(`Confidence2 "${confidenceText}" is not a whole number`);
    confidence = Number(confidenceText);
  }
  return {
    plate: (desc.LicStr ?? '').trim(),
    confidence,
    time: event.Time ?? null,
    slices: slicesOf(xml),
    source: xmlAttributes(xml, 'Src') ?? {},
    resource: xmlAttributes(xml, 'Res') ?? {},
    desc,
    desc2,
  };
}

/* ---------- Images ---------- */

/** Pair each snapshot named in the XML with the "image" part of the same file name. */
function matchImages(slices, files) {
  const byName = new Map(files.map((file) => [fileName(file.originalname ?? ''), file]));
  const images = [];
  for (const { view, snapshot } of slices) {
    const kind = KIND_BY_VIEW[view];
    const file = snapshot ? byName.get(snapshot) : undefined;
    if (!kind || !file || file.size === 0) continue;
    images.push({ kind, buffer: file.buffer, mime: file.mimetype });
    byName.delete(snapshot);
  }
  return { images, unmatched: [...byName.keys()] };
}

/* ---------- The adapter ---------- */

export default {
  type: TYPE,
  label: 'Tsinglink TSC620 (iCVS UploadByHttp)',
  usesToken: true,
  routes: [
    // The camera's settings have an "AccessToken" box, sent as a header: the URL stays clean.
    { method: 'post', path: '/ingest/tsinglink', upload: { fileFields: [{ name: 'image', maxCount: MAX_IMAGES }] } },
    // Token in the URL too, as for generic-http, in case a firmware cannot send the header.
    { method: 'post', path: '/ingest/tsinglink/:token', upload: { fileFields: [{ name: 'image', maxCount: MAX_IMAGES }] } },
  ],

  /** The URL the Devices page shows: the token goes in the camera's AccessToken box instead. */
  cameraUrl: (baseUrl) => `${baseUrl}/ingest/tsinglink`,

  authenticate(req, ctx) {
    return ctx.deviceByToken(req.params.token ?? req.headers.accesstoken, TYPE);
  },

  parse(req, device) {
    const xml = decodeIevent(req.body?.ievent);
    const read = readPlateEvent(xml);
    // Not a plate read (another analytics event): nothing for the gate, but the camera is alive.
    if (!read) return [];
    // A detection with no plate text is not a read either. Answering 400 would make the
    // camera keep it as an "offline event" and send it again and again.
    if (!read.plate) return [];

    const files = Array.isArray(req.files?.image) ? req.files.image : [];
    const { images, unmatched } = matchImages(read.slices, files);
    const snapshot = read.slices.map((slice) => slice.snapshot).find((name) => name && SNAPSHOT_NAME.test(name));
    const plateWidth = read.desc.PlateWidth ?? read.desc2.PlateWidth ?? read.desc.Width ?? null;

    return [{
      deviceId: device.id,
      // Resends of the same event (the camera's offline queue) carry the same snapshot names.
      // Without them the pipeline falls back to a key made from the plate and capture time.
      externalId: snapshot ? SNAPSHOT_NAME.exec(snapshot)[1] : null,
      plateRaw: read.plate,
      // No score sent: trust the read, as generic-http does.
      confidence: read.confidence ?? 100,
      // The camera's clock is stored only; decisions use the server's received_at.
      capturedAt: toEpochSeconds(read.time, 'E Time'),
      // The camera reports Direction="Unknown": the lane's configured direction is used.
      direction: null,
      images,
      meta: {
        cameraPuid: read.source.ID ?? null,
        cameraName: read.resource.Name ?? null,
        region: read.desc2.Region ?? null,
        color: read.desc.Color ?? null,
        plateWidth,
        ...(unmatched.length ? { unmatchedImages: unmatched } : {}),
      },
      sourceUserId: null,
    }];
  },

  /**
   * The camera only needs a 200 to mark the event as delivered:
   *   200 {"code":0,"result":0,"status":"ok"}   read stored, duplicate, debounced, or not a read
   *   4xx {"code":0,"result":1,"status":"error","reason":"..."}
   */
  respond(res, outcome) {
    if (outcome.error) {
      return res.status(outcome.httpStatus).json({ code: 0, result: 1, status: 'error', reason: outcome.error });
    }
    return res.json({ code: 0, result: 0, status: 'ok' });
  },

  setupInstructions(device, baseUrl, token = '<device token>') {
    return [
      `Tsinglink camera "${device.name}" (${device.direction})`,
      '',
      'In iCVS, open Device manage → AI → UploadByHttp and set:',
      '  Enable Upload           ticked',
      '  Enable Offline Events   ticked (reads made while this server was unreachable are sent later;',
      '                          a resent read is recognised and stored only once)',
      `  HTTP URL                ${baseUrl}/ingest/tsinglink`,
      `  AccessToken             ${token}`,
      '',
      'Plate reads (E_IVS_PLR) become gate events with the plate crop and the full scene image.',
      'The camera\'s other events are accepted and ignored.',
      `The camera's own direction setting is ignored: this device's direction (${device.direction}) is used.`,
      '',
      'If the camera cannot send the AccessToken header, use this URL instead:',
      `  ${baseUrl}/ingest/tsinglink/${token}`,
      '',
      'The camera must reach this computer on the network: use its LAN address (for example',
      '192.168.1.20) in the URL, not localhost.',
    ].join('\n');
  },
};
