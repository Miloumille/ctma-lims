import { api, currentUser, login, setToken } from "./api.js";
import { setStatusMessage } from "./status.js";

const loginTab = document.getElementById("tab-login");
const registerTab = document.getElementById("tab-register");
const forgotTab = document.getElementById("tab-forgot");
const loginForm = document.getElementById("login-form");
const registerForm = document.getElementById("register-form");
const forgotForm = document.getElementById("forgot-form");
const status = document.getElementById("status");

function setStatus(message, isError = false) {
  setStatusMessage(status, message, isError);
}

function showMode(mode) {
  loginForm.classList.toggle("hidden", mode !== "login");
  registerForm.classList.toggle("hidden", mode !== "register");
  forgotForm.classList.toggle("hidden", mode !== "forgot");
  loginTab.classList.toggle("active", mode === "login");
  registerTab.classList.toggle("active", mode === "register");
  forgotTab.classList.toggle("active", mode === "forgot");
}

async function tryExistingSession() {
  try {
    const user = await currentUser();
    window.location.href = user?.forcePasswordChange ? "/profile.html?forcePasswordChange=1#security" : "/dashboard.html";
  } catch {
    setToken(null);
  }
}

loginTab.addEventListener("click", () => showMode("login"));
registerTab.addEventListener("click", () => showMode("register"));
forgotTab.addEventListener("click", () => showMode("forgot"));

loginForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const formData = new FormData(loginForm);

  try {
    const payload = await login(formData.get("username"), formData.get("password"));
    setStatus("Login successful");
    if (payload?.user?.forcePasswordChange) {
      window.location.href = "/profile.html?forcePasswordChange=1#security";
      return;
    }
    window.location.href = "/dashboard.html";
  } catch (error) {
    setStatus(error.message, true);
  }
});

registerForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const formData = new FormData(registerForm);

  try {
    await api("/api/auth/register", {
      method: "POST",
      body: JSON.stringify({
        fullName: formData.get("fullName"),
        username: formData.get("username"),
        email: formData.get("email") || null,
        password: formData.get("password"),
        requestedRole: formData.get("requestedRole"),
      }),
    });

    registerForm.reset();
    showMode("login");
    setStatus("Account created. Wait for admin approval.");
  } catch (error) {
    setStatus(error.message, true);
  }
});

forgotForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const formData = new FormData(forgotForm);

  try {
    const payload = await api("/api/auth/forgot-password", {
      method: "POST",
      body: JSON.stringify({
        identifier: formData.get("identifier"),
      }),
    });
    forgotForm.reset();
    setStatus(payload.message || "If the account exists, a reset email has been sent.");
  } catch (error) {
    setStatus(error.message, true);
  }
});

showMode("login");
tryExistingSession();
