const TOAST_STACK_ID = "toast-stack";

function ensureToastStack() {
  let stack = document.getElementById(TOAST_STACK_ID);
  if (stack) {
    return stack;
  }

  stack = document.createElement("div");
  stack.id = TOAST_STACK_ID;
  stack.className = "toast-stack";
  stack.setAttribute("aria-live", "polite");
  stack.setAttribute("aria-atomic", "true");
  document.body.appendChild(stack);
  return stack;
}

function removeToast(toast) {
  if (!toast || !toast.parentNode) {
    return;
  }

  toast.classList.add("closing");
  window.setTimeout(() => {
    if (toast.parentNode) {
      toast.parentNode.removeChild(toast);
    }
  }, 180);
}

export function updateInlineStatus(statusElement, message, isError = false) {
  if (!statusElement) {
    return;
  }

  statusElement.textContent = message || "";
  statusElement.classList.toggle("error", Boolean(isError));
}

export function showToast(message, isError = false) {
  if (!message) {
    return;
  }

  const stack = ensureToastStack();
  const toast = document.createElement("div");
  toast.className = `toast ${isError ? "error" : "success"}`;
  toast.setAttribute("role", isError ? "alert" : "status");

  const icon = document.createElement("span");
  icon.className = "toast-icon";
  icon.setAttribute("aria-hidden", "true");
  icon.textContent = isError ? "!" : "i";

  const text = document.createElement("div");
  text.className = "toast-message";
  text.textContent = message;

  const closeButton = document.createElement("button");
  closeButton.type = "button";
  closeButton.className = "toast-close";
  closeButton.setAttribute("aria-label", "Dismiss notification");
  closeButton.textContent = "×";
  closeButton.addEventListener("click", () => removeToast(toast));

  toast.append(icon, text, closeButton);
  stack.appendChild(toast);

  const dismissDelay = isError ? 5200 : 3600;
  window.setTimeout(() => removeToast(toast), dismissDelay);
}

export function setStatusMessage(statusElement, message, isError = false) {
  updateInlineStatus(statusElement, message, isError);
  showToast(message, isError);
}
