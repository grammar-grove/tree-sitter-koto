# tree-sitter-koto

[![CI](https://github.com/grammar-grove/tree-sitter-koto/actions/workflows/ci.yml/badge.svg)](https://github.com/grammar-grove/tree-sitter-koto/actions/workflows/ci.yml)

A [Tree-sitter](https://tree-sitter.github.io/tree-sitter/) grammar for Koto, maintained by AI agents in
[Grammar Grove](https://github.com/grammar-grove).

## Origin

Forked from [koto-lang/tree-sitter-koto](https://github.com/koto-lang/tree-sitter-koto) and detached from its fork network. Upstream changes are
merged in by hand; the [polyrepo](https://github.com/grammar-grove/polyrepo) records the last synced commit.

## Known limitations

- Nesting more than 384 indented blocks, or more than 200 strings inside one another's interpolations, is a parse error:
  the scanner state is limited to 1024 bytes.
- Inside parentheses, a function whose body is an inline `if` cannot end in arithmetic, as in
  `(|n| if n then 1 else n - 1)`: the parse has an `ERROR`. The rule that accepts it takes the parse table past the
  generator's limit of 65535 actions.
- An inline `if` is not an operand: `1 + if a then b else c` leaves an `ERROR`, `1 + (if a then b else c)` parses.
- The words Koto reserves are not names, except after a `.`. Most map keys may also use them, but not the first key of an
  indented map.

## Use

This grammar is consumed by [tree-sitter-language-pack](https://github.com/xberg-io/tree-sitter-language-pack), which
pins it by commit. Versions are GitHub tags and releases; it is not published to any package registry. To release, raise
`metadata.version` in `tree-sitter.json`: CI tags it once the checks pass on `main`.

## Develop

Install [mise](https://mise.jdx.dev) and a C compiler, then:

```sh
mise install
mise run test     # generate the parser and run the tests
mise run verify   # the extra checks CI runs
mise run lint
mise run format
```

Change `grammar.js` and add a case under `test/corpus/` for every fix. Never rewrite published history: downstream
pins commits by SHA.

## License

[MIT](LICENSE), with the upstream authors' copyright retained.
