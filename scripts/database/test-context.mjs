import { AsyncLocalStorage } from "node:async_hooks";

const borrowingTest = new AsyncLocalStorage();

export function withDatabaseTestContext(operation, context) {
  return borrowingTest.run(context, operation);
}

export function currentDatabaseTestContext() {
  return borrowingTest.getStore();
}
