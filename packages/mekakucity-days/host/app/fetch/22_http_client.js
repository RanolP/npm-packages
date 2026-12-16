// Stands in for deno_fetch's 22_http_client.js, which needs deno_net. App isolates have no
// `Deno.HttpClient`, so no `init.client` passes the check in 23_request.js.
(function () {
const HttpClientPrototype = { __proto__: null };
return { HttpClientPrototype };
})();
