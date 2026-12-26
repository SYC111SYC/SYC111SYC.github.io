-- 保持 send-verify-code Edge Function 常热，避免国内弱网下的冷启动放大成 15 秒超时。
create extension if not exists pg_cron with schema extensions;
create extension if not exists pg_net with schema extensions;

do $$
begin
  if exists (select 1 from cron.job where jobname = 'catball-edge-warmup') then
    perform cron.unschedule('catball-edge-warmup');
  end if;
end $$;

select cron.schedule(
  'catball-edge-warmup',
  '*/2 * * * *',
  $$
    select net.http_post(
      url := 'https://sshcmvydvckqkbmvdjvj.supabase.co/functions/v1/send-verify-code',
      headers := '{"Content-Type":"text/plain;charset=UTF-8"}'::jsonb,
      body := '{"type":"ping"}'::jsonb,
      timeout_milliseconds := 20000
    );
  $$
);
