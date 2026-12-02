import html from "../admin/index.html";
import login from "../admin/login.html";
import loginJs from "../admin/login.client.js";
import css from "../admin/style.css";
import js from "../admin/app.client.js";
import { handle } from "./app.mjs";
import { tick } from "./collector.mjs";
import { enqueueRound, launchRound } from "./rounds.mjs";

export default {
  fetch(req, env) { return handle(req, env, { html, login, loginJs, css, js }); },
  async scheduled(_event, env) { await launchRound(env.DB, "quest", "cron", env.COLLECT_QUEUE); },
  async queue(batch, env) {
    for (const message of batch.messages) {
      const { source, roundId } = message.body ?? {};
      if (source === "quest" && typeof roundId === "string") {
        const result = await tick(env.DB, source, "cron", undefined, undefined, undefined, roundId);
        if (result.remaining > 0 && result.outcome !== "error")
          await enqueueRound(env.DB, source, env.COLLECT_QUEUE, roundId);
      }
      message.ack();
    }
  }
};
