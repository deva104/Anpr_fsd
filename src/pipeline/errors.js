// Errors the ingest pipeline and adapters throw on purpose. Each carries the HTTP status
// to reply with, and `expose = true` tells the server's error handler that the message is
// safe to show the client (unlike an unexpected error, which only ever says "internal").

export class PipelineError extends Error {
  constructor(message, status) {
    super(message);
    this.name = new.target.name;
    this.status = status;
    this.expose = true;
  }
}

/** The adapter could not understand the request body (bad JSON, missing plate field...). */
export class ParseError extends PipelineError {
  constructor(message) {
    super(message, 400);
  }
}

/** The body was understood but a value is unusable (plate too short, confidence not a number...). */
export class ValidationError extends PipelineError {
  constructor(message) {
    super(message, 400);
  }
}

/** Unknown, disabled or wrongly authenticated device. */
export class DeviceAuthError extends PipelineError {
  constructor(message = 'unknown or disabled device') {
    super(message, 401);
  }
}
