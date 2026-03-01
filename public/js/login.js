import { api, currentUser, login, setToken } from "./api.js";

const loginTab = document.getElementById("tab-login");
const registerTab = document.getElementById("tab-register");
const loginForm = document.getElementById("login-form");
const registerForm = document.getElementById("register-form");
const status = document.getElementById("status");

function setStatus(message, isError = false) {
  status.textContent = message || "";
  status.classList.toggle("error", Boolean(isError));
}

function showLoginMode(showLogin) {
  loginForm.classList.toggle("hidden", !showLogin);
  registerForm.classList.toggle("hidden", showLogin);
  loginTab.classList.toggle("active", showLogin);
  registerTab.classList.toggle("active", !showLogin);
}

async function tryExistingSession() {
  try {
    await currentUser();
    window.location.href = "/dashboard.html";
  } catch {
    setToken(null);
  }
}

loginTab.addEventListener("click", () => showLoginMode(true));
registerTab.addEventListener("click", () => showLoginMode(false));

loginForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const formData = new FormData(loginForm);

  try {
    await login(formData.get("username"), formData.get("password"));
    setStatus("Login successful");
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
    showLoginMode(true);
    setStatus("Account created. Wait for admin approval.");
  } catch (error) {
    setStatus(error.message, true);
  }
});

showLoginMode(true);
tryExistingSession();
