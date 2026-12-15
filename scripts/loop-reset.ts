// The retry-loop circuit breaker is cleared from the owner CLI, with a
// confirmation on the terminal and a ledger record:
//
//   aiwrangler loop-reset --note TEXT
//
// This script used to clear it with no confirmation. It no longer resets
// anything, so that every reset in the ledger has a confirmation or is the
// agent's own call.
console.error("aiwrangler: reset the circuit breaker with `aiwrangler loop-reset --note TEXT` (it asks you to type yes); nothing was reset")
process.exit(1)
