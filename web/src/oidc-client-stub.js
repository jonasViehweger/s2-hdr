// Replaces the `oidc-client` package that @openeo/js-client pulls in (vite.config.js alias).
// We log in with our own device flow (auth.js), and oidc-client's bundle evaluates code from a
// string (`Function("return this")`), which the site's Content-Security-Policy blocks.
// With this empty module js-client reports OIDC as unsupported and never touches it.
export default {};
