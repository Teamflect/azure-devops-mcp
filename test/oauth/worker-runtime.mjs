// The real provider runs in workerd. Node tests need only its base entrypoint export;
// all OAuth, encryption, cookie, PKCE and KV code runs unchanged from the package.
import { register } from "node:module";
register(new URL("./worker-loader.mjs", import.meta.url));
globalThis.Cloudflare = { compatibilityFlags: { global_fetch_strictly_public: true } };
