// katsudou-owned stand-in for deno_fetch's custom HTTP client (TLS key pairs and proxies are not supported).
(function () {
  class HttpClient {}
  const createHttpClient = () => { throw new Error("katsudou: fetch client option is not supported"); };
  return { createHttpClient, HttpClient, HttpClientPrototype: HttpClient.prototype };
})();
