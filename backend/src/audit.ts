// src/audit.ts
import { createId } from "@paralleldrive/cuid2";
import { prisma } from "./prisma/client.js";

export interface AuditEntry {
  restaurantId: string;
  userId?:      string | null;
  action:       string;
  entityType:   string;
  entityId:     string;
  before?:      unknown;
  after?:       unknown;
}

/**
 * Append-only audit trail. Failures are logged but never block a business
 * mutation; the audit table should be mirrored/exported by operations.
 */
export async function audit(entry: AuditEntry): Promise<void> {
  try {
    await prisma.auditLog.create({
      data: {
        id:           createId(),
        restaurantId: entry.restaurantId,
        userId:       entry.userId ?? null,
        action:       entry.action,
        entityType:   entry.entityType,
        entityId:     entry.entityId,
        before:       entry.before === undefined ? undefined : (entry.before as any),
        after:        entry.after  === undefined ? undefined : (entry.after  as any),
      },
    });
  } catch (err) {
    console.error("audit write failed", { entry, err });
  }
}
