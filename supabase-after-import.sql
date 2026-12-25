-- يُنفَّذ مرة واحدة في SQL Editor داخل Supabase

-- 1) منع الوصول إلى الجداول عبر مفتاح anon العام (الباكاند يتصل مباشرة ولا يتأثر)
-- 2) ضبط عدّادات id بعد استيراد البيانات
do $$
declare t text; s text;
begin
  foreach t in array array['user','supervisor','driver','bus','trips','driver_attendance',
    'bus_locations','trip_station_estimates','bus_network_data__1_','bus_network_translations']
  loop
    execute format('alter table public.%I enable row level security', t);
    if exists (select 1 from information_schema.columns
               where table_schema = 'public' and table_name = t and column_name = 'id') then
      s := pg_get_serial_sequence(format('public.%I', t), 'id');
      if s is not null then
        execute format('select setval(%L, coalesce(max(id), 0) + 1, false) from public.%I', s, t);
      end if;
    end if;
  end loop;
end $$;
