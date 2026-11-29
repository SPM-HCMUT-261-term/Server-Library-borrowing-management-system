import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { pool } from "@shared/database/db.js";
import { expireOverdueHolds } from "./hold-expiry.js";

// ---------------------------------------------------------------------------
// Tests for expireOverdueHolds() (FR-BORROW-02): a Ready hold past collect_by becomes Expired and
// its copy goes from Reserved back to Available. The callers (the server timer, createHold,
// issueLoans) are tested in their own files; this file tests the SQL itself.
//
// Fixture: one student, one book, five copies, six holds. collect_by is relative to the database
// NOW(), so "overdue" never goes stale.
//
//  hold      status     collect_by    copy     copy state   expected after one run
//  --------  ---------  ------------  -------  -----------  ------------------------------------------
//  HLD-2001  Ready      now - 1 h     WB-001   Reserved     Expired, copy -> Available
//  HLD-2002  Ready      now + 1 day   WB-002   Reserved     untouched (not due yet)
//  HLD-2003  Ready      now - 1 h     WB-003   Damaged      Expired, copy stays Damaged (staff changed it)
//  HLD-2004  Ready      now - 1 h     (none)   -            Expired (its copy was deleted)
//  HLD-2005  Cancelled  now - 2 days  WB-004   Available    untouched (not Ready)
//  HLD-2006  Fulfilled  now - 2 days  WB-005   Borrowed     untouched (not Ready)
// ---------------------------------------------------------------------------

async function truncateAllTables(): Promise<void> {
    await pool.query("TRUNCATE TABLE fines, loans, holds, physical_copies, books, users RESTART IDENTITY CASCADE");
}

async function seed(): Promise<void> {
    await pool.query(`
        INSERT INTO users (account_id, full_name, password_hash, role, status, year_group)
        VALUES ('STU001', 'Maya Chen', 'seed-password', 'student', 'Active', 'Year 10')
    `);
    await pool.query(`
        INSERT INTO books (title, author, isbn, category)
        VALUES ('The Midnight Library', 'Matt Haig', '9781786892737', 'Fiction')
    `);
    await pool.query(`
        INSERT INTO physical_copies (copy_code, book_id, home_location, state, condition)
        VALUES ('WB-001', 1, 'FIC HAI · A3', 'Reserved',  'Good'),
               ('WB-002', 1, 'FIC HAI · A3', 'Reserved',  'Good'),
               ('WB-003', 1, 'FIC HAI · A3', 'Damaged',   'Damaged'),
               ('WB-004', 1, 'FIC HAI · A3', 'Available', 'Good'),
               ('WB-005', 1, 'FIC HAI · A3', 'Borrowed',  'Good')
    `);
    await pool.query(`
        INSERT INTO holds (hold_code, student_id, book_id, copy_id, status, collect_by)
        VALUES ('HLD-2001', 1, 1, 1,    'Ready',     NOW() - INTERVAL '1 hour'),
               ('HLD-2002', 1, 1, 2,    'Ready',     NOW() + INTERVAL '1 day'),
               ('HLD-2003', 1, 1, 3,    'Ready',     NOW() - INTERVAL '1 hour'),
               ('HLD-2004', 1, 1, NULL, 'Ready',     NOW() - INTERVAL '1 hour'),
               ('HLD-2005', 1, 1, 4,    'Cancelled', NOW() - INTERVAL '2 days'),
               ('HLD-2006', 1, 1, 5,    'Fulfilled', NOW() - INTERVAL '2 days')
    `);
}

async function holdStatusOf(holdCode: string): Promise<string | undefined> {
    const result = await pool.query<{ status: string }>("SELECT status FROM holds WHERE hold_code = $1", [holdCode]);
    return result.rows[0]?.status;
}

async function copyStateOf(copyCode: string): Promise<string | undefined> {
    const result = await pool.query<{ state: string }>("SELECT state FROM physical_copies WHERE copy_code = $1", [copyCode]);
    return result.rows[0]?.state;
}

const HOUR_MS = 3_600_000;

