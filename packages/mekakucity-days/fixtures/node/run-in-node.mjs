// Prints the same JSON the actor returns, computed by real node: the reference for the compat checks.
const cases = await import("./cases.ts");
const which = process.argv[2];
console.log(JSON.stringify(await cases[which]()));
