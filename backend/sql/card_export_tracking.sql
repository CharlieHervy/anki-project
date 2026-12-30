-- Exportspårning — export i omgångar.
--
-- exported_at   när kortet senast exporterades till .apkg. Null = aldrig.
-- exported_hash kortets fingeravtryck (text, extra, exempelmening, bilder)
--               vid den exporten. GET /api/cards jämför det med dagens
--               fingeravtryck: skiljer de sig är kortet "ändrat efter export"
--               och tas med i exportpanelens förval. Ändras kortet tillbaka
--               blir fingeravtrycken lika igen och etiketten försvinner.
--
-- Båda nullbara utan default: inget befintligt kort har exporterats med
-- spårning, så alla börjar som "aldrig exporterade". Ingen datamigrering.
--
-- ⚠️ KÖRS I SUPABASE SQL EDITOR *INNAN* BACKEND DEPLOYAS.
--
-- SQLAlchemy listar alla mappade kolumner i sina SELECT:er, så i samma
-- sekund som kolumnerna finns på CardModel men inte i tabellen fallerar
-- VARJE läsning av cards — granskning, export och chatten.
--
-- Ordningen är alltså: kör den här, verifiera, deploya sedan.

alter table cards add column if not exists exported_at timestamptz;
alter table cards add column if not exists exported_hash text;

-- Inget index: kolumnerna läses alltid tillsammans med sitt kort.
