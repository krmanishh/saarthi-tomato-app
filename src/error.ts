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
    return reply
      .code(500)
      .send({
        error: { code: "INTERNAL_ERROR", message: "Something went wrong" },
      });
  });
}
