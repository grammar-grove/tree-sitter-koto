#include "tree_sitter/alloc.h"
#include "tree_sitter/parser.h"

#include <string.h>

enum TokenType {
  NEWLINE,
  INDENT,
  DEDENT,
  COMMENT,
  STRING_START,
  STRING_END,
  RAW_STRING_START,
  RAW_STRING_END,
  INTERPOLATION_START,
  INTERPOLATION_END,
  CHAIN_INDENT,
  CHAIN_NEWLINE,
  LINE_CONTINUATION,
  SPACED_MINUS,
  MAP_INDENT,
  CLOSING,
  ERROR_SENTINEL,
};

// Set on the indent of a block of chain lines, which also ends before a closing
// delimiter or a trailing comma.
#define CHAIN_FLAG 0x8000u
#define INDENT_MASK 0x7FFFu

// The state is bounded so that all of it fits the serialization buffer. Deeper
// nesting is a parse error.
#define MAX_INDENTS 384
#define MAX_QUOTES 200
#define HEADER_SIZE 5

_Static_assert(
    HEADER_SIZE + MAX_INDENTS * sizeof(uint16_t) + MAX_QUOTES <= TREE_SITTER_SERIALIZATION_BUFFER_SIZE,
    "scanner state must fit the serialization buffer");

typedef struct {
  // The indent levels of the open blocks
  uint16_t indents[MAX_INDENTS];
  uint16_t indent_count;
  // The quotes of the open strings, which nest through interpolation
  char quotes[MAX_QUOTES];
  uint8_t quote_count;
  // Set in a string outside its interpolations, where `#` is not a comment
  bool in_string;
  uint8_t raw_string_hash_count;
} Scanner;

static inline void advance(TSLexer* lexer) {
  lexer->advance(lexer, false);
}

static inline void skip(TSLexer* lexer) {
  lexer->advance(lexer, true);
}

static bool push_indent(Scanner* scanner, uint16_t indent) {
  if (scanner->indent_count == MAX_INDENTS) {
    return false;
  }
  scanner->indents[scanner->indent_count++] = indent;
  return true;
}

static bool at_quote(const Scanner* scanner, const TSLexer* lexer) {
  return scanner->in_string && scanner->quote_count > 0
         && lexer->lookahead == scanner->quotes[scanner->quote_count - 1];
}

// Consumes the rest of a `#- ... -#` comment, which does not nest.
static void consume_multiline_comment(TSLexer* lexer) {
  while (!lexer->eof(lexer)) {
    const int32_t c = lexer->lookahead;
    advance(lexer);
    if (c == '-' && lexer->lookahead == '#') {
      advance(lexer);
      return;
    }
  }
}

static void consume_comment(TSLexer* lexer) {
  advance(lexer);

  if (lexer->lookahead == '-') {
    advance(lexer);
    consume_multiline_comment(lexer);
  } else {
    while (!lexer->eof(lexer)) {
      switch (lexer->lookahead) {
      case '\n':
        return;
      }
      advance(lexer);
    }
  }
}

static bool is_blank(int32_t c) {
  return c == ' ' || c == '\t' || c == '\r' || c == '\n';
}

// Whether the lookahead starts a binary operator that continues the expression
// on the previous line. Consumes input, so the token end must already be set.
static bool is_operator_start(TSLexer* lexer) {
  const int32_t first = lexer->lookahead;
  switch (first) {
  case '+':
  case '*':
  case '/':
  case '%':
  case '^':
  case '<':
  case '>':
    return true;
  case '=':
  case '!':
    advance(lexer);
    return lexer->lookahead == '=';
  case '-':
    // `-x` is a negation, not a subtraction.
    advance(lexer);
    return lexer->lookahead == '>' || lexer->lookahead == '=' || is_blank(lexer->lookahead);
  case 'a':
  case 'o':
    for (const char* word = first == 'a' ? "and" : "or"; *word; word++) {
      if (lexer->lookahead != *word) {
        return false;
      }
      advance(lexer);
    }
    return is_blank(lexer->lookahead);
  default:
    return false;
  }
}

// Whether only blanks or a comment follow the `,` at the lookahead.
static bool is_trailing_comma(TSLexer* lexer) {
  advance(lexer);
  while (lexer->lookahead == ' ' || lexer->lookahead == '\t' || lexer->lookahead == '\r') {
    advance(lexer);
  }
  return lexer->lookahead == '\n' || lexer->lookahead == '#' || lexer->eof(lexer);
}

