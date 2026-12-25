/// <reference types="tree-sitter-cli/dsl" />

const PREC = {
  comma: 1,
  pipe: 2,
  assign: 2,
  keyword: 3,
  call: 4,
  parenthesized: 5,
  range: 6,
  or: 7,
  and: 8,
  equality: 9,
  comparison: 10,
  add: 11,
  multiply: 12,
  power: 13,
  negate: 14,
  chain: 15,
};

// Words that are never names. Lookups and map keys may still use them.
const KEYWORDS = [
  "and",
  "as",
  "break",
  "catch",
  "continue",
  "debug",
  "else",
  "export",
  "false",
  "finally",
  "for",
  "from",
  "if",
  "import",
  "in",
  "let",
  "loop",
  "match",
  "not",
  "null",
  "or",
  "return",
  "self",
  "switch",
  "then",
  "throw",
  "true",
  "try",
  "until",
  "while",
  "yield",
];

const id = /[\p{XID_Start}_][\p{XID_Continue}]*/;
const meta_id = /@[\p{XID_Start}][\p{XID_Continue}]*/;

module.exports = grammar({
  name: "koto",

  // A line break that no layout token is expected for, as inside brackets, is blank
  extras: ($) => [$.comment, $._line_continuation, /[ \t\r\n]/],

  externals: ($) => [
    $._newline,
    $._indent,
    $._dedent,
    $.comment,
    $._string_start,
    $._string_end,
    $._raw_string_start,
    $._raw_string_end,
    $._interpolation_start,
    $._interpolation_end,
    $._chain_indent,
    $._chain_newline,
    $._line_continuation,
    $._spaced_minus,
    $._map_indent,
    $._closing,
    $.error_sentinel,
  ],

  conflicts: ($) => [
    [$._expressions, $._value_if],
    [$.module],
    [$._term, $.assign_targets],
    [$.assign_expressions],
    [$._term_ext, $._block_expression],
    [$._inline_expressions],
    [$._expressions, $.comma_separated],
    [$.comma_separated, $._inline_expression],
    [$.comma_separated],
    [$.variable, $._name],
    [$._term_ext, $._range_end],
  ],

  word: ($) => $.identifier,

  reserved: {
    global: (_) => KEYWORDS,
    names: (_) => [],
  },

  rules: {
    module: ($) => seq(repeat($._newline), repeat($._line_start), repeat($._newline)),

    _line_start: ($) => seq(choice($._inline_expressions, $._block_expression)),

    _inline_expressions: ($) =>
      seq($._inline_expression, repeat(seq(";", $._inline_expression)), optional(";"), optional($._newline)),

    _inline_expression: ($) => choice($._expression, $.comma_separated),

    _expression: ($) =>
      choice(
        $._term_ext,
        alias($._pipe, $.boolean_op),
        $._assignment,
        $.call,
        $.yield,
        $.import,
        $.export,
        $.debug,
        $._control_flow,
      ),

    // The pipe binds loosest, so `f x -> g` passes the result of `f x` to `g`
    // and is never part of an argument
    _pipe: ($) => prec.left(PREC.pipe, seq($._expression, "->", choice($._term_ext, $.call))),

    _term_ext: ($) =>
      choice(
        $._term,
        $.range,
        $.range_inclusive,
        $.binary_op,
        $.comparison_op,
        $.boolean_op,
        $.function,
        $.chain,
        alias($._range_chain, $.chain),
        $.not,
      ),

    _term: ($) =>
      choice($._constants, $.number, $.string, $.identifier, $.meta, $.parenthesized, $.tuple, $.list, $.map, $.negate),

    _assignment: ($) => choice($.assign, $.multi_assign, $.let_assign, $.modify_assign),

    _control_flow: ($) => choice($.return, $.throw, $.break, $.continue),

    _block_expression: ($) =>
      choice($.if, $.switch, $.match, $.for, $.while, $.until, $.loop, $.try, $.function, $.call_indented),

    // A block used as a value, e.g. `x = match y`
    _block_value: ($) => choice($.if, $.switch, $.match, $.for, $.while, $.until, $.loop, $.try),

    _expressions: ($) => choice($._expression, $.comma_separated),

    comma_separated: ($) => seq($._expression, repeat1(seq(",", $._expression)), optional(",")),

    block: ($) => seq($._indent, repeat1($._line_start), $._dedent),

    _line_or_block: ($) =>
      choice(
        $._inline_expressions,
        $.block,
        // A function, loop or arm body may be a map written as an indented block
        $.map_block,
        $._block_value,
        // Allow the expression to be left incomplete
        $._newline,
      ),

    // A closing delimiter ends a line too, as in `(|| if a then b else c - 1)`
    _line_end: ($) => choice($._newline, $._closing),

    _constants: ($) => choice($.self, $.true, $.false, $.null),

    // Chained expressions, e.g. `x[0]?.foo(123)`
    chain: ($) =>
      prec.right(
        PREC.chain,
        seq(
          // The start of the chain
          field("start", $._term),
          // The chain's subsequent expressions
          choice(seq(repeat1($._chain_node), optional($._chain_block)), $._chain_block),
        ),
      ),

    // A chain on following lines applies to a whole range, e.g.
    //   1..10
    //     .each f
    _range_chain: ($) =>
      prec.dynamic(
        1,
        seq(
          field("start", choice(alias($._term_range, $.range), alias($._term_range_inclusive, $.range_inclusive))),
          $._chain_block,
        ),
      ),

    // Ranges between terms, which is what a chain on the next line can follow
    _term_range: ($) => seq($._range_end, "..", $._range_end),
    _term_range_inclusive: ($) => seq($._range_end, "..=", $._range_end),
    _range_end: ($) => choice($._term, alias($._inline_chain, $.chain), alias($._inline_arithmetic, $.binary_op)),
    _inline_arithmetic: ($) =>
      choice(
        prec.left(PREC.add, seq($._range_end, choice("-", "+", alias($._spaced_minus, "-")), $._range_end)),
        prec.left(PREC.multiply, seq($._range_end, choice("*", "/", "%"), $._range_end)),
      ),
    _inline_chain: ($) => seq(field("start", $._term), repeat1($._chain_node)),

    _chain_node: ($) =>
      choice(
        $.null_check, // ?
        $.call_args, // ()
        $.index, // []
        $.lookup, // .
      ),

    // Indented lines that continue a chain, e.g.
    //   x
    //     .foo 1
    //     .bar()
    // The negative precedence leaves the lines to a whole range when the chain
    // would be that range's end.
    _chain_block: ($) =>
      prec(-1, seq($._chain_indent, $._chain_line, repeat(seq(optional($._chain_newline), $._chain_line)), $._dedent)),

    _chain_line: ($) =>
      prec.right(
        seq(alias($._line_lookup, $.lookup), repeat($._chain_node), optional(alias($._call_args, $.call_args))),
      ),

    _line_lookup: ($) => seq(".", choice($._name, $.string)),

    // Paren-free calls
    // e.g. `f 1, 2`
    call: ($) => prec.right(PREC.call, seq(field("function", choice($.identifier, $.chain)), $._call_args)),

    // Paren-free calls that can have indented arguments
    // e.g.:
    //   my_fn
    //     1, 2
    call_indented: ($) =>
      prec.right(
        PREC.call,
        seq(
          field("function", choice($.identifier, $.chain)),
          seq($._indent, choice($._call_args, alias($._call_map_block_args, $.call_arg)), $._dedent),
        ),
      ),

    _call_chain_with_map: ($) =>
      prec.right(seq(field("function", $.chain), $._indent, alias($._call_map_block_args, $.call_arg), $._dedent)),

    // Parenthesized call args, captured in a chain
    // e.g. `f(1, 2)`
    //        ^^^^^^ call_args
    //       ^ chain start
    call_args: ($) => seq(token.immediate("("), optional($._call_args), ")"),

    _call_args: ($) =>
      prec.right(
        seq(
          $.call_arg,
          repeat(seq(",", $.call_arg)),
          // A trailing comma, or a map block as the last argument
          optional(seq(",", optional(alias($._call_map_block_arg, $.call_arg)))),
        ),
      ),

    call_arg: ($) =>
      choice(
        prec.right(seq($._term_ext, optional($.ellipsis))),
        // e.g. `print x.extend` with the entries of a map on the following lines
        alias($._call_chain_with_map, $.call_indented),
        $.call,
        $._assignment,
        $.if,
        alias($._value_if, $.if),
        $.match,
        $.switch,
        // Allow nested function calls in arguments with higher precedence
        prec.right(PREC.chain, $.chain),
      ),

    // Index operation, captured in a chain
    // e.g. `f[1]`
    //        ^^^ index
    //       ^ chain start
    index: ($) =>
      seq(token.immediate("["), choice($._term_ext, $.range_from, $.range_to, $.range_to_inclusive, $.range_full), "]"),

    // `.` lookup operation, captured in a chain
    // e.g. `f.x`
    //        ^^ lookup
    //       ^ chain start
    lookup: ($) => prec.right(PREC.chain, seq(seq(token.immediate("."), choice($._name, $.string)))),

    null_check: (_) => "?",

    assign: ($) => prec.right(PREC.assign, seq(field("lhs", choice($._assign_target, $.unpacked_map)), $._assign_rhs)),

    multi_assign: ($) => prec.right(PREC.assign, seq(field("lhs", $.assign_targets), $._assign_rhs)),

    _assign_rhs: ($) =>
      prec.right(
        PREC.assign,
        seq(
          "=",
          field(
            "rhs",
            choice(
              seq($._indent, choice($._expression, $.assign_expressions, $._block_value), $._dedent),
              choice(
                $._expression,
                $._block_value,
                $.assign_expressions,
                $.map_block,
                $.range_from,
                $.range_to,
                $.range_to_inclusive,
                $.range_full,
              ),
            ),
          ),
        ),
      ),

    assign_targets: ($) => seq($.identifier, repeat1(seq(",", $.identifier))),

    _assign_target: ($) => choice($.identifier, $.meta, $.chain),

    assign_expressions: ($) =>
      prec(
        PREC.assign,
        seq(
          $._expression,
          // Skipped values are null, e.g. `x = 10, , 20`
          repeat1(seq(token.immediate(","), repeat(","), $._expression)),
          // Optional trailing comma
          optional(","),
        ),
      ),

    let_assign: ($) => seq("let", $._let_target, repeat(seq(token.immediate(","), $._let_target)), $._assign_rhs),

    _let_target: ($) => choice($.variable, seq($.unpacked_map, optional(seq(":", $.type)))),

    variable: ($) => seq($.identifier, optional(seq(":", $.type))),

    type: ($) => prec.right(seq($.identifier, optional("?"))),

    modify_assign: ($) =>
      choice(
        assign_op($, "-=", prec.right),
        assign_op($, "+=", prec.right),
        assign_op($, "*=", prec.right),
        assign_op($, "/=", prec.right),
        assign_op($, "%=", prec.right),
        assign_op($, "^=", prec.right),
      ),

    binary_op: ($) =>
      choice(
        // A `-` followed by a blank is a subtraction, never a negation
        binary_op($, choice("-", "+", alias($._spaced_minus, "-")), prec.left, PREC.add),
        binary_op($, choice("*", "/", "%"), prec.left, PREC.multiply),
        binary_op($, "^", prec.right, PREC.power),
      ),

    comparison_op: ($) => binary_op($, choice("!=", "==", ">=", ">", "<=", "<"), prec.left, PREC.comparison),

    // The right operand may leave the block, e.g. `x or return`
    boolean_op: ($) =>
      choice(
        prec.left(PREC.and, seq($._term_ext, "and", choice($._term_ext, $._control_flow))),
        prec.left(PREC.or, seq($._term_ext, "or", choice($._term_ext, $._control_flow))),
      ),

    range: ($) => prec.left(PREC.range, seq($._term_ext, "..", $._term_ext)),

    range_inclusive: ($) => prec.left(PREC.range, seq($._term_ext, "..=", $._term_ext)),

    // Right associative so that an end on the same line is taken
    range_from: ($) => prec.right(PREC.range, seq($._term_ext, "..")),

    range_to: ($) => prec.left(PREC.range, seq("..", $._term_ext)),

    range_to_inclusive: ($) => prec.left(PREC.range, seq("..=", $._term_ext)),

    range_full: (_) => "..",

    break: (_) => "break",
    continue: (_) => "continue",
    false: (_) => "false",
    null: (_) => "null",
    self: (_) => "self",
    true: (_) => "true",

    identifier: (_) => id,
    _name: ($) => reserved("names", $.identifier),
    meta_id: (_) => meta_id,
    test: (_) => "@test",

    meta: ($) =>
      choice(
        seq($.test, field("name", $.identifier)),
        prec.right(seq(field("id", $.meta_id), optional(field("name", $.identifier)))),
        "@[]",
        "@[]=",
        "@.",
        "@.=",
        "@||",
        "@+",
        "@-",
        "@*",
        "@/",
        "@%",
        "@^",
        "@r+",
        "@r-",
        "@r*",
        "@r/",
        "@r%",
        "@r^",
        "@+=",
        "@-=",
        "@*=",
        "@/=",
        "@%=",
        "@^=",
        "@==",
        "@!=",
        "@>",
        "@>=",
        "@<",
        "@<=",
      ),

    negate: ($) => prec(PREC.negate, seq("-", choice($._term, $.chain))),

    not: ($) => keyword_expression_single($, "not"),

    debug: ($) => keyword_expression_multi($, "debug", PREC.keyword),
    return: ($) => keyword_expression_multi($, "return", PREC.keyword),
    yield: ($) => keyword_expression_multi($, "yield", PREC.keyword),
    throw: ($) => keyword_expression_multi($, "throw", PREC.keyword),

    export: ($) => prec.right(seq("export", choice($._expressions, $.map_block))),

    number: (_) =>
      token(
        choice(
          // Ints
          /\d[\d_]*(e[+-]?\d[\d_]*)?/,
          // Floats
          /[\d_]*\.\d[\d_]*(e[+-]?\d[\d_]*)?/,
          // Binary
          /0b[01][01_]*/,
          // Octal
          /0o[0-7][0-7_]*/,
          // Hex
          /0x[0-9a-fA-F][0-9a-fA-F_]*/,
        ),
      ),

    parenthesized: ($) =>
      prec(
        PREC.parenthesized,
        seq(
          "(",
          choice($._expression, alias($._value_if, $.if), $.range_from, $.range_to, $.range_to_inclusive, $.range_full),
          ")",
        ),
      ),

    tuple: ($) =>
      prec(
        PREC.parenthesized,
        seq(
          "(",
          optional(
            choice(
              // Just a comma
              $._flexi_comma,
              // At least one element, with at least one comma, e.g. `(x,)`, `(x, y)`
              seq(
                $.element,
                $._flexi_comma,
                optional(seq($.element, repeat(seq($._flexi_comma, $.element)), optional($._flexi_comma))),
              ),
            ),
          ),
          ")",
        ),
      ),

    list: ($) =>
      prec(
        PREC.parenthesized,
        seq(
          "[",
          optional(
            choice(
              // just a comma
              $._flexi_comma,
              // At least one element, with optional trailing comma
              // Skipped positions are null elements, e.g. `[1, , 3]`
              seq($.element, repeat(seq(repeat1($._flexi_comma), $.element)), optional($._flexi_comma)),
            ),
          ),
          "]",
        ),
      ),

    _flexi_comma: (_) => ",",

    element: ($) => choice($._term_ext, alias($._value_if, $.if)),

    map: ($) =>
      seq(
        "{",
        optional(seq($.entry_inline, repeat(seq($._flexi_comma, $.entry_inline)), optional($._flexi_comma))),
        "}",
      ),

    entry_inline: ($) =>
      seq(
        field("key", $._map_key),
        optional(seq(":", field("value", choice($._expression, alias($._value_if, $.if))))),
      ),

    map_block: ($) => seq($._indent, repeat1($.entry_block), $._dedent),

    entry_block: ($) =>
      seq(
        field("key", $._map_key),
        ":",
        field("value", choice(alias($._map_block_tuple_value, $.comma_separated), $._line_or_block, $.call_indented)),
      ),

    _map_key: ($) => choice($._name, $.meta, $.string),

    unpacked_map: ($) =>
      seq(
        "{",
        optional(seq($._unpacked_field, repeat(seq($._flexi_comma, $._unpacked_field)), optional($._flexi_comma))),
        "}",
      ),

    _unpacked_field: ($) =>
      choice(
        field("binding", $.variable),
        seq(field("source", choice($.identifier, $.string)), "as", field("binding", $.variable)),
      ),

    string: ($) =>
      choice(
        seq(alias($._string_start, $.string_quote), optional($.string_content), alias($._string_end, $.string_quote)),
        seq($._raw_string_start, optional($.raw_string_content), $._raw_string_end),
      ),

    // A blank in a string is text, so it outranks the blank of `extras`
    string_content: ($) => repeat1(choice($.escape, $.interpolation, /./, token(prec(1, /\s/)))),

    raw_string_content: ($) => repeat1(choice(/./, token(prec(1, /\s/)))),

    interpolation: ($) =>
      seq(
        "{",
        $._interpolation_start,
        optional(choice($._expressions, alias($._value_if, $.if))),
        optional($.format),
        $._interpolation_end,
        "}",
      ),

    format: ($) =>
      seq(
        ":",
        optional(seq(optional($.fill_char), $.alignment)),
        // Width and precision, e.g. `8`, `.3` or `08.3`
        optional($.number),
        optional(token.immediate(/[?bBeEoxX]/)),
      ),

    fill_char: ($) => /./,
    alignment: ($) => choice("<", "^", ">"),

    if: ($) =>
      prec.right(
        seq(
          "if",
          field("condition", $._expression),
          choice(
            seq(
              "then",
              field("then", $._expressions),
              optional(
                choice(
                  // A function that ends the line keeps the values after a comma, as in `else || 1, 2`
                  seq("else", field("else", choice($._expression, prec.dynamic(-1, $.comma_separated)))),
                  alias($._inline_else_if, $.else_if),
                ),
              ),
              $._line_end,
            ),
            seq(field("then", $.block), repeat($.else_if), optional($.else)),
            $._line_end,
          ),
        ),
      ),

    // An `if` with both branches can be an argument, and takes no line break
    _value_if: ($) =>
      prec.dynamic(
        1,
        prec.right(
          seq(
            "if",
            field("condition", $._expression),
            "then",
            field("then", $._expression),
            "else",
            field("else", $._expression),
          ),
        ),
      ),

    _inline_else_if: ($) =>
      prec.right(
        seq(
          "else if",
          field("condition", $._expression),
          "then",
          field("then", $._expression),
          optional(choice(seq("else", field("else", $._expression)), alias($._inline_else_if, $.else_if))),
        ),
      ),

    else_if: ($) => seq("else if", field("condition", $._expression), field("then", $.block)),

    else: ($) => seq("else", $.block),

    switch: ($) => seq("switch", $._indent, repeat1($.switch_arm), optional($.switch_else), $._dedent),

    switch_arm: ($) => seq(field("condition", $._expression), "then", field("then", $._line_or_block)),

    switch_else: ($) => seq("else", $._line_or_block),

    match: ($) =>
      seq(
        "match",
        seq(
          $.match_conditions,
          choice(seq($._indent, repeat1($.match_arm), optional($.match_else), $._dedent), $._newline),
        ),
      ),

    match_conditions: ($) =>
      prec.right(seq(choice($._term_ext, $.call), repeat(seq(",", choice($._term_ext, $.call))))),

    match_arm: ($) =>
      seq(
        $.match_patterns,
        optional(field("condition", seq("if", $._term_ext))),
        "then",
        field("then", $._line_or_block),
      ),

    match_else: ($) => seq("else", $._line_or_block),

    match_patterns: ($) =>
      seq(choice($._match_term, $.match_terms), repeat(seq("or", choice($._match_term, $.match_terms)))),

    _match_term: ($) =>
      choice(
        $._constants,
        $.number,
        $.negate,
        $.string,
        $.variable,
        alias($._pattern_chain, $.chain),
        seq(alias($._pattern_tuple, $.tuple), optional($._type_hint)),
        seq($.unpacked_map, optional($._type_hint)),
      ),

    // A lookup used as a value, e.g. `color.red`
    _pattern_chain: ($) => seq(field("start", $.identifier), repeat1($.lookup)),

    _pattern_tuple: ($) =>
      seq(
        "(",
        optional(
          seq(
            alias($._pattern_element, $.element),
            repeat(seq(",", alias($._pattern_element, $.element))),
            optional(","),
          ),
        ),
        ")",
      ),

    _pattern_element: ($) =>
      choice(
        $._constants,
        $.number,
        $.negate,
        $.string,
        seq($.identifier, optional(seq(":", $.type))),
        $.ellipsis,
        seq($.ellipsis, $.identifier),
        seq($.identifier, $.ellipsis),
        alias($._pattern_tuple, $.tuple),
        $.unpacked_map,
      ),

    match_terms: ($) => seq($._match_term, repeat1(seq(",", $._match_term))),

    for: ($) =>
      seq(
        "for",
        field("args", $.for_args),
        "in",
        field("range", choice($._expression, $.range_to, $.range_to_inclusive)),
        field("body", $._line_or_block),
      ),

    for_args: ($) => seq($._for_arg, repeat(seq(",", $._for_arg))),

    _for_arg: ($) => choice($.variable, seq($.unpacked_map, optional($._type_hint))),

    until: ($) => seq("until", field("condition", $._expression), field("body", $._line_or_block)),

    while: ($) => seq("while", field("condition", $._expression), field("body", $._line_or_block)),

    loop: ($) => prec.right(seq("loop", field("body", $._line_or_block))),

    function: ($) => seq($.args, optional(seq("->", $.type)), field("body", $._line_or_block)),

    args: ($) =>
      seq(
        "|",
        optional(seq($.arg, repeat(seq(",", $.arg)), optional(","))),
        // Use token.immediate to avoid confusing the closing | as the start of a new function
        token.immediate("|"),
      ),

    arg: ($) =>
      choice(
        seq($.variable, optional($.default)),
        $.ellipsis,
        seq($.ellipsis, $.identifier),
        seq($.identifier, $.ellipsis),
        seq(alias($._tuple_args, $.tuple), optional($._type_hint), optional($.default)),
        seq(alias($._list_args, $.list), optional($._type_hint), optional($.default)),
        seq(alias($._map_args, $.map), optional($._type_hint), optional($.default)),
      ),

    default: ($) => seq("=", $._term_ext),

    _type_hint: ($) => seq(":", $.type),

    _tuple_args: ($) => seq("(", $._contained_args, ")"),
    _list_args: ($) => seq("[", $._contained_args, "]"),

    // The same as unpacked_map, but without newlines
    _map_args: ($) =>
      seq(
        "{",
        optional(seq($._unpacked_field, repeat(seq(token.immediate(","), $._unpacked_field)), optional(","))),
        "}",
      ),

    _contained_args: ($) => seq($.arg, repeat(seq(token.immediate(","), $.arg)), optional(",")),

    ellipsis: (_) => "...",

    import: ($) =>
      prec.right(
        seq(
          optional(seq("from", $.import_module)),
          "import",
          choice(seq($.import_item, repeat(seq(",", $.import_item))), "*"),
        ),
      ),

    import_module: ($) => choice(seq($.identifier, repeat(seq(".", $.identifier))), $.string),

    import_item: ($) => seq(choice($.string, $.identifier), optional(seq("as", $.identifier))),

    try: ($) => prec.right(seq("try", $._line_or_block, repeat1($.catch), optional($.finally))),

    catch: ($) => seq("catch", $._catch_arg, optional(seq(":", $.type)), $._line_or_block),

    _catch_arg: ($) => choice($.identifier, $.unpacked_map),

    finally: ($) => seq("finally", $._line_or_block),

    escape: ($) =>
      seq(
        "\\",
        choice(
          // Any single non-whitespace character
          // (we don't need to list all valid escape characters)
          /\S/,
          // Newline
          /\r?\n/,
          // \x42
          /x[0-9a-fA-F]{2}/,
          // \u{123456}
          /u\{[0-9a-fA-F]{1,6}\}/,
        ),
      ),

    // Only an indented line that starts with `key:` opens a map after a comma
    _call_map_block_arg: ($) => alias($._indented_map_block, $.map_block),

    _indented_map_block: ($) => seq($._map_indent, repeat1($.entry_block), $._dedent),

    // The entries of a map block that is the only argument of an indented call
    _call_map_block_args: ($) => repeat1($.entry_block),

    _map_block_tuple_value: ($) => prec(PREC.comma, seq($._expression, ",", $._newline)),
  },
});

function assign_op($, operator, precedence_fn) {
  return precedence_fn(PREC.assign, seq($._assign_target, operator, choice($._expression, $._block_value)));
}

function binary_op($, operator_token, precedence_fn, precedence) {
  return precedence_fn(precedence, seq($._term_ext, operator_token, $._term_ext));
}

function keyword_expression_single($, keyword) {
  return prec.right(seq(keyword, optional($._expression)));
}

function keyword_expression_multi($, keyword, precedence) {
  return prec.right(
    precedence,
    seq(
      keyword,
      optional(choice($._expressions, $._block_value, seq($._indent, $._expressions, $._dedent), $.map_block)),
    ),
  );
}
