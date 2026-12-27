import type { FastifyInstance } from "fastify";

export class AppError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Every error leaves the API in one shape: { error: { code, message } } */
export function installErrors(app: FastifyInstance) {
  app.setErrorHandler((err: any, req, reply) => {
    if (err instanceof AppError) {
      return reply
        .code(err.status)
        .send({ error: { code: err.code, message: err.message } });
    }
    if (err.validation) {
      return reply
        .code(400)
        .send({ error: { code: "VALIDATION_ERROR", message: err.message } });
    }
    if (err.statusCode < 500) {
      return reply
        .code(err.statusCode)
        .send({ error: { code: "BAD_REQUEST", message: err.message } });
    }
    req.log.error(err); // the real reason stays in our logs
    return reply.code(500).send({
      error: { code: "INTERNAL_ERROR", message: "Something went wrong" },
    });
  });
  app.setNotFoundHandler((_req, reply) =>
    reply
      .code(404)
      .send({ error: { code: "NOT_FOUND", message: "No such route" } }),
  );
}

export const notFound = (what: string) =>
  new AppError(404, "NOT_FOUND", `${what} not found`);
export const forbidden = (message: string) =>
  new AppError(403, "FORBIDDEN", message);
export const conflict = (code: string, message: string) =>
  new AppError(409, code, message);

/** A broken id can never match anything, so it is a 404 and never reaches SQL */
export function checkId(id: string, what: string) {
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id))
    throw notFound(what);
  return id.toLowerCase();
}
