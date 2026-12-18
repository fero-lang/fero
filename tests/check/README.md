# Type checking tests

- `ok/*.fr` must type-check without errors. `// type: T` on a line with a
  `let name` checks the inferred type of the first binding on that line.
- `err/*.fr`: `//~ ERROR text` expects an error on that line containing
  `text` (as rustc's ui tests); every error must be expected.
