-- Run the coverage worker every 10 minutes.
select cron.schedule('hld-coverage-outreach', '*/10 * * * *', $cron$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'hld_project_url') || '/functions/v1/coverage-worker',
    headers := jsonb_build_object('Content-Type', 'application/json',
      'apikey', (select decrypted_secret from vault.decrypted_secrets where name = 'hld_notification_worker_key')),
    body := '{}'::jsonb,
    timeout_milliseconds := 140000
  );
$cron$);
