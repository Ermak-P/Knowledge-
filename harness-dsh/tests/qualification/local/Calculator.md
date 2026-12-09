# Calculator

Create a .NET 10 C# console calculator and automated tests. Read one calculation from standard input in the form `left|operator|right`. Use decimal arithmetic with culture-independent parsing and formatting. Accept signed operands and fractional values. Support `+`, `-`, `*`, and `/`, and allow surrounding whitespace in each field.

On success, print the decimal result on a single line with no prompts and exit with code 0. For example, `-2.5|+|0.25` should print `-2.25`, and `5|/|2` should print `2.5`. For a zero divisor, exit with code 1 and report `Division by zero`. For malformed input, missing or extra fields, unsupported operators, or numbers outside the decimal range, exit with code 1 and report `Invalid input`. Send diagnostics to standard output or standard error.

Choose the project layout. Include tests for all four operators, signed and fractional operands, malformed input, and division by zero. Use packages from the configured local NuGet source and keep build and test commands usable without network access.
