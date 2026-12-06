// src/lib/http-error.ts
export class HttpError extends Error {
  constructor(public readonly statusCode: number, message: string) {
    super(message);
    this.name = "HttpError";
  }
}

export const unauthorized = (msg = "Invalid credentials") => new HttpError(401, msg);
export const forbidden = (msg = "Forbidden") => new HttpError(403, msg);
export const badRequest = (msg = "Invalid request") => new HttpError(400, msg);
export const notFound = (msg = "Not found") => new HttpError(404, msg);
