import { Queue } from "bullmq";
import { connectRedis } from "./db.js";

const queue = new Queue("dispatch", {
  connection: connectRedis(),
  defaultJobOptions: {
    removeOnComplete: true,
    removeOnFail: true,
    attempts: 3,
  },
});
queue.on("error", (err) => console.error("queue:", err.message));

/**
 * A job only says "look at order X". The worker always reads the truth from Postgres,
 * so a job that runs twice or late does no harm. If a job is lost, the sweeper in dispatch.ts finds the order.
 */
export async function enqueueDispatch(
  orderId: string,
  opts: { delay?: number; jobId?: string } = {},
) {
  await queue
    .add("dispatch", { orderId }, opts)
    .catch((err) => console.error("queue:", err.message));
}
