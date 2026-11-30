// Reading and checking JSON body fields for the admin routes (vehicles, devices). A bad
// field throws FieldError, and the route replies 400 { error, field } so the form can show
// the message next to that field.

/** A rejected field. field is null when the problem is the request as a whole. */
export class FieldError extends Error {
  constructor(field, message) {
    super(message);
    this.field = field;
  }
}

/** Reply 400 for a FieldError. */
export function badRequest(res, err) {
  return res.status(400).json(err.field ? { error: err.message, field: err.field } : { error: err.message });
}

/** The body must be a JSON object; anything else (an array, a string) is refused. */
export function requireObject(body, what) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new FieldError(null, `send the ${what} as a JSON object`);
  }
  return body;
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const CONTROL_CHARS_EXCEPT_NEWLINES = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

/** Optional (or required) text, trimmed; '' and null mean "none". */
export function text(value, field, { label, max, required = false, multiline = false }) {
  if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) {
    if (required) throw new FieldError(field, `${label} is required`);
    return null;
  }
  if (typeof value !== 'string') throw new FieldError(field, `${label} must be text`);
  const trimmed = value.trim();
  if (trimmed.length > max) throw new FieldError(field, `${label} must be at most ${max} characters`);
  if ((multiline ? CONTROL_CHARS_EXCEPT_NEWLINES : CONTROL_CHARS).test(trimmed)) {
    throw new FieldError(field, `${label} contains characters that are not allowed`);
  }
  return trimmed;
}

export function oneOf(value, field, allowed, label) {
  if (!allowed.includes(value)) throw new FieldError(field, `${label} must be one of: ${allowed.join(', ')}`);
  return value;
}

/** Field -> [before, after] for every listed field that differs, for the audit log. */
export function changesBetween(before, after, fieldNames) {
  const changes = {};
  for (const name of fieldNames) {
    if (before[name] !== after[name]) changes[name] = [before[name], after[name]];
  }
  return changes;
}
