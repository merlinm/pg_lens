CREATE OR REPLACE FUNCTION billing.close_month(
  _month DATE,
  account_id OUT BIGINT,
  total OUT NUMERIC) RETURNS SETOF RECORD AS
$$
BEGIN
  CREATE TEMP TABLE tmp_totals AS
    SELECT
      p.account_id,
      sum(p.amount) AS total,
      count(*) AS payments
    FROM billing.payment p
    WHERE date_trunc('month', p.posted) = _month
    GROUP BY 1;

  UPDATE billing.account a SET balance = a.balance + t.total
  FROM tmp_totals t
  WHERE a.account_id = t.account_id;

END;
$$ LANGUAGE plpgsql;