describe("expireOverdueHolds", () => {
    beforeEach(async () => {
        await truncateAllTables();
        await seed();
    });

    afterEach(async () => {
        await truncateAllTables();
    });

    it("expires every Ready hold past collect_by and releases its Reserved copy", async () => {
        const result = await expireOverdueHolds(pool);

        // HLD-2001, HLD-2003, HLD-2004 expire; only WB-001 is released
        expect(result).toEqual({ expiredCount: 3, releasedCount: 1 });
        expect(await holdStatusOf("HLD-2001")).toBe("Expired");
        expect(await copyStateOf("WB-001")).toBe("Available");
    });

    it("keeps a copy that is no longer Reserved, and expires a hold without a copy", async () => {
        await expireOverdueHolds(pool);

        expect(await holdStatusOf("HLD-2003")).toBe("Expired");
        expect(await copyStateOf("WB-003")).toBe("Damaged");
        expect(await holdStatusOf("HLD-2004")).toBe("Expired");
    });

    it("leaves holds that are not due yet, and holds that are not Ready", async () => {
        await expireOverdueHolds(pool);

        expect(await holdStatusOf("HLD-2002")).toBe("Ready");
        expect(await copyStateOf("WB-002")).toBe("Reserved");
        expect(await holdStatusOf("HLD-2005")).toBe("Cancelled");
        expect(await copyStateOf("WB-004")).toBe("Available");
        expect(await holdStatusOf("HLD-2006")).toBe("Fulfilled");
        expect(await copyStateOf("WB-005")).toBe("Borrowed");
    });

    it("does nothing the second time", async () => {
        await expireOverdueHolds(pool);

        expect(await expireOverdueHolds(pool)).toEqual({ expiredCount: 0, releasedCount: 0 });
    });

    it("treats asOf as now", async () => {
        // a day ago, none of the holds was overdue yet
        const yesterday = await expireOverdueHolds(pool, new Date(Date.now() - 24 * HOUR_MS));
        expect(yesterday).toEqual({ expiredCount: 0, releasedCount: 0 });
        expect(await holdStatusOf("HLD-2001")).toBe("Ready");

        // in two days, HLD-2002 is overdue as well
        const inTwoDays = await expireOverdueHolds(pool, new Date(Date.now() + 48 * HOUR_MS));
        expect(inTwoDays).toEqual({ expiredCount: 4, releasedCount: 2 });
        expect(await holdStatusOf("HLD-2002")).toBe("Expired");
        expect(await copyStateOf("WB-002")).toBe("Available");
    });

    it("joins the caller's transaction: a rollback undoes the expiry", async () => {
        const client = await pool.connect();
        try {
            await client.query("BEGIN");
            expect(await expireOverdueHolds(client)).toEqual({ expiredCount: 3, releasedCount: 1 });
            await client.query("ROLLBACK");
        } finally {
            client.release();
        }

        expect(await holdStatusOf("HLD-2001")).toBe("Ready");
        expect(await copyStateOf("WB-001")).toBe("Reserved");
    });

    it("skips a hold that another transaction has locked instead of waiting for it", async () => {
        const other = await pool.connect();
        try {
            await other.query("BEGIN");
            await other.query("SELECT id FROM holds WHERE hold_code = 'HLD-2001' FOR UPDATE");

            // returns at once (SKIP LOCKED): HLD-2003 and HLD-2004 expire, HLD-2001 is left for the next run
            expect(await expireOverdueHolds(pool)).toEqual({ expiredCount: 2, releasedCount: 0 });
            expect(await holdStatusOf("HLD-2001")).toBe("Ready");

            await other.query("ROLLBACK");
        } finally {
            other.release();
        }

        // the next run picks it up
        expect(await expireOverdueHolds(pool)).toEqual({ expiredCount: 1, releasedCount: 1 });
        expect(await holdStatusOf("HLD-2001")).toBe("Expired");
    });

    it("skips a hold whose copy another transaction has locked, e.g. a checkout in progress", async () => {
        const other = await pool.connect();
        try {
            await other.query("BEGIN");
            await other.query("SELECT id FROM physical_copies WHERE copy_code = 'WB-001' FOR UPDATE");

            // the hold is not expired without its copy, so a hold never ends up Expired on a still-Reserved copy
            expect(await expireOverdueHolds(pool)).toEqual({ expiredCount: 2, releasedCount: 0 });
            expect(await holdStatusOf("HLD-2001")).toBe("Ready");

            await other.query("ROLLBACK");
        } finally {
            other.release();
        }

        expect(await expireOverdueHolds(pool)).toEqual({ expiredCount: 1, releasedCount: 1 });
        expect(await copyStateOf("WB-001")).toBe("Available");
    });
});
