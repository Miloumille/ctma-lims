// Initial landing page redirect. Extracted from an inline <script> so that the
// strict Content-Security-Policy (script-src 'self') does not block it.
const token = localStorage.getItem("lims_token");
window.location.replace(token ? "/dashboard.html" : "/login.html");
