# Order processor

Build a .NET 10 C# console application that accepts an order, prices it, validates it, and emits a JSON record.

- Represent the order with a name, a decimal unit price, and an integer quantity. Trim the display name.
- Compute the total by multiplying the unit price by the quantity. Apply a 10% discount when the quantity is at least three. Use decimal arithmetic.
- Reject an empty name, a non-positive price or quantity, and a discounted or undiscounted total above 1,000. A total of exactly 1,000 is valid.
- Serialize each accepted order as a JSON object with `name`, `unitPrice`, `quantity`, and `total`. The last three fields are numbers.
- Read one line of standard input as `NAME|UNIT-PRICE|QUANTITY`, using culture-independent numbers. For an accepted order print just the JSON object and exit with code 0. For invalid orders, malformed input, or arithmetic overflow, report `Invalid order` and exit with code 1.

For example, ` widget |10.00|3` produces `{"name":"widget","unitPrice":10.00,"quantity":3,"total":27.00}`. The same item at quantity two totals 20. Choose the project layout and add automated tests for the model, pricing, validation, JSON output, and console behavior. Use packages from the configured local NuGet source and keep build and test commands usable without network access.
