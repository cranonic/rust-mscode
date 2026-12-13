# Rust Language Server for MS Code

Full-featured Rust language server (with Web Worker analyzer and optional external `rust-analyzer` terminal support).

## Features

- Static diagnostics (delimiters, unclosed strings/raw strings, missing semicolons, unused bindings, unnecessary `mut`, `.unwrap()` lint hints, `println!`/`format!` argument mismatch checks)
- Completions for Rust prelude types, `Option`/`Result`/`Vec`/`String`/`Iterator` methods, `std::` paths, macros, traits, postfix helpers, and workspace symbols
- Hover docs with stdlib reference, `///` doc comments, and inferred types
- Signature help, Inlay hints (inferred `let` types and parameter names), Semantic highlighting
- Go to definition, Find references, Document highlight, Hierarchical outline symbols (`mod`, `struct`, `enum`, `trait`, `impl`, `fn`), Rename, Folding
- Quick fixes (`_` prefix for unused bindings, remove unneeded `mut`, replace `.unwrap()` with `?`, derive `Debug`)
- Formatter (`rustfmt` 4-space style) + Cargo Run/Check commands & `{Rust}` status bar controls
