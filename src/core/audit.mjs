import { AsyncLocalStorage } from "node:async_hooks";
import { UniversityFetchError } from "./schema.mjs";
import { publicResult } from "./redact.mjs";

const operations = new AsyncLocalStorage();

export function createAudit() {
  return { total_requests: 0, blocked_requests: [], allowed_safe_starts: [], mutating_requests_attempted: 0 };
}

export function operationAudit() {
  return operations.getStore() || createAudit();
}

export function recordConnection(kind) {
  const audit = operations.getStore();
  if (!audit) return;
  const counts = audit.infrastructure_connections ??= {};
  counts[kind] = (counts[kind] || 0) + 1;
}

export function auditedOperation(operation) {
  return async (...args) => {
    const audit = createAudit();
    return operations.run(audit, async () => {
      try {
        const result = await operation(...args);
        return publicResult({ ...result, safety_audit: audit });
      } catch (error) {
        if (error instanceof UniversityFetchError) {
          error.details.safety_audit = audit;
          throw error;
        }
        throw new UniversityFetchError(error.code || "INTERNAL_ERROR", error.message, { safety_audit: audit });
      }
    });
  };
}
