await Promise.reject(new Error("async boom at top level"));
export default { fetch() { return new Response("ok"); } };
