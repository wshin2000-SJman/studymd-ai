/// <reference types="vite/client" />

/** True only in builds made with MTL_TEST_HOOKS=1 (browser checks); see `TestCrash`. */
declare const __MTL_TEST_HOOKS__: boolean;

/** The app version from package.json (set in vite.config.ts). */
declare const __APP_VERSION__: string;
