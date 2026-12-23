# Message formatter

Write `format(pattern, args)` for a small message syntax with simple,
plural and select arguments, in the style of ICU MessageFormat. This
page is the whole definition: where it differs from ICU, this page wins.

## Exports

```ts
export type FormatErrorCode =
  | "SYNTAX"
  | "MISSING_OTHER"
  | "MISSING_ARG"
  | "BAD_ARG";

export class FormatError extends Error {
  readonly code: FormatErrorCode;
  readonly position: number;
  constructor(code: FormatErrorCode, position: number);
}

export type FormatArgs = Record<string, string | number>;

export function format(pattern: string, args?: FormatArgs): string;
```

## Behavior

### Syntax

A pattern is text with arguments in braces. A **name** is one or more
ASCII letters, digits or `_`. `N` is one or more ASCII digits.

| Argument | Form                                               |
| -------- | -------------------------------------------------- |
| Simple   | `{name}`                                           |
| Plural   | `{name, plural, offset:N key {msg} key {msg} ...}` |
| Select   | `{name, select, key {msg} key {msg} ...}`          |

A plural or select argument may have any number of branches.

- The `offset:N` clause is optional. Without it the offset is 0.
- A plural key is a name or `=N`. A select key is a name.
- Each `{msg}` is a **branch**. Its content is itself a pattern, so
  arguments nest to any depth. All text in a branch is kept, spaces
  included: the branch `{ a }` holds the three characters ` a `.
- Inside an argument but outside its branches, whitespace (space, tab,
  `\n`, `\r`) may sit between any two tokens and is never required:
  `{n,plural,one{a}other{b}}` is valid. The tokens are `{`, `}`, `,`,
  names, `=N` and `offset:N`. No whitespace is allowed inside a token.
- If one argument has the same key twice, the first of the two branches
  wins.

### Simple arguments

`{name}` prints `String(args[name])`. `args` defaults to `{}`.

### Plural arguments

The value must be a finite number: its `typeof` is `"number"` and it is
not `NaN` or infinite. The branch is chosen in two steps:

1. If a key `=N` equals the value, that branch is chosen. The offset
   plays no part in this step.
2. Otherwise let `n = value - offset`. The category is `one` when `n`
   is exactly 1, and `other` for every other number. The branch with
   that key is chosen. If the category is `one` and there is no `one`
   branch, `other` is chosen.

Other names, such as `zero` or `few`, are legal keys that are never
chosen.

Inside a plural branch, `#` prints `String(value - offset)`, whichever
branch was chosen. A `#` belongs to the nearest plural branch around
it, and it still works inside select branches nested in that plural
branch. Outside every plural branch, `#` is ordinary text.

### Select arguments

The value is `String(args[name])`. The branch whose key equals it
exactly is chosen (case matters), otherwise `other`.

### Apostrophes

These rules apply to text, at the top level and in branches, reading
left to right:

1. Two apostrophes in a row print one apostrophe. This holds inside
   quoted text too.
2. Otherwise, an apostrophe directly followed by `{`, `}` or `#` starts
   **quoted text**. It ends at the next apostrophe that is not half of
   a pair (rule 1), or at the end of the pattern if there is none.
   Quoted text prints as is: braces and `#` mean nothing in it. The
   apostrophes that open and close it are not printed.
3. Any other apostrophe is ordinary text.

| Pattern                 | Output     |
| ----------------------- | ---------- |
| `It's {x}` with x = 1   | `It's 1`   |
| `It''s`                 | `It's`     |
| `'{x}' is {x}`, x = 1   | `{x} is 1` |
| `'{it''s}'`             | `{it's}`   |
| `'''{x}'`               | `'{x}`     |

### Errors

Every error thrown is a `FormatError`. Its `message` text is up to
you. `position` is always an index into the whole pattern, also for
arguments nested in branches.

- `SYNTAX`: the pattern is malformed. `position` is the index of the
  first character that cannot be where it is, or `pattern.length` when
  the pattern ends too early. A type word (a name) other than `plural`
  or `select` is reported at its first character.
- `MISSING_OTHER`: a plural or select argument has no `other` branch.
  That includes an argument with no branches at all. `position` is the
  index of that argument's opening `{`.
- `MISSING_ARG`: `args` has no own property with the argument's name.
  Inherited properties, such as `toString`, do not count. `position`
  is the index of the argument's opening `{`.
- `BAD_ARG`: a plural argument's value is not a finite number.
  `position` is the index of the argument's opening `{`.

| Pattern               | `position` | Why                           |
| --------------------- | ---------- | ----------------------------- |
| `a } b`               | 2          | `}` outside any argument      |
| `{a`                  | 2          | ends inside an argument       |
| `{}`                  | 1          | a name must come first        |
| `{a b}`               | 3          | only `,` or `}` may follow    |
| `{a, date}`           | 4          | unknown type word             |
| `{a, select}`         | 10         | `,` must follow the type      |
| `{a, select, x y}`    | 14         | `{` must follow a key         |
| `{n, plural, =x {a}}` | 13         | a digit must follow `=`       |

Two rules fix the order of errors:

- The whole pattern is checked before any argument is looked up.
  `SYNTAX` and `MISSING_OTHER` are thrown even when the problem sits in
  a branch that would not be chosen, and they win over `MISSING_ARG`
  and `BAD_ARG`.
- After that, arguments are evaluated left to right, and only the ones
  in chosen branches. An argument in a branch that is not chosen is
  never looked up, so it cannot cause `MISSING_ARG` or `BAD_ARG`.
