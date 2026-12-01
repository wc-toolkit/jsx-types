---
"@wc-toolkit/jsx-types": patch
---

Fix `generateJsxTypes` crashing when a description contains `*/` (for example a glob like `src/**/*.svg`). The sequence is now escaped inside generated JSDoc comments.
