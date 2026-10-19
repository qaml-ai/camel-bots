-- Canonical signed sales-side advertising policy; analytics remains a separate preference.
alter table bot_journey_visitors add column ads_measurement jsonb;
alter table bot_journey_accounts add column ads_measurement jsonb;
