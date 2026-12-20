-- The e-mail addresses of accounts are stored in small letters from now on.
-- This brings addresses that were saved with capital letters to the same form,
-- so that these accounts can still sign in. No other column or table changes.
-- An account is left alone when its address in small letters already belongs to
-- another account, because an address belongs to one account only.
UPDATE "users" AS u
SET "email" = lower(u."email")
WHERE u."email" <> lower(u."email")
  AND NOT EXISTS (
    SELECT 1 FROM "users" AS other
    WHERE other."id" <> u."id" AND lower(other."email") = lower(u."email")
  );
