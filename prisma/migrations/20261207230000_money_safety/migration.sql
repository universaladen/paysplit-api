-- Money-safety guarantees enforced by the database itself, not just application code.

-- 1. Ledger is append-only.
CREATE OR REPLACE FUNCTION ledger_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'ledger is append-only: % on % is not allowed', TG_OP, TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER ledger_postings_immutable BEFORE UPDATE OR DELETE ON ledger_postings
  FOR EACH ROW EXECUTE FUNCTION ledger_immutable();
CREATE TRIGGER journal_entries_immutable BEFORE UPDATE OR DELETE ON journal_entries
  FOR EACH ROW EXECUTE FUNCTION ledger_immutable();

-- 2. Every journal entry balances (debits = credits), checked at commit time.
CREATE OR REPLACE FUNCTION ledger_check_balanced() RETURNS trigger AS $$
DECLARE s BIGINT;
BEGIN
  SELECT COALESCE(SUM("amountKobo"), 0) INTO s FROM ledger_postings WHERE "journalEntryId" = NEW."journalEntryId";
  IF s <> 0 THEN
    RAISE EXCEPTION 'unbalanced journal entry %: sum = %', NEW."journalEntryId", s;
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER ledger_postings_balanced AFTER INSERT ON ledger_postings
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ledger_check_balanced();

ALTER TABLE ledger_postings ADD CONSTRAINT ledger_postings_nonzero CHECK ("amountKobo" <> 0);

-- 3. Rule integrity.
ALTER TABLE split_rules ADD CONSTRAINT split_rules_priority_range CHECK (priority BETWEEN 1 AND 10);
ALTER TABLE split_rules ADD CONSTRAINT split_rules_method_value CHECK (
  (method = 'FIXED' AND "fixedKobo" > 0 AND "percentageBps" IS NULL) OR
  (method = 'PERCENTAGE' AND "percentageBps" BETWEEN 1 AND 10000 AND "fixedKobo" IS NULL)
);
ALTER TABLE split_rules ADD CONSTRAINT split_rules_one_destination CHECK (
  ("destinationType" = 'WALLET' AND "walletId" IS NOT NULL AND "beneficiaryId" IS NULL) OR
  ("destinationType" = 'BENEFICIARY' AND "beneficiaryId" IS NOT NULL AND "walletId" IS NULL)
);
-- One live rule per destination.
CREATE UNIQUE INDEX split_rules_one_per_wallet ON split_rules ("walletId") WHERE "deletedAt" IS NULL AND "walletId" IS NOT NULL;
CREATE UNIQUE INDEX split_rules_one_per_beneficiary ON split_rules ("beneficiaryId") WHERE "deletedAt" IS NULL AND "beneficiaryId" IS NOT NULL;

-- 4. A salary payment can be split automatically at most once.
CREATE UNIQUE INDEX split_executions_one_auto_per_payment ON split_executions ("salaryPaymentId") WHERE trigger = 'AUTO';

-- 5. Amounts are positive.
ALTER TABLE transactions ADD CONSTRAINT transactions_amount_positive CHECK ("amountKobo" > 0);
ALTER TABLE salary_payments ADD CONSTRAINT salary_payments_amount_positive CHECK ("amountKobo" > 0);
ALTER TABLE split_allocations ADD CONSTRAINT split_allocations_amounts CHECK ("allocatedKobo" >= 0 AND "requestedKobo" >= 0);
