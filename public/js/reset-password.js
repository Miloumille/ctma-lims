import { api } from "./api.js";
import { setStatusMessage } from "./status.js";

const form = document.getElementById("reset-password-form");
const newPasswordInput = document.getElementById("reset-new-password");
const confirmPasswordInput = document.getElementById("reset-confirm-password");
const status = document.getElementById("status");

function setStatus(message, isError = false) {
  setStatusMessage(status, message, isError);
}

function getResetToken() {
  const url = new URL(window.location.href);
  return String(url.searchParams.get("token") || "").trim();
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();

  const token = getResetToken();
  if (!token) {
    setStatus("Missing reset token", true);
    return;
  }

  if (newPasswordInput.value !== confirmPasswordInput.value) {
    setStatus("Password confirmation does not match", true);
    return;
  }

  try {
    const payload = await api("/api/auth/reset-password", {
      method: "POST",
      body: JSON.stringify({
        token,
        newPassword: newPasswordInput.value,
      }),
    });
    form.reset();
    setStatus(payload.message || "Password updated");
    window.setTimeout(() => {
      window.location.href = "/login.html";
    }, 1200);
  } catch (error) {
    setStatus(error.message, true);
  }
});
