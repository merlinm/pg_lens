CREATE TABLE billing.account (
  account_id BIGINT PRIMARY KEY,
  name TEXT NOT NULL,
  balance NUMERIC(12,2) NOT NULL DEFAULT 0
);

CREATE TABLE billing.payment (
  payment_id BIGSERIAL PRIMARY KEY,
  account_id BIGINT REFERENCES billing.account,
  amount NUMERIC(12,2),
  posted DATE
);
