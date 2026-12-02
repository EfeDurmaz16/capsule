import { closeSync, constants, fstatSync, lstatSync, openSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { CustomerDeployGrant, CustomerDeployGrantClaim } from "./customer-deploy.js";

function openPrivateFile(path: string): DatabaseSync {
  const uid = process.getuid?.();
  if (uid === undefined || !isAbsolute(path)) throw new Error("Expected an absolute grant database path on POSIX.");
  const directory = lstatSync(dirname(path));
  if (!directory.isDirectory() || directory.uid !== uid || (directory.mode & 0o077) !== 0) {
    throw new Error("The grant database requires a private directory owned by the current user.");
  }
  const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.nlink !== 1 || file.uid !== uid || (file.mode & 0o077) !== 0) {
      throw new Error("The grant database requires a private file owned by the current user.");
    }
  } finally {
    closeSync(fd);
  }
  return new DatabaseSync(path);
}

/** Internal single-host reference. The operator supplies a private directory and trusted enrollment records. */
export class CustomerDeployGrantStore {
  private readonly db: DatabaseSync;
  private readonly insert: StatementSync;
  private readonly consume: StatementSync;
  private readonly revokePending: StatementSync;

  constructor(path: string) {
    this.db = openPrivateFile(path);
    try {
      this.db.exec(`
        PRAGMA busy_timeout = 1000;
        PRAGMA synchronous = FULL;
        CREATE TABLE IF NOT EXISTS customer_deploy_grants (
          id TEXT PRIMARY KEY NOT NULL,
          tenant_id TEXT NOT NULL,
          subject TEXT NOT NULL,
          operation TEXT NOT NULL CHECK (operation = 'service.deploy'),
          expires_at_ms INTEGER NOT NULL,
          project_number TEXT NOT NULL,
          location TEXT NOT NULL,
          service_id TEXT NOT NULL,
          service_account_unique_id TEXT NOT NULL,
          image TEXT NOT NULL,
          claimed_at_ms INTEGER
        ) STRICT;
      `);
      this.insert = this.db.prepare(`
        INSERT INTO customer_deploy_grants (
          id, tenant_id, subject, operation, expires_at_ms, project_number, location, service_id, service_account_unique_id, image
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      this.revokePending = this.db.prepare(`
        UPDATE customer_deploy_grants SET expires_at_ms = 0
        WHERE id = :grantId AND tenant_id = :tenantId AND subject = :subject AND service_id = :serviceId
          AND claimed_at_ms IS NULL AND expires_at_ms > 0
      `);
      this.consume = this.db.prepare(`
        UPDATE customer_deploy_grants SET claimed_at_ms = :now
        WHERE id = :grantId AND tenant_id = :tenantId AND subject = :subject AND service_id = :serviceId
          AND operation = 'service.deploy' AND expires_at_ms > :now AND claimed_at_ms IS NULL
        RETURNING id, tenant_id AS tenantId, subject, operation, expires_at_ms AS expiresAtMs, project_number AS projectNumber,
          location, service_id AS serviceId, service_account_unique_id AS serviceAccountUniqueId, image
      `);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  /** Trusted operator input. Keep consumed IDs reserved permanently in this database. */
  seed(grant: CustomerDeployGrant): void {
    this.insert.run(
      grant.id,
      grant.tenantId,
      grant.subject,
      grant.operation,
      grant.expiresAtMs,
      grant.projectNumber,
      grant.location,
      grant.serviceId,
      grant.serviceAccountUniqueId,
      grant.image
    );
  }

  /** A committed claim wins over a later revocation. Issued provider leases keep their own expiry. */
  revoke({ grantId, tenantId, subject, serviceId }: CustomerDeployGrantClaim): boolean {
    return this.revokePending.run({ grantId, tenantId, subject, serviceId }).changes === 1;
  }

  claim({ grantId, tenantId, subject, serviceId }: CustomerDeployGrantClaim): CustomerDeployGrant | undefined {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      // The lock can take time to acquire. Sample expiry after admission to the write transaction.
      const grant = this.consume.get({ grantId, tenantId, subject, serviceId, now: Date.now() }) as CustomerDeployGrant | undefined;
      this.db.exec("COMMIT");
      return grant;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }
}