static bool is_id_char(int32_t c) {
  return c == '_' || (c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c >= 128;
}

// Whether the lookahead starts a map entry: `key:`, `'key':` or `@meta name:`.
// Consumes input, so the token end must already be set.
static bool is_map_entry_start(TSLexer* lexer) {
  if (lexer->lookahead == '\'' || lexer->lookahead == '"') {
    const int32_t quote = lexer->lookahead;
    advance(lexer);
    while (!lexer->eof(lexer) && lexer->lookahead != quote && lexer->lookahead != '\n') {
      advance(lexer);
    }
    advance(lexer);
  } else if (lexer->lookahead == '@') {
    // Meta keys may hold operators and a second word, e.g. `@test add:`
    while (!lexer->eof(lexer) && lexer->lookahead != ':' && lexer->lookahead != '\n') {
      advance(lexer);
    }
  } else if (is_id_char(lexer->lookahead)) {
    while (is_id_char(lexer->lookahead)) {
      advance(lexer);
    }
  } else {
    return false;
  }
  return lexer->lookahead == ':';
}

static bool starts_string(const Scanner* scanner, const TSLexer* lexer, const bool* valid_symbols) {
  const int32_t c = lexer->lookahead;
  if (scanner->in_string) {
    return false;
  }
  return (valid_symbols[RAW_STRING_START] && c == 'r') || (valid_symbols[STRING_START] && (c == '"' || c == '\''));
}

// The opening quote of a string, with the `r##` prefix of a raw string.
static bool scan_string_start(Scanner* scanner, TSLexer* lexer, const bool* valid_symbols) {
  uint32_t hash_count = 0;
  const bool raw = lexer->lookahead == 'r' && valid_symbols[RAW_STRING_START];
  if (raw) {
    advance(lexer);
    while (lexer->lookahead == '#' && hash_count < UINT8_MAX) {
      hash_count++;
      advance(lexer);
    }
  }
  const int32_t quote = lexer->lookahead;
  if ((quote != '"' && quote != '\'') || scanner->quote_count == MAX_QUOTES) {
    return false;
  }
  advance(lexer);
  lexer->mark_end(lexer);
  scanner->in_string = true;
  scanner->raw_string_hash_count = (uint8_t)hash_count;
  scanner->quotes[scanner->quote_count++] = (char)quote;
  lexer->result_symbol = raw ? RAW_STRING_START : STRING_START;
  return true;
}

static bool finish_string(Scanner* scanner, TSLexer* lexer, enum TokenType symbol) {
  scanner->quote_count--;
  scanner->in_string = false;
  scanner->raw_string_hash_count = 0;
  lexer->mark_end(lexer);
  lexer->result_symbol = symbol;
  return true;
}

static bool scan_raw_string_end(Scanner* scanner, TSLexer* lexer) {
  advance(lexer);
  uint32_t hash_count = 0;
  while (lexer->lookahead == '#' && hash_count < scanner->raw_string_hash_count) {
    hash_count++;
    advance(lexer);
  }
  return hash_count == scanner->raw_string_hash_count && finish_string(scanner, lexer, RAW_STRING_END);
}

bool tree_sitter_koto_external_scanner_scan(void* payload, TSLexer* lexer, const bool* valid_symbols) {
  Scanner* scanner = (Scanner*)payload;
  const bool error_recovery = valid_symbols[ERROR_SENTINEL];

  // Mark the end before doing anything else to allow lookahead to work correctly
  lexer->mark_end(lexer);

  // Blanks are part of a string's content
  while (!scanner->in_string && (lexer->lookahead == ' ' || lexer->lookahead == '\t')) {
    skip(lexer);
  }

  if (starts_string(scanner, lexer, valid_symbols)) {
    return scan_string_start(scanner, lexer, valid_symbols);
  }
  if (valid_symbols[RAW_STRING_END] && at_quote(scanner, lexer)) {
    return scan_raw_string_end(scanner, lexer);
  }
  if (valid_symbols[STRING_END] && at_quote(scanner, lexer)) {
    advance(lexer);
    return finish_string(scanner, lexer, STRING_END);
  }
  if (valid_symbols[INTERPOLATION_START] && !error_recovery) {
    scanner->in_string = false;
    lexer->result_symbol = INTERPOLATION_START;
    return true;
  }
  if (valid_symbols[INTERPOLATION_END] && !error_recovery && lexer->lookahead == '}') {
    scanner->in_string = true;
    lexer->result_symbol = INTERPOLATION_END;
    return true;
  }
  // Layout and comments mean nothing in the text of a string
  if (scanner->in_string) {
    return false;
  }

  const int32_t next = lexer->lookahead;
  if (valid_symbols[SPACED_MINUS] && next == '-') {
    advance(lexer);
    if (!is_blank(lexer->lookahead)) {
      return false;
    }
    lexer->mark_end(lexer);
    lexer->result_symbol = SPACED_MINUS;
    return true;
  }
  if (valid_symbols[COMMENT] && next == '#') {
    consume_comment(lexer);
    lexer->mark_end(lexer);
    lexer->result_symbol = COMMENT;
    return true;
  }

  // Skip line breaks and blank lines, then measure the indentation
  bool has_newline = false;
  while (is_blank(lexer->lookahead)) {
    has_newline |= lexer->lookahead == '\n';
    skip(lexer);
  }

  // A comment takes no part in indentation. It is emitted before any layout
  // token, and the line break that ends it decides the layout. ~keep
  if (has_newline && valid_symbols[COMMENT] && lexer->lookahead == '#') {
    consume_comment(lexer);
    lexer->mark_end(lexer);
    lexer->result_symbol = COMMENT;
    return true;
  }

  const uint32_t raw_column = lexer->get_column(lexer);
  const uint16_t column = raw_column < INDENT_MASK ? (uint16_t)raw_column : INDENT_MASK;
  const uint16_t top = scanner->indent_count > 0 ? scanner->indents[scanner->indent_count - 1] : 0;
  const uint16_t current_indent = top & INDENT_MASK;
  const bool eof = lexer->eof(lexer);

  // A chain line that is followed by `)`, `]`, `}` or a trailing comma ends its
  // block on the same line.
  if (valid_symbols[DEDENT] && !has_newline && (top & CHAIN_FLAG) && !error_recovery) {
    const int32_t c = lexer->lookahead;
    lexer->mark_end(lexer);
    if (c == ')' || c == ']' || c == '}' || (c == ',' && is_trailing_comma(lexer))) {
      scanner->indent_count--;
      lexer->result_symbol = DEDENT;
      return true;
    }
    if (c == ',') {
      return false;
    }
  }

  // The dedent that ends a block of chain lines has no width, so that the line
  // break is still there to end the statement; so has one before a line that
  // starts with `.`, which may continue an outer chain.
  if (
      valid_symbols[DEDENT] && has_newline && !eof && column < current_indent
      && ((top & CHAIN_FLAG) || lexer->lookahead == '.')) {
    scanner->indent_count--;
    lexer->result_symbol = DEDENT;
    return true;
  }

  // Mark the end after checking for dedents
  lexer->mark_end(lexer);

  // The pipe operator may also start a line at the block's own indentation.
  if (has_newline && column == current_indent && valid_symbols[LINE_CONTINUATION] && lexer->lookahead == '-') {
    advance(lexer);
    if (lexer->lookahead == '>') {
      lexer->result_symbol = LINE_CONTINUATION;
      return true;
    }
    if (valid_symbols[NEWLINE]) {
      lexer->result_symbol = NEWLINE;
      return true;
    }
    return false;
  }

  // An indented line that starts with a binary operator continues the line
  // above, so its line break is not part of the layout.
  if (has_newline && column > current_indent && valid_symbols[LINE_CONTINUATION]) {
    const int32_t c = lexer->lookahead;
    if (c != '\0' && strchr("+-*/%^<>=!ao", c < 128 ? (int)c : 0)) {
      if (is_operator_start(lexer)) {
        lexer->result_symbol = LINE_CONTINUATION;
        return true;
      }
      // The lookahead was consumed, so only a layout token can follow.
      if (valid_symbols[INDENT]) {
        if (!push_indent(scanner, column)) {
          return false;
        }
        lexer->result_symbol = INDENT;
        return true;
      }
      if (valid_symbols[NEWLINE]) {
        lexer->result_symbol = NEWLINE;
        return true;
      }
      return false;
    }
  }

  // A line that starts with `.` (but not `..`) continues the chain above it.
  if (
      has_newline && (valid_symbols[CHAIN_INDENT] || valid_symbols[CHAIN_NEWLINE])
      && lexer->lookahead == '.') {
    advance(lexer);
    if (lexer->lookahead != '.') {
      if (valid_symbols[CHAIN_NEWLINE] && column == current_indent) {
        lexer->result_symbol = CHAIN_NEWLINE;
        return true;
      }
      if (valid_symbols[CHAIN_INDENT] && column > current_indent) {
        if (!push_indent(scanner, column | CHAIN_FLAG)) {
          return false;
        }
        lexer->result_symbol = CHAIN_INDENT;
        return true;
      }
    }
    // Only the range operators remain, which never start an indented line.
    if (column >= current_indent && lexer->lookahead == '.') {
      return false;
    }
  }

  // The indent of a map block that follows a comma
  if (valid_symbols[MAP_INDENT] && has_newline && column > current_indent && !error_recovery) {
    if (is_map_entry_start(lexer)) {
      if (!push_indent(scanner, column)) {
        return false;
      }
      lexer->result_symbol = MAP_INDENT;
      return true;
    }
    return false;
  }

  // Handle indent
  if (valid_symbols[INDENT] && has_newline && column > current_indent) {
    if (!push_indent(scanner, column)) {
      return false;
    }
    lexer->result_symbol = INDENT;
    return true;
  }

  // Handle dedents
  if (valid_symbols[DEDENT] && !eof && column < current_indent) {
    scanner->indent_count--;
    lexer->result_symbol = DEDENT;
    return true;
  }

  // Handle EOF dedents
  if (valid_symbols[DEDENT] && eof && scanner->indent_count > 0) {
    scanner->indent_count--;
    lexer->result_symbol = DEDENT;
    return true;
  }

  // Handle newline
  if (valid_symbols[NEWLINE] && has_newline) {
    lexer->result_symbol = NEWLINE;
    return true;
  }

  // A closing delimiter ends a line without a line break
  if (
      valid_symbols[CLOSING] && !error_recovery
      && (lexer->lookahead == ')' || lexer->lookahead == ']' || lexer->lookahead == '}')) {
    lexer->result_symbol = CLOSING;
    return true;
  }

  // A skipped line break leaves this call as the only one to see what follows.
  if (has_newline && starts_string(scanner, lexer, valid_symbols)) {
    return scan_string_start(scanner, lexer, valid_symbols);
  }

  return false;
}

unsigned tree_sitter_koto_external_scanner_serialize(void* payload, char* buffer) {
  const Scanner* scanner = (const Scanner*)payload;
  const size_t indents_size = scanner->indent_count * sizeof(uint16_t);

  memcpy(buffer, &scanner->indent_count, sizeof(uint16_t));
  buffer[2] = (char)scanner->quote_count;
  buffer[3] = (char)scanner->in_string;
  buffer[4] = (char)scanner->raw_string_hash_count;
  memcpy(buffer + HEADER_SIZE, scanner->indents, indents_size);
  memcpy(buffer + HEADER_SIZE + indents_size, scanner->quotes, scanner->quote_count);

  return (unsigned)(HEADER_SIZE + indents_size + scanner->quote_count);
}

void tree_sitter_koto_external_scanner_deserialize(void* payload, const char* buffer, unsigned length) {
  Scanner* scanner = (Scanner*)payload;
  memset(scanner, 0, sizeof(Scanner));
  if (length < HEADER_SIZE) {
    return;
  }

  memcpy(&scanner->indent_count, buffer, sizeof(uint16_t));
  scanner->quote_count = (uint8_t)buffer[2];
  scanner->in_string = buffer[3] != 0;
  scanner->raw_string_hash_count = (uint8_t)buffer[4];
  const size_t indents_size = scanner->indent_count * sizeof(uint16_t);
  memcpy(scanner->indents, buffer + HEADER_SIZE, indents_size);
  memcpy(scanner->quotes, buffer + HEADER_SIZE + indents_size, scanner->quote_count);
}

void* tree_sitter_koto_external_scanner_create(void) {
  return ts_calloc(1, sizeof(Scanner));
}

void tree_sitter_koto_external_scanner_destroy(void* payload) {
  ts_free(payload);
}
