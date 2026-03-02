const TOKEN_KEY = "lims_token";

export function getToken() {
  return localStorage.getItem(TOKEN_KEY) || null;
}

export function setToken(token) {
  if (!token) {
    localStorage.removeItem(TOKEN_KEY);
    return;
  }

  localStorage.setItem(TOKEN_KEY, token);
}

async function requestJson(path, options = {}) {
  const token = getToken();
  const method = String(options.method || "GET").toUpperCase();
  const baseHeaders = {
    ...(options.body ? { "Content-Type": "application/json" } : {}),
    ...(options.headers || {}),
  };

  if (token) {
    baseHeaders.Authorization = `Bearer ${token}`;
  }

  const send = async (nextMethod, extraHeaders = {}) => {
    const response = await fetch(path, {
      ...options,
      method: nextMethod,
      headers: {
        ...baseHeaders,
        ...extraHeaders,
      },
    });

    const json = await response.json().catch(() => ({}));
    return { response, json };
  };

  let { response, json } = await send(method);

  if (
    !response.ok &&
    ["PATCH", "DELETE", "PUT"].includes(method) &&
    (response.status === 404 || response.status === 405 || String(json.error || "").includes("Route not found"))
  ) {
    ({ response, json } = await send("POST", { "X-HTTP-Method-Override": method }));
  }

  return { response, json };
}

export async function api(path, options = {}) {
  const { response, json } = await requestJson(path, options);
  if (!response.ok) {
    throw new Error(json.error || `Request failed (${response.status})`);
  }

  return json;
}

export async function login(username, password) {
  const payload = await api("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ username, password }),
  });

  setToken(payload.token);
  return payload;
}

export async function logout() {
  try {
    await api("/api/auth/logout", { method: "POST", body: JSON.stringify({}) });
  } finally {
    setToken(null);
  }
}

export async function logoutAll() {
  try {
    await api("/api/auth/logout-all", { method: "POST", body: JSON.stringify({}) });
  } finally {
    setToken(null);
  }
}

export async function currentUser() {
  const payload = await api("/api/auth/me", { method: "GET" });
  return payload.user;
}

export async function updateCurrentUser(payload) {
  const response = await api("/api/auth/me", {
    method: "PATCH",
    body: JSON.stringify(payload),
  });
  return response.user;
}

export async function changePassword(currentPassword, newPassword) {
  return api("/api/auth/change-password", {
    method: "POST",
    body: JSON.stringify({ currentPassword, newPassword }),
  });
}

export async function listApiTokens({ userId = null, includeRevoked = true } = {}) {
  const params = new URLSearchParams();
  if (includeRevoked) {
    params.set("includeRevoked", "1");
  }
  if (userId !== null && userId !== undefined) {
    params.set("userId", String(userId));
  }
  return api(`/api/auth/tokens${params.toString() ? `?${params.toString()}` : ""}`, { method: "GET" });
}

export async function createApiToken({ name, expiresInDays, currentPassword }) {
  return api("/api/auth/tokens", {
    method: "POST",
    body: JSON.stringify({ name, expiresInDays, currentPassword }),
  });
}

export async function revokeApiToken(tokenId) {
  return api(`/api/auth/tokens/${tokenId}`, {
    method: "DELETE",
  });
}

export function toJsonOrNull(value) {
  const raw = String(value || "").trim();
  if (!raw) {
    return null;
  }

  return JSON.parse(raw);
}
