---
"@wc-toolkit/jsx-types": minor
---

Add a `frameworks` option to limit the frameworks whose JSX the types augment. Each augmentation is a `declare module` of the framework's own module, which a project without that framework cannot resolve unless it sets `skipLibCheck`. The option is opt-in: it defaults to every framework, and the output is then unchanged, so a project that does not set it still declares all nine modules and still needs `skipLibCheck` unless it has them all installed. `frameworks: []` augments only the global `JSX` namespace, and a name that is not a known framework is left out with a warning.
