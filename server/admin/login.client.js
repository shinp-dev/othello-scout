const form = document.getElementById("loginForm");
const message = document.getElementById("loginMessage");
const password = document.getElementById("loginPassword");
const submit = form.querySelector("button");

if (new URL(window.location.href).searchParams.get("changed") === "1") {
  message.classList.remove("auth-error");
  message.textContent = "パスワードを変更しました。新しいパスワードでログインしてください。";
  history.replaceState(null, "", "/admin/login");
}

form.addEventListener("submit", async event => {
  event.preventDefault();
  if (submit.disabled) return;
  submit.disabled = true;
  message.textContent = "";
  try {
    const response = await fetch("/admin/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Scout-Request": "admin" },
      body: JSON.stringify({ id: document.getElementById("loginId").value.trim(), password: password.value })
    });
    if (response.ok) {
      window.location.replace("/admin");
      return;
    }
    const error = await response.json().catch(() => ({}));
    message.classList.add("auth-error");
    message.textContent = error.error || "ログインできませんでした。時間をおいてやり直してください。";
  } catch {
    message.classList.add("auth-error");
    message.textContent = "通信に失敗しました。時間をおいてやり直してください。";
  } finally {
    password.value = "";
    submit.disabled = false;
  }
});
