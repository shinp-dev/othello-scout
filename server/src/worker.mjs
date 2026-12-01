import html from "../admin/index.html";
import css from "../admin/style.css";
import js from "../admin/app.client.js";
import { handle } from "./app.mjs";
import { tick } from "./collector.mjs";

export default {
  fetch(req, env) { return handle(req, env, { html, css, js }); },
  async scheduled(_event, env) { await tick(env.DB, "quest"); }
};
