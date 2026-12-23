---
"@wc-toolkit/jsx-types": patch
---

Move `@wc-toolkit/cem-generator` from `dependencies` to an optional peer dependency (`^1.0.0`). The generator plugin only uses the generator's types, so projects now use their own generator instead of a second, older copy.
