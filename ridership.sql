create table if not exists public.ridership (
    id serial primary key,
    ride_date date not null,
    route_id text not null,
    time_slot text not null,
    students integer not null check (students >= 0),
    unique (ride_date, route_id, time_slot)
);
alter table public.ridership enable row level security;
