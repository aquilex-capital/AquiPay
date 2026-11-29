-- The factory an invoice's address belongs to, which is the only one that can
-- sweep it. A changed DESTINATION_ADDRESS is a different factory, and the
-- sweeper leaves the invoices of any other alone rather than sweep the wrong
-- addresses. Null for invoices made before this migration, and by an API pod
-- still on the previous release; the sweeper fills it in for those whose
-- address is its factory's, and leaves the rest alone.
alter table invoices add column factory text;
