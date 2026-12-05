// App version shown in the UI. Keep in sync with package.json and sw.js (a test checks this).
export const APP_VERSION = '1.12.0';

// Deployment configuration.
// Link-downloader service used when the user hasn't set one in Settings.
// (Set Settings → link downloader to "none" to disable it.)
// Built-in AI default: these two run side by side and are cross-checked
// (they judged a test video correctly where the others did not).
export const RECOMMENDED_MODELS = ['gemini-flash-lite-latest', 'gemini-3.1-flash-lite'];

export const DEFAULT_FETCHER_URL = 'https://truthlens-7zs4.onrender.com';
