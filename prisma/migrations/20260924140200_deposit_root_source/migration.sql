-- EXP-06: trades now create a new root for the buyer, marked
-- source_txn_type = 'TRADE'. Deposit counts tell the two apart by that
-- column, so every existing root, all of them deposits, must carry it.
UPDATE "receipts"
   SET "source_txn_type" = 'DEPOSIT'
 WHERE "parent_receipt_id" IS NULL
   AND "source_txn_type" IS NULL;
