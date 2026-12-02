import { createHmac, randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";

const password = randomBytes(32).toString("base64url");
const verifier = createHmac("sha256", password).update("othello-scout/admin/v1").digest("hex");
const pepper = randomBytes(32).toString("hex");
await writeFile(new URL("../.dev.vars", import.meta.url),
  "ADMIN_VERIFIER=" + verifier + "\nADMIN_PASSWORD_PEPPER=" + pepper + "\n", { flag: "wx", mode: 0o600 });
console.log("管理ユーザー admin\nパスワード " + password + "\nパスワードを安全な場所に保管してください。");
