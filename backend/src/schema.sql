CREATE TABLE IF NOT EXISTS deployment (
 id boolean PRIMARY KEY DEFAULT true CHECK(id), scope text NOT NULL
);
CREATE TABLE IF NOT EXISTS users (
 steamid64 text PRIMARY KEY, display_name text NOT NULL, avatar_url text NOT NULL,
 trade_url_cipher text, balance_cents bigint NOT NULL DEFAULT 0 CHECK(balance_cents>=0)
);
CREATE TABLE IF NOT EXISTS item_prices (
 market_hash_name text PRIMARY KEY, price_cents integer CHECK(price_cents>0 AND price_cents<=100000000),
 updated_at timestamptz, provider text NOT NULL, next_check timestamptz NOT NULL DEFAULT now(),
 seen timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS due_prices ON item_prices(next_check);
CREATE TABLE IF NOT EXISTS deposits (
 id uuid PRIMARY KEY, steamid64 text NOT NULL REFERENCES users, request_key uuid NOT NULL,
 status text NOT NULL CHECK(status IN ('queued','sending','review','confirmation','sent','escrow','accepted','failed','expired','declined','canceled','countered')),
 offer_id text UNIQUE, total_cents bigint NOT NULL CHECK(total_cents>0),
 created timestamptz NOT NULL DEFAULT now(), updated timestamptz NOT NULL DEFAULT now(),
 UNIQUE(steamid64,request_key)
);
CREATE INDEX IF NOT EXISTS deposit_status ON deposits(status,created);
CREATE TABLE IF NOT EXISTS deposit_items (
 deposit_id uuid REFERENCES deposits, assetid text NOT NULL, market_hash_name text NOT NULL,
 cents integer NOT NULL CHECK(cents>0), reserved boolean NOT NULL DEFAULT true, PRIMARY KEY(deposit_id,assetid)
);
CREATE UNIQUE INDEX IF NOT EXISTS one_reservation ON deposit_items(assetid) WHERE reserved;
CREATE TABLE IF NOT EXISTS credits (
 deposit_id uuid PRIMARY KEY REFERENCES deposits, offer_id text UNIQUE NOT NULL, steamid64 text NOT NULL REFERENCES users, cents bigint NOT NULL CHECK(cents>0), created timestamptz NOT NULL DEFAULT now()
);
CREATE OR REPLACE FUNCTION prevent_credit_edits() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'immutable ledger'; END $$;
DROP TRIGGER IF EXISTS immutable_credit ON credits;
CREATE TRIGGER immutable_credit BEFORE UPDATE OR DELETE ON credits FOR EACH ROW EXECUTE FUNCTION prevent_credit_edits();

-- Balance remains posted until Steam accepts an outbound transfer.
ALTER TABLE users ADD COLUMN IF NOT EXISTS held_cents bigint NOT NULL DEFAULT 0
 CHECK (held_cents >= 0 AND held_cents <= balance_cents);
ALTER TABLE deposit_items ADD COLUMN IF NOT EXISTS bot_assetid text;
CREATE UNIQUE INDEX IF NOT EXISTS held_bot_asset ON deposit_items(bot_assetid) WHERE reserved;
CREATE TABLE IF NOT EXISTS withdrawals (
 id uuid PRIMARY KEY, steamid64 text NOT NULL REFERENCES users, request_key uuid NOT NULL,
 status text NOT NULL CHECK(status IN ('queued','sending','review','confirmation','sent','escrow','accepted','failed','expired','declined','canceled','countered')),
 offer_id text UNIQUE, total_cents bigint NOT NULL CHECK(total_cents>0),
 created timestamptz NOT NULL DEFAULT now(), updated timestamptz NOT NULL DEFAULT now(),
 UNIQUE(steamid64,request_key)
);
CREATE INDEX IF NOT EXISTS withdrawal_status ON withdrawals(status,created);
CREATE TABLE IF NOT EXISTS withdrawal_items (
 withdrawal_id uuid NOT NULL REFERENCES withdrawals, deposit_id uuid NOT NULL, assetid text NOT NULL,
 bot_assetid text NOT NULL, reserved boolean NOT NULL DEFAULT true,
 PRIMARY KEY(withdrawal_id,bot_assetid), FOREIGN KEY(deposit_id,assetid) REFERENCES deposit_items
);
CREATE UNIQUE INDEX IF NOT EXISTS one_withdrawal ON withdrawal_items(bot_assetid) WHERE reserved;
CREATE TABLE IF NOT EXISTS debits (
 withdrawal_id uuid PRIMARY KEY REFERENCES withdrawals, offer_id text UNIQUE NOT NULL, steamid64 text NOT NULL REFERENCES users,
 cents bigint NOT NULL CHECK(cents>0), created timestamptz NOT NULL DEFAULT now()
);
DROP TRIGGER IF EXISTS immutable_debit ON debits;
CREATE TRIGGER immutable_debit BEFORE UPDATE OR DELETE ON debits FOR EACH ROW EXECUTE FUNCTION prevent_credit_edits();
CREATE TABLE IF NOT EXISTS bot_poll_state (
 bot_id text PRIMARY KEY, data jsonb NOT NULL, updated timestamptz NOT NULL DEFAULT now()
);
CREATE OR REPLACE VIEW trade_history AS
 SELECT 'deposit' AS kind, id,steamid64,status,offer_id,total_cents,created,updated FROM deposits
 UNION ALL
 SELECT 'withdrawal',id,steamid64,status,offer_id,total_cents,created,updated FROM withdrawals;

-- Read-only projection from trusted game records, separate from Steam balances.
CREATE INDEX IF NOT EXISTS credits_player ON credits(steamid64);
CREATE TABLE IF NOT EXISTS coinflips (
  id text PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9_-]{1,96}$'),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL CHECK (updated_at >= created_at),
  host text NOT NULL CHECK (host ~ '^[0-9]{17}$'),
  host_cents bigint NOT NULL CHECK (host_cents > 0),
  guest text CHECK (guest ~ '^[0-9]{17}$' AND guest <> host),
  guest_cents bigint CHECK (guest_cents > 0),
  stage text NOT NULL CHECK (stage IN ('waiting','joining','countdown','complete','expired','cancelled','refunded')),
  winner text,
  payout_cents bigint NOT NULL DEFAULT 0,
  CHECK ((guest IS NULL) = (guest_cents IS NULL)),
  CHECK (stage NOT IN ('waiting','expired') OR guest IS NULL),
  CHECK (stage NOT IN ('joining','countdown','complete') OR guest IS NOT NULL),
  CHECK (CASE WHEN stage='complete' THEN
    winner IS NOT NULL AND winner IN (host,guest) AND payout_cents BETWEEN 1 AND host_cents + guest_cents
    ELSE winner IS NULL AND payout_cents=0 END)
);
CREATE INDEX IF NOT EXISTS flips_host ON coinflips(host, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS flips_guest ON coinflips(guest, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS flips_won ON coinflips(winner) WHERE winner IS NOT NULL;

-- Demo results are isolated from the Steam credit ledger.
CREATE TABLE IF NOT EXISTS arena_totals (
 steamid64 text PRIMARY KEY REFERENCES users, deposited bigint NOT NULL CHECK(deposited>=0),
 won bigint NOT NULL CHECK(won>=0), updated timestamptz NOT NULL DEFAULT now()
);

-- Rows with a commitment are funded games. Legacy imports have no authority
-- to reserve assets, pay out, or change funded results.
ALTER TABLE coinflips
 ADD COLUMN IF NOT EXISTS deadline timestamptz,
 ADD COLUMN IF NOT EXISTS commitment text,
 ADD COLUMN IF NOT EXISTS secret_seed text,
 ADD COLUMN IF NOT EXISTS entries jsonb,
 ADD COLUMN IF NOT EXISTS fee_bps integer CHECK(fee_bps BETWEEN 0 AND 9999),
 ADD COLUMN IF NOT EXISTS fee_cents bigint NOT NULL DEFAULT 0 CHECK(fee_cents>=0),
 ADD COLUMN IF NOT EXISTS ticket bigint;
CREATE INDEX IF NOT EXISTS flip_due ON coinflips(deadline,id)
 WHERE commitment IS NOT NULL AND stage IN ('waiting','countdown');
CREATE INDEX IF NOT EXISTS flip_recent ON coinflips(updated_at DESC,id DESC)
 WHERE commitment IS NOT NULL AND stage='complete';
CREATE TABLE IF NOT EXISTS flip_requests(
 steamid64 text NOT NULL REFERENCES users, nonce text NOT NULL, game text NOT NULL REFERENCES coinflips,
 fingerprint text NOT NULL, PRIMARY KEY(steamid64,nonce), UNIQUE(game,steamid64)
);
-- The original credit remains immutable. owner_id changes when the item
-- changes hands. A NULL owner_id refers to the original credit's owner.
ALTER TABLE deposit_items
 ADD COLUMN IF NOT EXISTS owner_id text REFERENCES users,
 ADD COLUMN IF NOT EXISTS flip_lock text REFERENCES coinflips,
 ADD COLUMN IF NOT EXISTS icon_url text NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS flip_locks ON deposit_items(flip_lock) WHERE flip_lock IS NOT NULL;
CREATE INDEX IF NOT EXISTS custody_owner ON deposit_items(owner_id) WHERE reserved;
CREATE TABLE IF NOT EXISTS flip_ledger(
 game text NOT NULL REFERENCES coinflips,
 steamid64 text NOT NULL REFERENCES users,
 event text NOT NULL CHECK(event IN ('hold','release','stake','prize','fee')),
 cents bigint NOT NULL CHECK(cents>=0), created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(game,steamid64,event)
);
CREATE UNIQUE INDEX IF NOT EXISTS flip_single_prize ON flip_ledger(game) WHERE event='prize';
CREATE UNIQUE INDEX IF NOT EXISTS flip_single_fee ON flip_ledger(game) WHERE event='fee';
DROP TRIGGER IF EXISTS immutable_flip_entry ON flip_ledger;
CREATE TRIGGER immutable_flip_entry BEFORE UPDATE OR DELETE ON flip_ledger FOR EACH ROW EXECUTE FUNCTION prevent_credit_edits();
CREATE TABLE IF NOT EXISTS flip_support (
 game text PRIMARY KEY REFERENCES coinflips, message text NOT NULL, submitted timestamptz NOT NULL DEFAULT now(),
 reply text, replied timestamptz
);
