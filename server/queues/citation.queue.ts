import { Queue } from "bullmq";
import { redisConnection } from "./redis.connection.js";

export const citationsQueue = new Queue("citation", {
	connection: redisConnection,
});
