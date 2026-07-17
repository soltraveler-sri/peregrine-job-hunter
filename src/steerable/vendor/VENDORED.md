# Vendored Steerable runtime

Source: https://github.com/soltraveler-sri/Steerable-Protocol

Upstream commit: `0560965b7a36925d3340961e4b21907f10e1192b`

Vendored on: 2026-07-10

This directory contains the TypeScript source from upstream `packages/core/src`
and `packages/react/src` only. It intentionally excludes package metadata,
compiled output, and dependencies.

Divergence note (2026-07-10, issue #57): relative import specifiers in the
vendored TS source had their upstream `.js` extensions removed (imports-only
mechanical change) so Turbopack/Next resolves the aliased TS sources. No other
divergence; `diff -r` against upstream shows import lines only.
